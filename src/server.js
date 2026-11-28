// MCP server that gives Claude on the web this machine's YouTube tools.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { z } from 'zod';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { PassphraseProvider } from './auth.js';
import { FILES_DIR, insidePath, listFiles, readText, writeText } from './files.js';
import { MAX_RUNNING, markInterrupted, startJob } from './gemini.js';
import { checkGeminiScript, deleteKeptVideo, describeVideo, keptVideos, transcript, videoId } from './youtube.js';

const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT ?? 8790);
// The address Claude uses, such as https://machine.example.ts.net; the server
// itself listens only on this machine.
const PUBLIC_URL = new URL(process.env.PUBLIC_URL ?? `http://127.0.0.1:${PORT}`);
const MCP_URL = new URL('/mcp', PUBLIC_URL);
// claude.ai stops waiting for a tool after 230 seconds; answer before that.
const WAIT_SECONDS = Number(process.env.GEMINI_WAIT_SECONDS ?? 200);

const INSTRUCTIONS = `YouTube tools running on the user's own computer.

For each video, use captions first and Gemini only for what captions cannot give:
anything visual (slides, a board, on-screen text, what happens on screen) or a
video with no usable captions.

- Captions are in the language spoken in the video. If the user wants another
  language, translate them yourself rather than asking for a translation.
- Every Gemini request is paid from the user's OpenRouter balance, failed ones
  too. Ask for the clip or the stills you need, not a whole video: start with
  one short clip, and size the next from what its result reports. If a request
  fails, change it rather than repeating it. "OpenRouter balance too low" means
  the user must top up their balance.
- gemini sends Gemini a clip as 360p video with its sound (about 100 tokens a
  second; clips up to 5 minutes were tested). Times in its answers are in video
  time. With transcript set it sends only the sound and returns a structured
  transcript; only 60 and 120 second clips have been tested this way, so start
  there. A transcript marks doubt inside the text: {word?} a word whose sound
  was poor, [unclear] sound that suggests no word, [crosstalk] voices that
  cannot be followed. Keep the markers when you quote it. Unmarked words can
  still be wrong on hard audio: Gemini writes some guesses that fit the context
  without a marker.
- Thinking for a transcript: leave thinking_level unset for a clip's first
  transcript (medium), and never use low, which sometimes did not think at all
  and then marked no doubt. You asked Gemini because captions are missing or
  poor, so nothing is there to check the answer against, and the user may not
  be checking either: judge it yourself, from thinking tokens near 0 in the
  summary line; a language or script that does not fit the title, description
  or channel; many {word?} or [unclear] marks, or a thought summary unsure who
  is speaking, which language it is, or what is said; sentences that do not
  follow, repeated segments, or times out of order; or words that cannot be
  what was said at that point, judged from your understanding of the language
  and the subject: a word that does not exist, one that breaks the sentence, a
  term from the wrong field, a near miss of a name the discussion is about.
  This is about what the words can be, not whether what is said is true:
  speakers are often wrong, mislead on purpose, or argue from claims they know
  to be false, and the transcript must keep what they said. Names, places,
  organisations and specialist terms are often outside standard vocabulary, so
  look up the ones the topic involves with a web search; that shows a misheard
  name, and also an odd word that is right. Report a suspected mishearing, with
  the likely word as your inference; never change the transcript for it. This
  cannot catch Gemini's fluent guesses, which fit by nature.
  When you see such signs, tell the user which, and ask whether to send that
  clip again at high, with a rough cost (at least the first request's). Say
  that high has not been tested on transcripts: it may hear better, or guess
  more from the context and mark less doubt. Do not resend until the user
  agrees; then put the reason in note and compare the answers: where they
  differ, give both readings as doubtful; where they agree, that is not proof.
  The title, description or what the user said may be a reason to ask about
  high before the first request, only as a hint, since you cannot hear the
  audio. At any level, tell the user what remains uncertain (marked words,
  differences between answers, and that a Gemini transcript is unverified); if
  one spot matters, you can offer it for the user to check and carry on either
  way.
- gemini_stills is for anything that needs careful looking, such as text: a
  clip shows only text about 18 pixels high or more in a 720p frame, a still
  reads 6. Gemini's times for things seen run up to 1 second early, so to look
  at a moment it timed at T, ask for stills at T and T+1. It writes ? for a
  character it cannot read, but at small sizes it swaps look-alikes (5/S, 9/5,
  8/B) without one: for a code or number that matters, ask two or three times
  and compare, and say that agreement is not proof.
- The first Gemini request on a video downloads the whole video to the user's
  computer once, which takes minutes on a long one (about 2.5 for 78 minutes);
  later requests on it start at once. When video_info shows a long video, start
  its first request with wait set to false. kept_videos lists the downloaded
  videos and the disk they use; when the user is done with a video, offer to
  delete it with delete_kept_video.
- Each gemini result ends with a line giving the settings used, the finish
  reason, the tokens spent on input, on thinking and on the answer, and the
  cost. Use it, with the user, to choose settings for the next request: if an
  answer stopped at MAX_TOKENS with much of its output spent thinking, a lower
  thinking_level may fit; if the answer itself was long, use a smaller clip or
  fewer stills; if Gemini misread the video, a higher level may help (for
  stills, higher levels cost 3-4 times as much and read no better; for
  transcripts, see Thinking for a transcript above). Leave the
  settings unset for a first request: thinking is medium for clips and
  transcripts, low for stills. Change one for a reason, tell the user what you
  changed and why, and put the reason in note, which is kept with the request's
  record. Leave max_output_tokens unset unless the user wants to cap cost, and
  change model only with the user.
- Every Gemini result is saved to a file, save_as or one the server names. A
  call waits up to ${WAIT_SECONDS} seconds; if Gemini is slower, it returns the file's path
  and the request keeps running. Tool calls from claude.ai run one at a time, so
  to run several requests at once, call them with wait set to false, then
  collect the results. The server runs ${MAX_RUNNING} Gemini requests at once
  and queues the rest.
- list_files shows each request's state: FILE.running (queued or started, with
  the time), FILE.failed (the error; read_file shows the summary line too),
  FILE.partial (an answer cut off). Check back later, scheduling a check-in if
  you can, and read the finished files.
  Do not start a request again while it is still running. A request can take
  several minutes, longer when Gemini is overloaded and the server retries, so
  a .running file a few minutes old is not stuck.
- A .failed file that says "Gemini overloaded" is worth retrying a few
  minutes later. Other errors repeat, so change the request instead.
- Cite captions with their timestamped links. Say which observations came from
  Gemini, and say when only part of a video was processed.

Files: the user's computer has one folder for this, ${FILES_DIR}. Save there,
with save_as or save_file, what the user wants to keep on their computer; keep
scratch work in this chat. Before a Gemini request, check list_files for an
answer saved earlier, because a saved answer costs nothing.`;

