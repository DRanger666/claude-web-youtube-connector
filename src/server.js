// MCP server that gives Claude on the web this machine's YouTube tools.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { PassphraseProvider } from './auth.js';
import { FILES_DIR, insidePath, listFiles, readText, writeText } from './files.js';
import { MAX_RUNNING, fileName, jobsFor, startJob } from './gemini.js';
import {
  checkGeminiScript, copyAnswer, deleteAnswer, deleteVideoMedia, describeVideo, readMaterial, storedVideos, transcript,
  videoId, videoMaterial,
} from './youtube.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 8790);
// The address Claude uses, such as https://machine.example.ts.net; the server
// itself listens only on this machine.
const PUBLIC_URL = new URL(process.env.PUBLIC_URL ?? `http://127.0.0.1:${PORT}`);
const MCP_URL = new URL('/mcp', PUBLIC_URL);
// claude.ai stops waiting for a tool after 230 seconds; answer before that.
const WAIT_SECONDS = Number(process.env.GEMINI_WAIT_SECONDS ?? 200);

// What applies across the tools. claude.ai passes on only the first 4,095
// characters, and only once one of this server's tools has run in the chat;
// before that, Claude has only the tool descriptions, which arrive whole
// (measured 2026-12-03). Every line here stays in the chat's context, so this
// holds only what Claude needs before it picks a tool, and a rule that must
// hold from the first call is in the tools' descriptions too. How to use a
// tool goes in its description; what to do after a result goes in that result
// or its error.
const INSTRUCTIONS = `YouTube tools that run on the user's own computer.

For each video, use captions first. For speech in a video without usable
captions, use transcribe (a speech-to-text model, cheap, the whole video at
once). Use Gemini only for what neither gives: anything visual (slides, a
board, on-screen text, what happens on screen).

- When a video first comes up in a chat, call video_info once: it also says
  what is saved for the video.
- Every Gemini request is paid from the user's OpenRouter balance, failed ones
  too, and a saved answer costs nothing: use one when it covers the need. Ask
  for the clip or stills you need, not a whole video: start with one short
  clip, and size the next from its result.
- If a request fails, change it rather than sending it again, unless its error
  says to try again.
- Leave Gemini's settings unset at first. Change one only for a reason a
  result gave you, tell the user what you changed and why, and put the reason
  in note. Change the model only with the user.
- Tool calls run one at a time. To run several Gemini requests at once, set
  wait to false on each, then collect the answers through video_material.
- Gemini can be wrong without marking doubt. Say which observations came from
  Gemini, keep the doubt it marked, and tell the user what remains uncertain.
  Cite captions with their timestamped links, and say when only part of a
  video was processed.
- Delete kept media or saved answers only when the user asks or agrees.
- Everything a request gives (captions too) is kept in the store, once. The
  user's own folder is the store's files/: put files there only when they
  ask (copy_answer copies a saved answer, save_file writes your notes);
  read_file reads what they put there. ${FILES_DIR}`;

const video = z.string().describe('YouTube URL or 11-character video ID');
const answerName = z.string().describe('The answer\'s name as video_material shows it; that name followed by .record.json for its '
  + 'record, or by .reply.json for the service\'s whole reply (a transcript\'s every word\'s times, or YouTube\'s caption events)');
const overwrite = z.boolean().optional().describe('Replace the file if it already exists');
const seconds = (what) => z.number().int().min(0).describe(`${what}, in seconds from the start of the video`);

const short = (text) => (text.length > 300 ? `${text.slice(0, 300)}...` : text);

// How long a call waits for its request, which runs as a job that always
// writes its result to the store. service names what the request goes to.
const waitSetting = (service) => z.boolean().optional().describe(`Wait up to ${WAIT_SECONDS} seconds for the answer (the `
  + 'default); a slower request keeps running, and the call returns its name. Set to false to start the request and '
  + 'return at once: for several requests at once, or for the first request on a video that video_info shows is long. '
  + 'Then check video_material for the answer, later if it is still running; do not send it again meanwhile. A request '
  + `can take minutes: a first one on a video downloads its media first, and when ${service} is busy or unreachable the `
  + 'server waits and tries again, five attempts in all over about a minute and a half');

