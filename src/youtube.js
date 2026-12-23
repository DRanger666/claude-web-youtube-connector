// YouTube and Gemini access, reusing the work-with-youtube skill's scripts so
// that Claude Code and this connector share one implementation.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';

// Absolute, since import() would read a relative path from src/ while the
// Python scripts are found from the working folder.
export const SKILL_DIR = resolve(process.env.SKILL_DIR ?? join(homedir(), '.claude/skills/work-with-youtube'));
// The oldest skill commit this connector works with.
const SKILL_COMMIT = '985d042';
const update = `update it (commit ${SKILL_COMMIT} or later) and reinstall it`;
const VIDEO_SCRIPT = join(SKILL_DIR, 'scripts/youtube_video.mjs');
// Everything about YouTube comes from the skill's youtube_video.mjs: reading
// a video ID from a link, the video's details, and its captions. The
// connector adds only what its tools need on top. The script records each
// request to YouTube in the store, with this connector as the caller;
// requestsFile shows that the installed script does.
const youtube = await import(VIDEO_SCRIPT).catch((error) => {
  throw new Error(`The installed work-with-youtube skill has no usable ${VIDEO_SCRIPT}; ${update}. ${error.message}`);
});
const missing = ['requireVideoId', 'videoDetails', 'captions', 'requestsFile'].filter((name) => typeof youtube[name] !== 'function');
if (missing.length > 0) {
  throw new Error(`The installed work-with-youtube skill's ${VIDEO_SCRIPT} lacks ${missing.join(', ')}; ${update}`);
}
const GEMINI_SCRIPT = join(SKILL_DIR, 'scripts/gemini_video.py');
const STORE_SCRIPT = join(SKILL_DIR, 'scripts/store.py');
const TRANSCRIBE_SCRIPT = join(SKILL_DIR, 'scripts/transcribe.py');
const STILLS_SCRIPT = join(SKILL_DIR, 'scripts/stills.py');
const SEARCH_SCRIPT = join(SKILL_DIR, 'scripts/search.py');
// A backstop against a hung process, not a limit on work: the skill stops a
// download only when it stalls (no bytes for 2 minutes), so a long video's
// download may take as long as it needs. A store command can wait this long
// for a download to release the media lock. (15 minutes until 2026-12-05, which
// would have stopped long downloads; experiments 2026-12-05-download-progress.)
const JOB_TIMEOUT_MS = 3 * 60 * 60 * 1000;

// A search is at most three short requests to Google, each given up after 30
// seconds by the script.
const SEARCH_TIMEOUT_MS = 2 * 60 * 1000;

const CALLER = { caller: 'connector' };

export const videoId = (video) => youtube.requireVideoId(video);

// What the store has saved for a video, in one line (store.py brief).
export const savedFor = (id) => runStore(['brief', '--', id])
  .catch((error) => `The store could not be read: ${error.message}`);

// The video's details from YouTube, and in the last line what the store has
// saved for it, so that the call that opens work on a video also shows
// whether a saved answer could spare a paid request.
export async function describeVideo(video) {
  const id = videoId(video);
  const saved = savedFor(id);
  let details;
  try {
    details = await youtube.videoDetails(id, CALLER);
  } catch (error) {
    // What is saved is still worth knowing when YouTube does not answer.
    throw new Error(`${error.message}\n${await saved}`);
  }
  return `${details}\n${await saved}`;
}

export const transcript = (video, start, end) => youtube.captions(video, start, end, CALLER);

// Settings the caller may choose; the script holds their defaults and records
// what was sent.
export const GEMINI_SETTINGS = ['model', 'thinking_level', 'max_output_tokens', 'note'];

const python = () => process.env.PYTHON ?? 'python3';

// An option and its value in one argument, since a value that starts with -,
// as some video IDs do, would read as another option.
const option = (name, value) => `--${name}=${value}`;

// A question about a clip. The script saves the answer in the store, the one
// place it is kept; copyAnswer gives the user a copy of it.
function geminiArgs({ video, start, end, prompt, allowOverMediaLimit, repeat, ...settings }) {
  const args = [GEMINI_SCRIPT, option('video-url', videoId(video)), '--caller', 'connector',
    '--start', String(start), '--end', String(end), option('prompt', prompt)];
  if (allowOverMediaLimit) args.push('--allow-over-media-limit');
  if (repeat) args.push('--repeat');
  for (const name of GEMINI_SETTINGS) {
    if (settings[name] !== undefined) args.push(option(name.replaceAll('_', '-'), settings[name]));
  }
  return args;
}