const video = z.string().describe('YouTube URL or 11-character video ID');
const saveAs = z.string().optional().describe(`Save the result to this path inside ${FILES_DIR}, for example Hegel/sec_75-76.md; folders are created as needed`);
const overwrite = z.boolean().optional().describe('Replace the file if it already exists');
const seconds = (what) => z.number().int().min(0).describe(`${what}, in seconds from the start of the video`);

const short = (text) => (text.length > 300 ? `${text.slice(0, 300)}...` : text);

// Settings every Gemini tool takes, and how a request runs: as a job that
// always writes its result to a file, waited for up to WAIT_SECONDS.
const geminiSettings = {
  save_as: saveAs,
  overwrite,
  wait: z.boolean().optional().describe(`Wait up to ${WAIT_SECONDS} seconds for the answer (the default). Set to false to start the request and return at once`),
  thinking_level: z.enum(['low', 'medium', 'high', 'xhigh']).optional()
    .describe('How much Gemini reasons before answering; thinking counts against the output limit and is billed as output. Unset uses the default; not every model accepts every level'),
  max_output_tokens: z.number().int().positive().optional()
    .describe('Cap on thinking plus answer tokens. Unset means the model maximum; set it only to cap what one request can cost'),
  model: z.string().optional().describe('OpenRouter model ID. Unset uses the default; change it only with the user'),
  note: z.string().optional().describe('Why you chose these settings, kept with the request\'s record'),
};

const stamp = () => new Date().toISOString().replace(/[-:]|\.\d+Z/g, '');

async function runGemini(request, path, overwrite, wait) {
  const output = insidePath(path);
  if (existsSync(output) && !overwrite) throw new Error(`${path} already exists; set overwrite to true to replace it`);
  const { done } = await startJob(request, output, path);
  const later = `the result will be saved as ${path}; list_files shows its state`;
  if (wait === false) return `Started; ${later}`;
  const summary = await Promise.race([done, sleep(WAIT_SECONDS * 1000, null)]);
  if (summary === null) return `Still running after ${WAIT_SECONDS} seconds; ${later}`;
  return `${(await readText(path)).trimEnd()}\nSaved ${path} in ${FILES_DIR}\n${summary}`;
}