// How much Gemini thinks; unset is the level tests found best for the tool.
const thinkingLevel = (unset) => z.enum(['low', 'medium', 'high', 'xhigh']).optional()
  .describe(`How much Gemini reasons before answering; thinking counts against the output limit and is billed as output. `
    + `Unset is ${unset}. If an answer stopped at MAX_TOKENS with most of its output spent thinking, a lower level may `
    + 'fit; if Gemini misread a clip, a higher one may help. Not every model accepts every level');

// Settings every Gemini tool takes.
const geminiSettings = {
  wait: waitSetting('Gemini'),
  max_output_tokens: z.number().int().positive().optional()
    .describe('Cap on thinking plus answer tokens. Unset means the model maximum; set it only to cap what one request can cost'),
  model: z.string().optional().describe('OpenRouter model ID. Unset uses the default; change it only with the user'),
  note: z.string().optional().describe('Why you chose these settings, kept with the request\'s record'),
  allow_over_media_limit: z.boolean().optional()
    .describe('Allow this one download past the store\'s kept-media limit. Set it only after the user has seen the kept videos the refusal lists and agrees'),
  repeat: z.boolean().optional()
    .describe('Send even if an identical request is running, for a second, independent answer; unset, the request waits for that one and returns its answer'),
};

// The answer is kept in the store, its one copy; copy_answer gives the user
// one. How long a call with wait set to false waits for the answer's name.
const NAME_WAIT_MS = 2000;

