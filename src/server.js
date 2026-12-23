// MCP server that gives Claude on the web this machine's YouTube tools.
import { createMcpExpressApp, getOAuthProtectedResourceMetadataUrl, requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { mcpAuthRouter } from '@modelcontextprotocol/server-legacy/auth';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { PassphraseProvider } from './auth.js';
import { FILES_DIR, insidePath, listFiles, readText, writeText } from './files.js';
import { MAX_RUNNING, fileName, jobsFor, startJob } from './jobs.js';
import { routeOf, routesFrom } from './routes.js';
import {
  checkSkillScripts, copyAnswer, cutStills, deleteAnswer, deleteVideoMedia, describeVideo, readMaterial, searchYouTube, videoStats, storedVideos, transcript,
  videoId, videoMaterial,
} from './youtube.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 8790);
// The addresses Claude uses, one for each tunnel, such as
// https://machine.example.ts.net; the server itself listens only on this machine.
const ROUTES = routesFrom(process.env.PUBLIC_URL ?? `http://127.0.0.1:${PORT}`);
// claude.ai stops waiting for a tool after 230 seconds; answer before that.
const WAIT_SECONDS = Number(process.env.WAIT_SECONDS ?? 200);

// What each tool is for, and what applies across them. claude.ai passes on
// only the first 4,095 characters, and only from the message after one of this
// server's tools has run in the chat. Before that Claude has the tools' names
// alone, and a tool's description only once it loads that tool (measured
// 2026-12-03 and 2026-12-24). So a tool's name must say what it gives, and a
// rule that must hold from the first call is in the tool's description too.
// How to use a tool goes in its description; what to do after a result goes in
// that result or its error.
const INSTRUCTIONS = `YouTube tools that run on the user's own computer. What each is for:
- search_youtube: find videos, channels or playlists; what a channel posted lately.
- get_views_likes_and_comment_counts: how given videos are doing now.
- get_title_length_caption_language_and_saved_work: the first look at a video.
- get_youtube_captions: what was said, from YouTube. Free.
- transcribe_video_speech: what was said, by which speaker, from a
  speech-to-text model. Paid, cheap.
- get_video_frames_at_times: frames for you to look at yourself. Free.
- ask_gemini_about_video_clip: a question to a model that watches and hears a
  clip. Paid.
- list_saved_videos: every video in the store.
- list_saved_transcripts_and_answers: what is saved for one video, kept
  captions too, and its requests still running.
- read_saved_transcript_or_answer: one of those, whole or a span of it.
- copy_saved_transcript_or_answer_to_user_files: one of those, as a file of the
  user's own.
- save_text_to_user_file: your notes, as a file of the user's own.
- list_user_files, read_user_file: what is in the user's own folder.
- delete_saved_transcript_or_answer, delete_downloaded_video_and_audio: make
  room, or start over.

For what was said, read YouTube's captions first, usually enough. Transcribe
speech without usable captions, or when it matters who said what, which
captions do not tell.

For what is shown (slides, a board, on-screen text), look yourself, at frames
from the times you choose. To find the times, ask Gemini for a visual overview
of the stretch: it watches clips, which you cannot. If Gemini is unavailable,
work them out from the captions or transcript. What moves, or happens between
frames, only Gemini can see: without it, say what frames cannot settle.

- When a video first comes up in a chat, call
  get_title_length_caption_language_and_saved_work once: it also says what is
  saved for it.
- Transcripts and Gemini are paid from the user's OpenRouter balance; a saved
  answer is free: use one when it covers the need. Ask Gemini about a clip,
  not a whole video: start with a short one, and size the next from its result.
- If a request fails, change it rather than sending it again, unless its error
  says to try again.
- Leave Gemini's settings unset at first. Change one only for a reason a
  result gave you, tell the user what and why, and put the reason in note.
- Tool calls run one at a time. To run several requests at once, set wait
  to false, then collect the answers from the video's saved ones.
- Gemini and the speech-to-text model can be wrong without saying so. Say what
  came from which, and tell the user what remains uncertain. Cite captions with
  their timestamped links, and say when only part of a video was processed.
- Delete downloads or saved answers only when the user asks or agrees.
- The store keeps answers, transcripts and captions, once each. The user's
  own folder in it is files/: put files there only when they ask. ${FILES_DIR}`;

const video = z.string().describe('YouTube URL or 11-character video ID');
const answerName = z.string().describe('The answer\'s whole name as list_saved_transcripts_and_answers shows it, ending included, for example '
  + 'speech_0-60s_ID.md; that name followed by .record.json for its record, or by .reply.json for the service\'s whole reply (a '
  + 'transcript\'s every word\'s times, or YouTube\'s caption events), for example speech_0-60s_ID.md.reply.json');
const overwrite = z.boolean().optional().describe('Replace the file if it already exists');
const seconds = (what) => z.number().int().min(0).describe(`${what}, in seconds from the start of the video`);

// The most stills in one call: claude.ai passed on 20 pictures whole in one
// result, and more was not tried (experiments 2026-12-22-claude-reads-frames).
const MAX_STILLS = 20;

const short = (text) => (text.length > 300 ? `${text.slice(0, 300)}...` : text);

// How long a call waits for its request, which runs as a job that always
// writes its result to the store. service names what the request goes to.
const waitSetting = (service) => z.boolean().optional().describe(`Wait up to ${WAIT_SECONDS} seconds for the answer (the `
  + 'default); a slower request keeps running, and the call returns its name. Set to false to start the request and '
  + 'return at once: for several requests at once, or for the first request on a video that get_title_length_caption_language_and_saved_work shows is long. '
  + 'Then check list_saved_transcripts_and_answers for the answer, later if it is still running; do not send it again meanwhile. A request '
  + `can take minutes: a first one on a video downloads its media first, and when ${service} is busy or unreachable the `
  + 'server waits and tries again, five attempts in all over about a minute and a half');

// Every tool that can download media takes this.
const allowOverMediaLimit = z.boolean().optional()
  .describe('Allow this one download past the store\'s kept-media limit. Set it only after the user has seen the kept videos the refusal lists and agrees');

// What ask_gemini_about_video_clip takes besides the clip and the question.
const geminiSettings = {
  wait: waitSetting('Gemini'),
  thinking_level: z.enum(['low', 'medium', 'high', 'xhigh']).optional()
    .describe('How much Gemini reasons before answering; thinking counts against the output limit and is billed as output. '
      + 'Unset is medium. If an answer stopped at MAX_TOKENS with most of its output spent thinking, a lower level may '
      + 'fit; if Gemini misread a clip, a higher one may help. Not every model accepts every level'),
  max_output_tokens: z.number().int().positive().optional()
    .describe('Cap on thinking plus answer tokens. Unset means the model maximum; set it only to cap what one request can cost'),
  model: z.string().optional().describe('OpenRouter model ID. Unset uses the default; change it only with the user'),
  note: z.string().optional().describe('Why you chose these settings, kept with the request\'s record'),
  allow_over_media_limit: allowOverMediaLimit,
  repeat: z.boolean().optional()
    .describe('Send even if an identical request is running, for a second, independent answer; unset, the request waits for that one and returns its answer'),
};

// The answer is kept in the store, its one copy; copy_saved_transcript_or_answer_to_user_files gives the user
// one. How long a call with wait set to false waits for the answer's name.
const NAME_WAIT_MS = 2000;

async function runRequest(request, label, wait) {
  const { allow_over_media_limit: allowOverMediaLimit, repeat, ...rest } = request;
  const { job, answer, done } = startJob({ ...rest, allowOverMediaLimit, repeat }, label);
  const id = videoId(request.video);
  const where = `list_saved_transcripts_and_answers for ${id} shows its state and, once it has ended, its finish reason, tokens `
    + 'and cost; read_saved_transcript_or_answer then reads it';
  const named = (path) => `the answer will be saved in the store as ${fileName(path)}`;
  if (wait === false) {
    if (job.state === 'queued') return `Queued behind ${MAX_RUNNING} running requests; ${where}`;
    // The script names the answer only once its media are ready, after a
    // first request's download, which can take minutes: a short wait gives
    // the name when the media are kept, and the call never waits for more.
    const path = await Promise.race([answer, done.then(() => null, () => null), sleep(NAME_WAIT_MS, undefined)]);
    if (path === undefined) {
      const getting = job.media === 'audio'
        ? 'it is getting the video\'s audio track first (downloaded once, about 1 MB a minute)'
        : 'it is getting the video first (downloaded whole, once, which takes minutes on a long one)';
      return `Started; ${getting}, so the answer has no name yet; ${where}`;
    }
    if (path === null) await done; // it ended at once without naming one: report how
    return `Started; ${named(path)}; ${where}`;
  }
  const summary = await Promise.race([done, sleep(WAIT_SECONDS * 1000, null)]);
  if (summary === null) {
    return `Still ${job.state} after ${WAIT_SECONDS} seconds; ${job.path ? `${named(job.path)}; ` : ''}${where}`;
  }
  const text = (await readFile(job.path, 'utf8')).trimEnd();
  return `${text}\nSaved in the store as ${fileName(job.path)}\n${summary}`;
}

// What each kind of request downloads, said for that kind alone: a question
// and stills work on the video, a transcript on its audio track.
const downloadNote = 'A question needs the whole video, downloaded to the user\'s computer once, the first time it is needed, '
  + 'which takes minutes on a long one (about 2.5 for 78 minutes); later requests on it start at once.';
const stillsDownloadNote = 'Stills are cut from the whole video, which is downloaded to the user\'s computer once, the first time '
  + 'it is needed; that takes minutes on a long one (about 2.5 for 78 minutes), and later stills of it come at once.';
const audioNote = 'The first request on a video downloads its audio track to the user\'s computer once (about 1 MB a minute); '
  + 'later requests on it start at once.';
const savedNote = 'Every answer is saved in the store, where list_saved_transcripts_and_answers lists it, and returned if it arrives in time; '
  + 'copy_saved_transcript_or_answer_to_user_files copies it to the user\'s files when they ask.';

// Runs a tool, turns what it gives (text, or a list of content items when it
// includes pictures) or its error into a result Claude can read, and logs how
// it ended, so failures and slow calls show in the service log.
function toolResult(name, run) {
  const started = Date.now();
  const took = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
  return run().then(
    (given) => {
      const content = typeof given === 'string' ? [{ type: 'text', text: given }] : given;
      const characters = content.reduce((sum, item) => sum + (item.text ?? item.data).length, 0);
      console.log(`${name} ok in ${took()}, ${characters} characters`);
      return { content };
    },
    (error) => {
      console.log(`${name} failed in ${took()}: ${short(error.message)}`);
      return { content: [{ type: 'text', text: error.message }], isError: true };
    },
  );
}

export function createServer() {
  const server = new McpServer({ name: 'youtube', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  const day = (what) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date written YYYY-MM-DD').optional().describe(what);

  server.registerTool('search_youtube', {
    description: 'Search YouTube, as with its search box: videos on a topic, one the user half remembers, or channels and '
      + 'playlists. Each video comes with its title, link, channel and the channel\'s ID, date, length, views, likes, number '
      + 'of comments and the start of its description. When a channel in the results interests the user, go on inside it: '
      + 'give channel with words to search only there, channel alone for its newest videos (all of them, Shorts and '
      + 'streams included), or channel with most_viewed. For what is new on a topic, give words and after. A playlist '
      + 'alone lists its videos. Google gives 100 searches a day, and each page is one, so ask for a higher count rather '
      + 'than for pages; a channel alone and a playlist take none. The last line says how many are left: when it says they are '
      + 'running low, tell the user and keep the rest for what matters most to them. The results are not saved anywhere. Title and views do '
      + 'not show whether a video is good or right: when you recommend one you have not read, say so.',
    inputSchema: z.object({
      words: z.string().optional().describe('What to search for, in the language the videos would use; -word leaves a word out, a|b finds either'),
      channel: z.string().optional().describe('Only this channel: its ID from a result, its @name or a link to it'),
      playlist: z.string().optional().describe('List this playlist, by its ID or link; only count and page go with it'),
      type: z.enum(['video', 'channel', 'playlist']).optional().describe('What to find; unset is video'),
      length: z.enum(['short', 'medium', 'long']).optional().describe('Under 4 minutes, 4 to 20, or over 20'),
      after: day('Published on this day or later, YYYY-MM-DD'),
      before: day('Published before this day, YYYY-MM-DD'),
      most_viewed: z.boolean().optional()
        .describe('Most viewed first instead of most relevant. Loose matches can come first, and one or two can be missing'),
      live: z.enum(['now', 'upcoming', 'finished']).optional().describe('Only live streams: on now, still to come, or recordings of finished ones'),
      hd: z.boolean().optional().describe('Only videos in 720p or better'),
      country: z.string().optional().describe('Only what can be watched in this country, two letters, for example BD'),
      language: z.string().optional().describe('Lean towards this language, a code such as bn; others still come'),
      count: z.number().int().min(1).max(50).optional().describe('How many results; unset is 10'),
      page: z.string().optional().describe('The next page: the code at the end of the last result, with everything else the same'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, (request) => toolResult('search_youtube', () => searchYouTube(request)));

  server.registerTool('get_views_likes_and_comment_counts', {
    description: 'How YouTube videos are doing right now: views, likes and number of comments, with each video\'s title, link, '
      + 'channel and the channel\'s ID, date, length and the start of its description. Give one video, or up to 50 together to '
      + 'compare them. The numbers are of this moment, so give the date with them. Nobody but a video\'s owner can see its '
      + 'dislikes. A video that is private or deleted is named as missing. Free, and nothing is saved.',
    inputSchema: z.object({ videos: z.array(z.string()).min(1).max(50).describe('YouTube URLs or 11-character video IDs, for example ["dQw4w9WgXcQ"]') }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ videos }) => toolResult('get_views_likes_and_comment_counts', () => videoStats(videos)));

  server.registerTool('get_title_length_caption_language_and_saved_work', {
    description: 'Title, channel, length, and the language of the spoken-language captions of a YouTube video, and '
      + 'in its last line what is saved for it on the user\'s computer: each saved answer\'s kind and span (kept captions '
      + 'too), and the kept media. Call it once when a video first comes up in a chat, before anything else on it, so that a saved '
      + 'answer can spare a paid request; there is no need to call it again for the same video.',
    inputSchema: z.object({ video }),
    annotations: { readOnlyHint: true },
  }, ({ video }) => toolResult('get_title_length_caption_language_and_saved_work', () => describeVideo(video)));

  server.registerTool('get_youtube_captions', {
    description: 'Captions in the language spoken in the video, as timestamped paragraphs with links. '
      + 'Never machine-translated: if the user wants another language, translate them yourself. '
      + 'In automatic captions >> means YouTube noticed a change of speaker: it never says who, and it can miss a '
      + 'change or put one inside a person\'s sentence. '
      + 'Give start and end to read part of a long video. The first read of a video\'s captions keeps the whole track '
      + 'in the store (captions_0-ENDs_ID.md), and later reads come from there without asking YouTube; the header says '
      + 'which. A video without captions keeps nothing. To read kept captions from YouTube again, delete them with '
      + 'delete_saved_transcript_or_answer first, only if the user wants that.',
    inputSchema: z.object({ video, start: seconds('Start').optional(), end: seconds('End').optional() }),
  }, ({ video, start, end }) => toolResult('get_youtube_captions', () => transcript(video, start, end)));

  server.registerTool('ask_gemini_about_video_clip', {
    description: 'Ask Gemini a question about a clip of a YouTube video, for what happens in it or an overview of what is shown when. It sees the clip at 360p '
      + 'and hears its sound, about 100 tokens a second; clips up to 5 minutes were tested. It reads only text about '
      + '18 pixels high or more in a 720p frame. Times in its answers are video time, and for things seen they run up '
      + 'to 1 second early: to look at a moment it timed at T, get the frames at T and T+1. Paid per request; a saved answer, which '
      + 'get_title_length_caption_language_and_saved_work lists, costs nothing. '
      + `${downloadNote} ${savedNote}`,
    inputSchema: z.object({
      video,
      start: seconds('Clip start'),
      end: seconds('Clip end'),
      prompt: z.string().min(1).describe('What to ask about the clip, for example what happens when the speaker points at the board'),
      ...geminiSettings,
    }),
    annotations: { openWorldHint: true },
  }, ({ video, start, end, prompt, wait, ...settings }) => toolResult('ask_gemini_about_video_clip', async () => {
    if (end <= start) throw new Error('end must be after start');
    const label = `${videoId(video)} question ${start}-${end}s`;
    return runRequest({ video, start, end, prompt, ...settings }, label, wait);
  }));

  server.registerTool('transcribe_video_speech', {
    description: 'Transcribe the speech of a YouTube video, with a number for each speaker, with Microsoft\'s '
      + 'MAI-Transcribe 2.5, a speech-to-text model: by default the whole video in one request (a 45-minute debate took 19 seconds '
      + 'and cost $0.076; $0.10 an hour of audio). Give start and end only for part of a video. Paid per request; a '
      + 'saved transcript (speech_START-ENDs_ID.md, which get_title_length_caption_language_and_saved_work lists) costs nothing. '
      + `${audioNote} ${savedNote}\n\n`
      + 'The transcript is a header, then lines "[MM:SS.mmm] S0: text" in video time. Read the header and pass on '
      + 'what it says. Speakers are numbered by the model, not named, and the numbers hold only within one '
      + 'transcript, and one person can get two: name them only from what is said (a host introducing a guest) or '
      + 'what the user tells you, and say so; a short reply inside a long turn may be given to the wrong speaker. When '
      + 'two people talk at once, both can go under one number (one man\'s accusation and the other\'s denial came as '
      + 'one speaker\'s line, as if the accuser denied it himself): before saying who said a line in crosstalk, check '
      + 'it fits that speaker\'s side. The model marks no doubt: every word reads as certain, clear or not, even under '
      + 'background speech no one could make out, and the same audio sent again came back with a few words '
      + 'different, so a second request is no check on the first. A misheard word is mostly written as its sound, '
      + 'often not a real word or a near miss (ক্যামেরাব্যান্ড for ক্যামেরাম্যান, "dharm respect" for Hindi '
      + 'dharmnirpeksh): from the language and the subject you can usually tell the intended word. Judge the '
      + 'transcript yourself, against the captions if the video has any. Look for a language or script that does not '
      + 'fit the title or channel, sentences that do not follow, and words that cannot be what was said there: one that '
      + 'does not exist, breaks the sentence, comes from the wrong field, or nearly matches a name the discussion is '
      + 'about. Judge what the words can be, not whether what is said is true: speakers are often wrong or mislead, '
      + 'and the transcript must keep what they said. Look up the topic\'s names and terms with a web search. Give the '
      + 'likely word as your inference without changing the transcript, tell the user it is unverified, and if one spot '
      + 'matters, offer it for them to check. It writes some regional word forms in the '
      + 'standard language (পারব for a speaker\'s পারমু): say so when the speaker\'s own words or dialect matter. '
      + 'On four hard Bengali and Hindi videos it was about as good as YouTube\'s automatic captions, failing '
      + 'differently. It writes fillers, and in '
      + 'mixed speech often each language in its own script. Every word\'s times are kept beside it, under its whole name '
      + 'followed by .reply.json (speech_0-60s_ID.md.reply.json), which read_saved_transcript_or_answer reads by span, for finding the second a word was said.',
    inputSchema: z.object({
      video,
      start: seconds('Start; unset is the start of the video').optional(),
      end: seconds('End; unset is the end of the video').optional(),
      wait: waitSetting('the speech-to-text service'),
      note: z.string().optional().describe('Why this request, kept with its record'),
      allow_over_media_limit: allowOverMediaLimit,
      repeat: z.boolean().optional().describe('Send even if the same transcription is running; unset, that is refused'),
    }),
    annotations: { openWorldHint: true },
  }, ({ video, start, end, wait, ...settings }) => toolResult('transcribe_video_speech', async () => {
    if (start !== undefined && end !== undefined && end <= start) throw new Error('end must be after start');
    const label = `${videoId(video)} speech ${start ?? 0}-${end ?? 'end'}s`;
    return runRequest({ video, start, end, speech: true, ...settings }, label, wait);
  }));

  server.registerTool('get_video_frames_at_times', {
    description: 'Get still frames of a YouTube video at the times you give, as pictures to look at yourself, each after '
      + 'a line with its time: for slides, a board, on-screen text, code, numbers or anything else visible. They come at '
      + 'the resolution kept on the user\'s computer, 720p for most videos. Free: no other model looks at them. In a 720p frame, '
      + 'text 6 pixels high or more reads almost always right, 5 pixels only in part, and 4 hardly at all: write ? for a '
      + 'character you cannot make out, and say which readings are uncertain. Each picture takes room in the chat, so ask '
      + 'for the frames you need. They are not saved, and can be cut again at once; what you found stays only in this '
      + 'chat, so when the user wants it kept, write a note with the video\'s ID and the times in it, with save_text_to_user_file. '
      + `${stillsDownloadNote} If a download outlasts the call, the result says so: call again a little later.`,
    inputSchema: z.object({
      video,
      times: z.array(z.number().min(0)).min(1).max(MAX_STILLS)
        .describe('When to take each still, in seconds from the start of the video; decimals allowed, for example '
          + `[2531, 2532]; at most ${MAX_STILLS} in one call`),
      allow_over_media_limit: allowOverMediaLimit,
    }),
    annotations: { openWorldHint: true },
  }, ({ video, times, allow_over_media_limit }) => toolResult('get_video_frames_at_times', async () => {
    const id = videoId(video);
    const cutting = cutStills(id, times, allow_over_media_limit, (line) => console.log(`stills ${id}: ${short(line)}`));
    // A first request's download can outlast the call. It goes on, and the
    // next call finds the video kept, or meets the same error and shows it.
    cutting.catch(() => {});
    const stills = await Promise.race([cutting, sleep(WAIT_SECONDS * 1000, null)]);
    if (stills === null) {
      return `No stills yet: the video is still being downloaded after ${WAIT_SECONDS} seconds. The download goes on; `
        + 'call get_video_frames_at_times again with the same times in a minute or two.';
    }
    return stills.flatMap(({ time, jpeg }) => [
      { type: 'text', text: `Still at [${time}]` },
      { type: 'image', data: jpeg, mimeType: 'image/jpeg' },
    ]);
  }));

  server.registerTool('list_saved_videos', {
    description: 'List the videos in the store on the user\'s computer, most recently used first: title, number of saved '
      + 'answers (Gemini\'s, speech-to-text transcripts and kept captions), kept media and the disk they use, last '
      + 'use; and the total against the media limit.',
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true },
  }, () => toolResult('list_saved_videos', () => storedVideos()));

  server.registerTool('list_saved_transcripts_and_answers', {
    description: 'One video\'s saved material: Gemini\'s answers, the speech-to-text transcripts, and '
      + 'its kept captions. A name\'s start says which service made it: speech_ is the speech-to-text '
      + 'model\'s, question_, transcript_ and stills_ (older transcripts of clips and readings of still frames, kept) '
      + 'are Gemini\'s, captions_ is YouTube\'s. Each is listed with its span, settings, date and state and, once its request '
      + 'has ended, its time, finish reason, tokens and cost; then the video\'s kept media; and this server\'s requests '
      + 'for it, including queued ones, ones still getting their media, and ones that failed before anything was sent. '
      + 'The states are ok; partial, cut off, so do not rely on it; failed, with only its record; and running. Use it '
      + 'when get_title_length_caption_language_and_saved_work lists saved material that may cover the need, to see its details, and after a request started '
      + 'with wait set to false; read one with read_saved_transcript_or_answer.',
    inputSchema: z.object({ video }),
    annotations: { readOnlyHint: true },
  }, ({ video }) => toolResult('list_saved_transcripts_and_answers', async () => {
    const text = await videoMaterial(video);
    const jobs = jobsFor(videoId(video));
    return jobs.length > 0 ? `${text}\n\nRequests from this server since it started:\n${jobs.join('\n')}` : text;
  }));

  server.registerTool('read_saved_transcript_or_answer', {
    description: 'Read one saved answer of a video, Gemini\'s, the speech-to-text model\'s or kept captions, by the '
      + 'name list_saved_transcripts_and_answers shows; or its record (that name, then .record.json), which holds the request\'s settings and, for a '
      + 'Gemini answer, Gemini\'s summary of its thinking; or, for a transcript or kept captions, the service\'s whole '
      + 'reply (that name, then .reply.json): every word\'s times for a transcript, the caption events for captions. With start '
      + 'and/or end, only the part of a timed answer or reply in that span: a transcript\'s or captions\' lines, a '
      + 'Gemini transcript\'s segments, a reply\'s words or caption events. Read a long transcript, and any reply, by '
      + 'span. To find when a word was said, find the passage in the timed transcript, then read the reply\'s words '
      + 'for those few seconds. Other answers and records have no times and are read whole. In a Gemini transcript '
      + 'that list_saved_transcripts_and_answers says marks doubt in its text, {word?} is a best reading of a poor sound, [unclear] sound '
      + 'that suggests no word, [crosstalk] voices that cannot be followed: keep the marks when you quote it.',
    inputSchema: z.object({
      video,
      name: answerName,
      start: seconds('Only the part from').optional(),
      end: seconds('Only the part up to').optional(),
    }),
    annotations: { readOnlyHint: true },
  }, ({ video, name, start, end }) => toolResult('read_saved_transcript_or_answer', () => readMaterial(video, name, start, end)));

  server.registerTool('delete_downloaded_video_and_audio', {
    description: 'Delete a video\'s kept media, only when the user agrees: offer it when they are done with the video, '
      + 'and when a download is refused over the media limit, let them choose which to delete. Its saved answers '
      + 'are kept; a later request on the video downloads again what it needs. With video_only, only the video stream is '
      + 'deleted and the audio kept, which is enough for transcripts. Refused while a request on the video runs.',
    inputSchema: z.object({ video, video_only: z.boolean().optional().describe('Delete only the video stream, keeping the audio') }),
    annotations: { destructiveHint: true },
  }, ({ video, video_only }) => toolResult('delete_downloaded_video_and_audio', () => deleteVideoMedia(video, video_only)));

  server.registerTool('delete_saved_transcript_or_answer', {
    description: 'Delete one saved answer of a video, Gemini\'s, the speech-to-text model\'s or kept captions, with its '
      + 'record. Only when the user asks for that one to be deleted.',
    inputSchema: z.object({ video, name: z.string().describe('The answer\'s name as list_saved_transcripts_and_answers shows it') }),
    annotations: { destructiveHint: true },
  }, ({ video, name }) => toolResult('delete_saved_transcript_or_answer', () => deleteAnswer(video, name)));

  server.registerTool('copy_saved_transcript_or_answer_to_user_files', {
    description: `Copy one saved answer of a video (a Gemini answer, a transcript or kept captions) to a file in `
      + `${FILES_DIR} on the user's computer, only when the user asks to keep it there. The copy is made on the `
      + 'computer, so a long transcript does not pass through the chat; the store keeps its own copy. For part of an '
      + 'answer, or your own notes, use save_text_to_user_file instead.',
    inputSchema: z.object({
      video,
      name: z.string().describe('The answer\'s name as list_saved_transcripts_and_answers shows it'),
      save_as: z.string().describe('Path inside the saved-files folder, for example Hegel/sec_75-76.md; folders are created as needed'),
      overwrite,
    }),
  }, ({ video, name, save_as, overwrite }) => toolResult('copy_saved_transcript_or_answer_to_user_files', async () => {
    const destination = insidePath(save_as);
    if (existsSync(destination) && !overwrite) throw new Error(`${save_as} already exists; set overwrite to true to replace it`);
    await copyAnswer(video, name, destination, overwrite);
    return `Copied ${name} to ${save_as} in ${FILES_DIR}`;
  }));

  server.registerTool('list_user_files', {
    description: `List the files saved in ${FILES_DIR} on the user's computer, or in one folder inside it.`,
    inputSchema: z.object({ folder: z.string().optional().describe('A folder inside the saved-files folder') }),
    annotations: { readOnlyHint: true },
  }, ({ folder }) => toolResult('list_user_files', () => listFiles(folder)));

  server.registerTool('read_user_file', {
    description: `Read a text file saved in ${FILES_DIR}.`,
    inputSchema: z.object({ path: z.string().describe('Path inside the saved-files folder, as list_user_files shows it') }),
    annotations: { readOnlyHint: true },
  }, ({ path }) => toolResult('read_user_file', () => readText(path)));

  server.registerTool('save_text_to_user_file', {
    description: `Save text, such as notes or a summary, to a file in ${FILES_DIR} on the user's computer. Folders are created as needed.`,
    inputSchema: z.object({
      path: z.string().describe('Path inside the saved-files folder, for example Hegel/notes.md'),
      content: z.string().describe('The text to save'),
      overwrite,
    }),
  }, ({ path, content, overwrite }) => toolResult('save_text_to_user_file', () => writeText(path, content, overwrite)));

  return server;
}

export function createApp() {
  const own = ['127.0.0.1', 'localhost', ...ROUTES.map(({ url }) => url.hostname)];
  // A browser names the page a request comes from: our own sign-in page, or Claude's site.
  const app = createMcpExpressApp({ host: HOST, allowedHosts: own, allowedOrigins: [...own, 'claude.ai', 'claude.com'] });
  // The tunnels forward from this machine; rate limits should count the address
  // they forward for, not the tunnel's own.
  app.set('trust proxy', 'loopback');

  app.get('/health', (req, res) => res.type('text/plain').send('awake\n'));

  const provider = new PassphraseProvider();
  // Claude checks that the sign-in pages name the address it asked, so each
  // route has its own; the clients, the tokens and the passphrase are shared.
  const routes = ROUTES.map((route) => ({
    ...route,
    signInPages: mcpAuthRouter({
      provider, issuerUrl: route.url, resourceServerUrl: route.mcpUrl, resourceName: 'YouTube on my computer',
    }),
    signedIn: requireBearerAuth({
      verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(route.mcpUrl),
    }),
  }));
  const route = (req) => routeOf(routes, req.headers.host);
  app.use((req, res, next) => route(req).signInPages(req, res, next));
  app.use(provider.signInRouter());

  // Serves both generations of MCP clients: since the specification of
  // 2026-07-28 a client asks server/discover, whose answer holds the
  // instructions; earlier ones open with initialize. Every request gets a
  // server of its own, and nothing is kept between requests. The reply is a
  // stream from the start, with a sign of life every 15 seconds, so a call
  // that takes minutes is not silent on its way through a tunnel.
  const mcp = toNodeHandler(createMcpHandler(createServer, {
    responseMode: 'sse', onerror: (error) => console.log(short(`MCP: ${error.message}`)),
  }));

  app.post('/mcp', (req, res, next) => route(req).signedIn(req, res, next), async (req, res) => {
    // One short line per request, so the service log shows what Claude asked
    // for, without keeping whole notes or transcripts; toolResult logs the end.
    const { method, params } = req.body ?? {};
    // Long values (prompts, note text) are cut one by one, so a long prompt
    // cannot push the other arguments out of the line.
    const cut = (key, value) => (typeof value === 'string' && value.length > 80 ? `${value.slice(0, 80)}...` : value);
    const call = method === 'tools/call' ? `tools/call ${params?.name} ${JSON.stringify(params?.arguments, cut)}` : String(method);
    console.log(short(`${route(req).name}: ${call}`));
    await mcp(req, res, req.body);
  });

  // Stateless: there is no session stream to open or close.
  const notAllowed = (req, res) => res.status(405).json({
    jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null,
  });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);

  return app;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await checkSkillScripts();
  createApp().listen(PORT, HOST, () => console.log(
    `YouTube connector on http://${HOST}:${PORT}/mcp for ${ROUTES.map(({ mcpUrl }) => mcpUrl).join(' and ')}`));
}