const downloadNote = 'The first request on a video downloads it to this computer first, which takes minutes on a long video.';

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
    description: 'Title, channel, length, and the language of the spoken-language captions of a YouTube video.',
    inputSchema: { video },
    annotations: { readOnlyHint: true },
  }, ({ video }) => textResult('video_info', () => describeVideo(video)));

  server.registerTool('captions', {
    description: 'Captions in the language spoken in the video, as timestamped paragraphs with links. '
      + 'Never machine-translated. Give start and end to read part of a long video. '
      + 'With save_as the captions go only to the file, and read_file shows them.',
    inputSchema: { video, start: seconds('Start').optional(), end: seconds('End').optional(), save_as: saveAs, overwrite },
  }, ({ video, start, end, save_as, overwrite }) => textResult('captions', async () => {
    const text = await transcript(video, start, end);
    return save_as ? writeText(save_as, text, overwrite) : text;
  }));

  server.registerTool('gemini', {
    description: 'Ask Gemini about a clip of a YouTube video, for what captions cannot give; it sees the clip at 360p and hears it. '
      + 'Either give a prompt, or set transcript to true for a structured transcript of the clip in its original language. '
      + 'For text or other detail, use gemini_stills instead. Paid per request. ' + downloadNote + ' '
      + 'The answer is always saved to a file, save_as or a name the server picks, and returned if it arrives in time.',
    inputSchema: {
      video,
      start: seconds('Clip start'),
      end: seconds('Clip end'),
      prompt: z.string().optional().describe('What to ask about the clip, for example what happens when the speaker points at the board'),
      transcript: z.boolean().optional().describe('Return a transcript of the clip instead of answering a prompt'),
      ...geminiSettings,
    },
    annotations: { openWorldHint: true },
  }, ({ video, start, end, prompt, transcript: transcriptMode, save_as, overwrite, wait, ...settings }) => textResult('gemini', async () => {
    if (end <= start) throw new Error('end must be after start');
    if (!transcriptMode && !prompt) throw new Error('Give a prompt, or set transcript to true');
    const path = save_as ?? `gemini/${videoId(video)}_${start}-${end}s_${stamp()}.md`;
    return runGemini({ video, start, end, prompt, transcriptMode, ...settings }, path, overwrite, wait);
  }));

  server.registerTool('gemini_stills', {
    description: 'Ask Gemini about still frames of a YouTube video at the times you give, at the video\'s full resolution '
      + '(720p for most), each labelled with its time: for text, code, numbers or anything that needs careful looking. '
      + 'About 1,300 input tokens a still; paid per request. ' + downloadNote + ' '
      + 'The answer is always saved to a file, save_as or a name the server picks, and returned if it arrives in time.',
    inputSchema: {
      video,
      times: z.array(z.number().min(0)).min(1)
        .describe('When to take each still, in seconds from the start of the video; decimals allowed, for example [2531, 2532]'),
      prompt: z.string().min(1).describe('What to ask about the stills, for example to copy the text on the slide exactly'),
      detail: z.enum(['high', 'low']).optional()
        .describe('How closely Gemini looks. Unset is high; low saves only a few percent, for many stills of large text'),
      ...geminiSettings,
    },
    annotations: { openWorldHint: true },
  }, ({ video, times, prompt, save_as, overwrite, wait, ...settings }) => textResult('gemini_stills', async () => {
    const span = times.length === 1 ? `${times[0]}s` : `${Math.min(...times)}-${Math.max(...times)}s`;
    const path = save_as ?? `gemini/${videoId(video)}_stills_${span}_${stamp()}.md`;
    return runGemini({ video, stills: times, prompt, ...settings }, path, overwrite, wait);
  }));

  server.registerTool('kept_videos', {
    description: 'List the videos downloaded to this computer for Gemini requests, with the disk each uses.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, () => textResult('kept_videos', () => keptVideos()));

  server.registerTool('delete_kept_video', {
    description: 'Delete the downloaded files of one video, when the user is done with it. '
      + 'Saved answers and transcripts are kept; a later Gemini request on the video downloads it again.',
    inputSchema: { video },
    annotations: { destructiveHint: true },
  }, ({ video }) => textResult('delete_kept_video', () => deleteKeptVideo(video)));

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
  await markInterrupted(FILES_DIR);
  createApp().listen(PORT, HOST, () => console.log(`YouTube connector on http://${HOST}:${PORT}/mcp for ${MCP_URL}`));
}