async function runGemini(request, label, wait) {
  const { allow_over_media_limit: allowOverMediaLimit, repeat, ...rest } = request;
  const { job, answer, done } = startJob({ ...rest, allowOverMediaLimit, repeat }, label);
  const id = videoId(request.video);
  const where = `video_material for ${id} shows its state and, once it has ended, its finish reason, tokens and cost; read_material then reads it`;
  const named = (path) => `the answer will be saved in the store as ${fileName(path)}`;
  if (wait === false) {
    if (job.state === 'queued') return `Queued behind ${MAX_RUNNING} running requests; ${where}`;
    // The script names the answer only once its media are ready, after a
    // first request's download, which can take minutes: a short wait gives
    // the name when the media are kept, and the call never waits for more.
    const path = await Promise.race([answer, done.then(() => null, () => null), sleep(NAME_WAIT_MS, undefined)]);
    if (path === undefined) {
      const getting = job.media === 'audio'
        ? 'it is getting the video\'s audio first (a first transcript of a video downloads its audio track, about 1 MB a '
          + 'minute, never the video)'
        : 'it is getting the video first (a first question or stills request on a video downloads the whole video, '
          + 'which takes minutes on a long one)';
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

// Said in both Gemini tools' descriptions.
const downloadNote = 'The first question or stills request on a video downloads the whole video to this computer once, '
  + 'which takes minutes on a long one (about 2.5 for 78 minutes); later requests on it start at once. A transcript '
  + 'downloads only the audio track (about 1 MB a minute).';
const stillsDownloadNote = 'The first stills request or question on a video downloads the whole video to this computer '
  + 'once, which takes minutes on a long one (about 2.5 for 78 minutes); later requests on it start at once. Audio kept '
  + 'from a transcript is not enough: video_info shows whether the video itself is kept.';
const audioNote = 'The first request on a video downloads only its audio track to this computer (about 1 MB a minute), '
  + 'never the video.';
const savedNote = 'Every answer is saved in the store, where video_material lists it, and returned if it arrives in time; '
  + 'copy_answer copies it to the user\'s files when they ask.';

// How to ask for a transcript and how to judge one. Gemini is asked because
// captions are missing or poor, so Claude is the only check on its words.
const transcriptNote = `Transcripts: set transcript to true for a structured transcript of the clip's speech in its
original language; only the sound is sent, and only 60 and 120 second clips were tested this way, so start there.
Leave thinking_level unset (medium) for a clip's first transcript, and never use low, which sometimes did not
think at all and then marked no doubt. A transcript marks doubt in the text: {word?} a word whose sound was poor,
[unclear] sound that suggests no word, [crosstalk] voices that cannot be followed. Keep the markers when you quote
it. Unmarked words can still be wrong: Gemini writes some guesses that fit the context without a marker.

Nothing checks a Gemini transcript but you. Look for: thinking tokens near 0; a language or script that does not fit
the title, description or channel; many marks, or a thought summary (in the answer's record) unsure who is
speaking, which language it is, or what is said; sentences that do not follow, repeated segments, or times out of
order; words that cannot be what was said there: one that does not exist, breaks the sentence, comes from the
wrong field, or nearly matches a name the discussion is about. Judge what the words can be, not whether what is
said is true: speakers are often wrong or mislead, and the transcript must keep what they said. Names, places and
specialist terms are often outside standard vocabulary, so look up the ones the topic involves with a web search;
that shows a misheard name, and also an odd word that is right. Report a suspected mishearing with the likely word
as your inference; never change the transcript.

When you see such signs, tell the user which, and ask whether to send the clip again at thinking_level high, with
a rough cost (at least the first request's). High is untested on transcripts: it may hear better, or guess more
from the context and mark less doubt. Resend only if the user agrees, with the reason in note, and compare: where
the answers differ, give both readings as doubtful; where they agree, that is not proof. The title, description or
the user's words may be reason to ask about high before the first request. Always tell the user what remains
uncertain and that a Gemini transcript is unverified; if one spot matters, offer it for them to check.`;

// Runs a tool, turns its text or error into a result Claude can read, and logs
// how it ended, so failures and slow calls show in the service log.
function textResult(name, run) {
  const started = Date.now();
  const took = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
  return run().then(
    (text) => {
      console.log(`${name} ok in ${took()}, ${text.length} characters`);
      return { content: [{ type: 'text', text }] };
    },
    (error) => {
      console.log(`${name} failed in ${took()}: ${short(error.message)}`);
      return { content: [{ type: 'text', text: error.message }], isError: true };
    },
  );
}

export function createServer() {
  const server = new McpServer({ name: 'youtube', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  server.registerTool('video_info', {
    description: 'Title, channel, length, and the language of the spoken-language captions of a YouTube video, and '
      + 'in its last line what is saved for it on this computer: each saved answer\'s kind and span (kept captions '
      + 'too), and the kept media. Call it once when a video first comes up in a chat, before anything else on it, so that a saved '
      + 'answer can spare a paid Gemini request; there is no need to call it again for the same video.',
    inputSchema: { video },
    annotations: { readOnlyHint: true },
  }, ({ video }) => textResult('video_info', () => describeVideo(video)));

  server.registerTool('captions', {
    description: 'Captions in the language spoken in the video, as timestamped paragraphs with links. '
      + 'Never machine-translated: if the user wants another language, translate them yourself. '
      + 'Give start and end to read part of a long video. The first read of a video\'s captions keeps the whole track '
      + 'in the store (captions_0-ENDs_ID.md), and later reads come from there without asking YouTube; the header says '
      + 'which. A video without captions keeps nothing. To read kept captions from YouTube again, delete them with '
      + 'delete_answer first, only if the user wants that.',
    inputSchema: { video, start: seconds('Start').optional(), end: seconds('End').optional() },
  }, ({ video, start, end }) => textResult('captions', () => transcript(video, start, end)));

  server.registerTool('gemini', {
    description: 'Ask Gemini about a clip of a YouTube video, for what captions cannot give. It sees the clip at 360p '
      + 'and hears its sound, about 100 tokens a second; clips up to 5 minutes were tested. It reads only text about '
      + '18 pixels high or more in a 720p frame: for smaller text or other detail, use gemini_stills. Times in its '
      + 'answers are video time. Give a prompt, or set transcript to true. Paid per request; a saved answer, which '
      + 'video_info lists, costs nothing. '
      + `${downloadNote} ${savedNote}\n\n${transcriptNote}`,
    inputSchema: {
      video,
      start: seconds('Clip start'),
      end: seconds('Clip end'),
      prompt: z.string().optional().describe('What to ask about the clip, for example what happens when the speaker points at the board'),
      transcript: z.boolean().optional().describe('Return a transcript of the clip instead of answering a prompt; see Transcripts above'),
      ...geminiSettings,
      thinking_level: thinkingLevel('medium'),
    },
    annotations: { openWorldHint: true },
  }, ({ video, start, end, prompt, transcript: transcriptMode, wait, ...settings }) => textResult('gemini', async () => {
    if (end <= start) throw new Error('end must be after start');
    if (!transcriptMode && !prompt) throw new Error('Give a prompt, or set transcript to true');
    const label = `${videoId(video)} ${transcriptMode ? 'transcript' : 'question'} ${start}-${end}s`;
    return runGemini({ video, start, end, prompt, transcriptMode, ...settings }, label, wait);
  }));

  server.registerTool('transcribe', {
    description: 'Transcribe the speech of a YouTube video that has no usable captions, with Microsoft\'s MAI-Transcribe '
      + '2.5, a speech-to-text model: by default the whole video in one request (a 45-minute debate took 19 seconds '
      + 'and cost $0.076; $0.10 an hour of audio). Give start and end only for part of a video. Paid per request; a '
      + 'saved transcript (speech_START-ENDs_ID.md, which video_info lists) costs nothing. '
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
      + 'dharmnirpeksh): from the language and the subject you can usually tell the intended word. Judge the words '
      + 'yourself (also look up names and terms with a web search), give the likely word as your inference without '
      + 'changing the transcript, and tell the user it is unverified. It writes some regional word forms in the '
      + 'standard language (পারব for a speaker\'s পারমু): say so when the speaker\'s own words or dialect matter. '
      + 'On four hard Bengali and Hindi videos it was about as good as YouTube\'s automatic captions, failing '
      + 'differently. It writes fillers, and in '
      + 'mixed speech often each language in its own script. Every word\'s times are kept in NAME.reply.json, which '
      + 'read_material reads by span, for finding the second a word was said. Use the gemini tool\'s transcript instead when '
      + 'the user asks, or for a stretch where knowing which words were unclear matters.',
    inputSchema: {
      video,
      start: seconds('Start; unset is the start of the video').optional(),
      end: seconds('End; unset is the end of the video').optional(),
      wait: waitSetting('the speech-to-text service'),
      note: z.string().optional().describe('Why this request, kept with its record'),
      allow_over_media_limit: geminiSettings.allow_over_media_limit,
      repeat: z.boolean().optional().describe('Send even if the same transcription is running; unset, that is refused'),
    },
    annotations: { openWorldHint: true },
  }, ({ video, start, end, wait, ...settings }) => textResult('transcribe', async () => {
    if (start !== undefined && end !== undefined && end <= start) throw new Error('end must be after start');
    const label = `${videoId(video)} speech ${start ?? 0}-${end ?? 'end'}s`;
    return runGemini({ video, start, end, speech: true, ...settings }, label, wait);
  }));

  server.registerTool('gemini_stills', {
    description: 'Ask Gemini about still frames of a YouTube video at the times you give, at the video\'s full resolution '
      + '(720p for most), each labelled with its time: for text, code, numbers or anything that needs careful looking. '
      + 'A still reads text about 6 pixels high in a 720p frame. About 1,300 input tokens a still; paid per request; '
      + 'a saved answer, which video_info lists, costs nothing. '
      + `${stillsDownloadNote} ${savedNote}\n\n`
      + 'Gemini\'s times for things seen in a clip run up to 1 second early: to look at a moment it timed at T, ask for '
      + 'stills at T and T+1. Leave thinking_level unset (low): higher levels cost 3-4 times as much and read no better. '
      + 'Gemini writes ? for a character it cannot read, but at small sizes it swaps look-alikes (5/S, 9/5, 8/B) '
      + 'without one: for a code or number that matters, ask two or three times and compare, and say that agreement '
      + 'is not proof.',
    inputSchema: {
      video,
      times: z.array(z.number().min(0)).min(1)
        .describe('When to take each still, in seconds from the start of the video; decimals allowed, for example [2531, 2532]'),
      prompt: z.string().min(1).describe('What to ask about the stills, for example to copy the text on the slide exactly'),
      detail: z.enum(['high', 'low']).optional()
        .describe('How closely Gemini looks. Unset is high; low saves only a few percent, for many stills of large text'),
      ...geminiSettings,
      thinking_level: thinkingLevel('low'),
    },
    annotations: { openWorldHint: true },
  }, ({ video, times, prompt, wait, ...settings }) => textResult('gemini_stills', async () => {
    const span = times.length === 1 ? `${times[0]}s` : `${Math.min(...times)}-${Math.max(...times)}s`;
    const label = `${videoId(video)} stills ${span}`;
    return runGemini({ video, stills: times, prompt, ...settings }, label, wait);
  }));

  server.registerTool('stored_videos', {
    description: 'List the videos in the store on this computer, most recently used first: title, number of saved '
      + 'answers (Gemini\'s, speech-to-text transcripts and kept captions), kept media and the disk they use, last '
      + 'use; and the total against the media limit.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, () => textResult('stored_videos', () => storedVideos()));

  server.registerTool('video_material', {
    description: 'One video\'s saved material: Gemini\'s answers, the speech-to-text transcripts of the transcribe '
      + 'tool, and its kept captions. A name\'s start says which service made it: transcript_, question_ and stills_ '
      + 'are Gemini\'s, speech_ is the speech-to-text model\'s, captions_ is YouTube\'s. Each is listed with its span, settings, date and state and, once its request '
      + 'has ended, its time, finish reason, tokens and cost; then the video\'s kept media; and this server\'s requests '
      + 'for it, including queued ones, ones still getting their media, and ones that failed before anything was sent. '
      + 'The states are ok; partial, cut off, so do not rely on it; failed, with only its record; and running. A Gemini '
      + 'transcript marked OLDER prompt was made with an earlier transcript prompt: usable, but tell the user. Use it '
      + 'when video_info lists saved material that may cover the need, to see its details, and after a request started '
      + 'with wait set to false; read one with read_material.',
    inputSchema: { video },
    annotations: { readOnlyHint: true },
  }, ({ video }) => textResult('video_material', async () => {
    const text = await videoMaterial(video);
    const jobs = jobsFor(videoId(video));
    return jobs.length > 0 ? `${text}\n\nRequests from this server since it started:\n${jobs.join('\n')}` : text;
  }));

  server.registerTool('read_material', {
    description: 'Read one saved answer of a video, Gemini\'s, the speech-to-text model\'s or kept captions, by the '
      + 'name video_material shows; or its record (NAME.record.json), which holds the request\'s settings and, for a '
      + 'Gemini answer, Gemini\'s summary of its thinking; or, for a transcript or kept captions, the service\'s whole '
      + 'reply (NAME.reply.json): every word\'s times for a transcript, the caption events for captions. With start '
      + 'and/or end, only the part of a timed answer or reply in that span: a transcript\'s or captions\' lines, a '
      + 'Gemini transcript\'s segments, a reply\'s words or caption events. Read a long transcript, and any reply, by '
      + 'span. To find when a word was said, find the passage in the timed transcript, then read the reply\'s words '
      + 'for those few seconds. Questions, stills and records have no times and are read whole.',
    inputSchema: {
      video,
      name: answerName,
      start: seconds('Only the part from').optional(),
      end: seconds('Only the part up to').optional(),
    },
    annotations: { readOnlyHint: true },
  }, ({ video, name, start, end }) => textResult('read_material', () => readMaterial(video, name, start, end)));

  server.registerTool('delete_video_media', {
    description: 'Delete a video\'s kept media, only when the user agrees: offer it when they are done with the video, '
      + 'and when a download is refused over the media limit, let them choose which to delete. Its saved answers '
      + 'are kept; a later Gemini request on the video downloads it again. With video_only, only the video stream is '
      + 'deleted and the audio kept, which is enough for transcripts. Refused while a request on the video runs.',
    inputSchema: { video, video_only: z.boolean().optional().describe('Delete only the video stream, keeping the audio') },
    annotations: { destructiveHint: true },
  }, ({ video, video_only }) => textResult('delete_video_media', () => deleteVideoMedia(video, video_only)));

  server.registerTool('delete_answer', {
    description: 'Delete one saved answer of a video, Gemini\'s, the speech-to-text model\'s or kept captions, with its '
      + 'record. Only when the user asks for that one to be deleted.',
    inputSchema: { video, name: z.string().describe('The answer\'s name as video_material shows it') },
    annotations: { destructiveHint: true },
  }, ({ video, name }) => textResult('delete_answer', () => deleteAnswer(video, name)));

  server.registerTool('copy_answer', {
    description: `Copy one saved answer of a video (a Gemini answer, a transcript or kept captions) to a file in `
      + `${FILES_DIR} on the user's computer, only when the user asks to keep it there. The copy is made on the `
      + 'computer, so a long transcript does not pass through the chat; the store keeps its own copy. For part of an '
      + 'answer, or your own notes, use save_file instead.',
    inputSchema: {
      video,
      name: z.string().describe('The answer\'s name as video_material shows it'),
      save_as: z.string().describe('Path inside the saved-files folder, for example Hegel/sec_75-76.md; folders are created as needed'),
      overwrite,
    },
  }, ({ video, name, save_as, overwrite }) => textResult('copy_answer', async () => {
    const destination = insidePath(save_as);
    if (existsSync(destination) && !overwrite) throw new Error(`${save_as} already exists; set overwrite to true to replace it`);
    await copyAnswer(video, name, destination, overwrite);
    return `Copied ${name} to ${save_as} in ${FILES_DIR}`;
  }));

  server.registerTool('list_files', {
    description: `List the files saved in ${FILES_DIR} on the user's computer, or in one folder inside it.`,
    inputSchema: { folder: z.string().optional().describe('A folder inside the saved-files folder') },
    annotations: { readOnlyHint: true },
  }, ({ folder }) => textResult('list_files', () => listFiles(folder)));

  server.registerTool('read_file', {
    description: `Read a text file saved in ${FILES_DIR}.`,
    inputSchema: { path: z.string().describe('Path inside the saved-files folder, as list_files shows it') },
    annotations: { readOnlyHint: true },
  }, ({ path }) => textResult('read_file', () => readText(path)));

  server.registerTool('save_file', {
    description: `Save text, such as notes or a summary, to a file in ${FILES_DIR} on the user's computer. Folders are created as needed.`,
    inputSchema: {
      path: z.string().describe('Path inside the saved-files folder, for example Hegel/notes.md'),
      content: z.string().describe('The text to save'),
      overwrite,
    },
  }, ({ path, content, overwrite }) => textResult('save_file', () => writeText(path, content, overwrite)));

  return server;
}

export function createApp() {
  const app = createMcpExpressApp({ host: HOST, allowedHosts: ['127.0.0.1', 'localhost', PUBLIC_URL.hostname] });
  // Tailscale Funnel forwards from this machine; rate limits should count the
  // address it forwards for, not the tunnel's own.
  app.set('trust proxy', 'loopback');

  app.get('/health', (req, res) => res.type('text/plain').send('awake\n'));

  const provider = new PassphraseProvider();
  app.use(mcpAuthRouter({ provider, issuerUrl: PUBLIC_URL, resourceServerUrl: MCP_URL, resourceName: 'YouTube on my computer' }));
  app.use(provider.signInRouter());
  const signedIn = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL) });

  app.post('/mcp', signedIn, async (req, res) => {
    // One short line per request, so the service log shows what Claude asked
    // for, without keeping whole notes or transcripts; textResult logs the end.
    const { method, params } = req.body ?? {};
    // Long values (prompts, note text) are cut one by one, so a long prompt
    // cannot push the other arguments out of the line.
    const cut = (key, value) => (typeof value === 'string' && value.length > 80 ? `${value.slice(0, 80)}...` : value);
    console.log(short(method === 'tools/call' ? `tools/call ${params?.name} ${JSON.stringify(params?.arguments, cut)}` : String(method)));
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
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
  await checkGeminiScript();
  createApp().listen(PORT, HOST, () => console.log(`YouTube connector on http://${HOST}:${PORT}/mcp for ${MCP_URL}`));
}