// A speech-to-text transcript: the whole video unless start or end is given.
function transcribeArgs({ video, start, end, allowOverMediaLimit, repeat, note }) {
  const args = [TRANSCRIBE_SCRIPT, option('video-url', videoId(video)), '--caller', 'connector'];
  if (start !== undefined) args.push('--start', String(start));
  if (end !== undefined) args.push('--end', String(end));
  if (allowOverMediaLimit) args.push('--allow-over-media-limit');
  if (repeat) args.push('--repeat');
  if (note !== undefined) args.push(option('note', note));
  return args;
}

// The error a request ended with. The script's summary line
// ("request ...") comes just before it, and the error can take several lines,
// such as the kept videos to choose from when a download would pass the media
// limit; without a summary (arguments refused), it is the last line.
export function scriptError(stderr, fallback) {
  const lines = String(stderr).trim().split('\n');
  const summary = lines.findLastIndex((line) => line.startsWith('request '));
  return (summary >= 0 ? lines.slice(summary + 1) : lines.slice(-1)).join('\n').trim() || fallback;
}

// The script names the answer's file in the store first ("answer: PATH"),
// reports each attempt on its own stderr line as it happens, then a summary
// of the request, and ends with the reason when it fails; onLog gets every
// line. transcribe.py, for a request marked speech, does the same.
export function runScript(request, onLog = () => {}) {
  const { speech, ...rest } = request;
  return new Promise((resolve, reject) => {
    const child = execFile(python(), speech ? transcribeArgs(rest) : geminiArgs(rest), { timeout: JOB_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => (error ? reject(new Error(scriptError(stderr, error.message))) : resolve(stdout.trim())));
    createInterface({ input: child.stderr }).on('line', onLog);
  });
}

// Still frames of a video as JPEG pictures, in time order: [{ time, jpeg }],
// jpeg in base64. The skill's script downloads the video first if it is not
// kept, cuts the frames into a folder made for this call, and prints
// "[MM:SS] PATH" for each; the folder is deleted once they are read. onLog
// gets the script's stderr lines, such as that it waits for another download.
const stillsArgs = (id, times, folder, allowOverMediaLimit) => [STILLS_SCRIPT, option('video-url', id), '--times', times.join(','),
  '--folder', folder, ...(allowOverMediaLimit ? ['--allow-over-media-limit'] : [])];

export async function cutStills(video, times, allowOverMediaLimit, onLog = () => {}) {
  const id = videoId(video);
  const folder = await mkdtemp(join(tmpdir(), 'youtube-stills-'));
  try {
    const listed = await new Promise((resolve, reject) => {
      const child = execFile(python(), stillsArgs(id, times, folder, allowOverMediaLimit), { timeout: JOB_TIMEOUT_MS },
        (error, stdout, stderr) => (error ? reject(new Error(String(stderr).trim() || error.message)) : resolve(stdout.trim())));
      createInterface({ input: child.stderr }).on('line', onLog);
    });
    return await Promise.all(listed.split('\n').map(async (line) => {
      const [, time, path] = line.match(/^\[([\d:.]+)\] (.+)$/);
      return { time, jpeg: (await readFile(path)).toString('base64') };
    }));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

// A search of YouTube, as the text the skill's script prints. The words go
// last, after --, since they can start with - (a word to leave out).
function searchArgs({ words, ...options }) {
  const args = [SEARCH_SCRIPT];
  for (const [name, value] of Object.entries(options)) {
    if (value === undefined || value === false) continue;
    const flag = name.replaceAll('_', '-');
    if (value === true) args.push(`--${flag}`);
    else for (const one of [value].flat()) args.push(option(flag, one));
  }
  return words === undefined ? args : [...args, '--', words];
}

const runSearch = (args) => new Promise((resolve, reject) => {
  execFile(python(), args, { timeout: SEARCH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (!error) return resolve(String(stdout).trimEnd());
    // For options that do not go together, the reason follows the usage.
    const said = String(stderr).trim();
    return reject(new Error(said.split('search.py: error: ').at(-1) || error.message));
  });
});

export const searchYouTube = (request) => runSearch(searchArgs(request));

export const videoStats = (videos) => runSearch(searchArgs({ videos }));

// The store: the skill's store script lists the videos, shows and reads a
// video's saved answers, and deletes media or an answer. IDs go after --,
// since one can start with -.
const MAX_READ_CHARS = 500_000;

function runStore(args) {
  return new Promise((resolve, reject) => {
    execFile(python(), [STORE_SCRIPT, ...args], { timeout: JOB_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => (error
        ? reject(new Error(String(stderr).trim() || error.message))
        : resolve(String(stdout).trimEnd())));
  });
}

export const storedVideos = () => runStore(['list']);
export const videoMaterial = (video) => runStore(['show', '--', videoId(video)]);
// With start and/or end (seconds in the video), only the part of a timed
// answer or reply in that span, which the store script cuts.
export async function readMaterial(video, name, start, end) {
  const span = [...(start === undefined ? [] : ['--start', String(start)]), ...(end === undefined ? [] : ['--end', String(end)])];
  const text = await runStore(['read', ...span, '--', videoId(video), name]);
  if (text.length > MAX_READ_CHARS) {
    throw new Error(`${name} has ${text.length} characters${span.length ? ' in that span' : ''}, more than `
      + `${MAX_READ_CHARS} can be read at once; read a ${span.length ? 'shorter ' : ''}span of it with start and end`);
  }
  return text;
}
export const deleteVideoMedia = (video, videoOnly) => runStore(['delete', ...(videoOnly ? ['--video-only'] : []), '--', videoId(video)]);
export const deleteAnswer = (video, name) => runStore(['delete-answer', '--', videoId(video), name]);
// A copy of a saved answer in a file outside the store, for the user; the
// store keeps its own. The file is copied on this computer, not passed
// through the chat.
export const copyAnswer = (video, name, destination, overwrite) => runStore(
  ['copy', ...(overwrite ? ['--overwrite'] : []), '--', videoId(video), name, destination]);

const outdated = (script, said) => new Error(`The installed work-with-youtube skill does not accept the arguments `
  + `this connector sends; ${update}. ${script} said: `
  + `${said.trim().split('\n').at(-1) || 'nothing'}`);

// The connector runs whatever version of the skill is installed, so check that
// its scripts still accept every argument this connector can send. Each kind
// of request (a Gemini question, a speech-to-text transcript, stills) is tried
// with every setting and one deliberate fault: the script parses all the
// arguments, then stops at a check of their values (a clip whose start is
// after its end; stills of something that is not a video), before reading the
// key, downloading, calling a service or writing a record. The
// store script must name its commands and read's span. Any other answer means
// the installed skill and this connector disagree.
export async function checkSkillScripts() {
  const setting = { video: 'DStYkSO4Cc0', model: 'gemini-check', thinking_level: 'medium',
    max_output_tokens: 1, note: 'startup check', allowOverMediaLimit: true, repeat: true };
  const speech = { video: 'DStYkSO4Cc0', start: 1, end: 0, allowOverMediaLimit: true, repeat: true,
    note: 'startup check' };
  const checks = [
    [geminiArgs({ ...setting, start: 1, end: 0, prompt: 'startup check' }), 'Require 0 <= start < end'],
    [transcribeArgs(speech), 'Require start < end'],
    [stillsArgs('startup check', [1, 2.5], tmpdir(), true), 'Not a YouTube video link or ID: startup check'],
    [searchArgs({ words: 'startup check', channel: '@startup', playlist: 'startup-check', videos: ['startup-chk'], type: 'video', length: 'long', after: '2026-01-02',
      before: '2026-01-01', most_viewed: true, hd: true, live: 'finished', country: 'BD', language: 'bn', count: 1, page: 'X' }),
    'Require after < before'],
  ];
  for (const [args, refusal] of checks) {
    const said = await new Promise((resolve) => {
      execFile(python(), args, { timeout: 30_000 }, (error, stdout, stderr) => resolve(String(stderr)));
    });
    if (!said.includes(refusal)) throw outdated(args[0], said);
  }
  // The store script's help names its commands; asking for it changes nothing.
  const help = await new Promise((resolve) => {
    execFile(python(), [STORE_SCRIPT, '--help'], { timeout: 30_000 }, (error, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
  if (!help.includes('{list,brief,show,read,copy,delete,delete-answer}')) throw outdated(STORE_SCRIPT, help);
  // read takes a span (--start, --end), which read_saved_transcript_or_answer passes.
  const readHelp = await new Promise((resolve) => {
    execFile(python(), [STORE_SCRIPT, 'read', '--help'], { timeout: 30_000 }, (error, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
  if (!readHelp.includes('--start') || !readHelp.includes('--end')) throw outdated(STORE_SCRIPT, readHelp);
}
