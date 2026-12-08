// YouTube and Gemini access, reusing the work-with-youtube skill's scripts so
// that Claude Code and this connector share one implementation.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';

// Absolute, since import() would read a relative path from src/ while the
// Python scripts are found from the working folder.
export const SKILL_DIR = resolve(process.env.SKILL_DIR ?? join(homedir(), '.claude/skills/work-with-youtube'));
// The oldest skill commit this connector works with.
const SKILL_COMMIT = '6328793';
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
// A backstop against a hung process, not a limit on work: the skill stops a
// download only when it stalls (no bytes for 2 minutes), so a long video's
// download may take as long as it needs. A store command can wait this long
// for a download to release the media lock. (15 minutes until 2026-12-05, which
// would have stopped long downloads; experiments 2026-12-05-download-progress.)
const JOB_TIMEOUT_MS = 3 * 60 * 60 * 1000;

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
// what was sent. detail is for stills only.
export const GEMINI_SETTINGS = ['model', 'thinking_level', 'max_output_tokens', 'note', 'detail'];

const python = () => process.env.PYTHON ?? 'python3';

// A clip is start and end; stills are a list of times instead. The script
// saves the answer in the store, the one place it is kept; copyAnswer gives
// the user a copy of it.
function geminiArgs({ video, start, end, stills, prompt, transcriptMode, allowOverMediaLimit, repeat, ...settings }) {
  const args = [GEMINI_SCRIPT, '--video-url', videoId(video), '--caller', 'connector'];
  args.push(...(stills ? ['--stills', stills.join(',')] : ['--start', String(start), '--end', String(end)]));
  args.push(...(transcriptMode ? ['--transcript'] : ['--prompt', prompt]));
  if (allowOverMediaLimit) args.push('--allow-over-media-limit');
  if (repeat) args.push('--repeat');
  for (const name of GEMINI_SETTINGS) {
    if (settings[name] !== undefined) args.push(`--${name.replaceAll('_', '-')}`, String(settings[name]));
  }
  return args;
}

// A speech-to-text transcript: the whole video unless start or end is given.
function transcribeArgs({ video, start, end, allowOverMediaLimit, repeat, note }) {
  const args = [TRANSCRIBE_SCRIPT, '--video-url', videoId(video), '--caller', 'connector'];
  if (start !== undefined) args.push('--start', String(start));
  if (end !== undefined) args.push('--end', String(end));
  if (allowOverMediaLimit) args.push('--allow-over-media-limit');
  if (repeat) args.push('--repeat');
  if (note !== undefined) args.push('--note', note);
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
// of request (a Gemini question, transcript or stills, and a speech-to-text
// transcript) is tried with every setting and one deliberate fault: the script
// parses all the arguments, then stops at a check of their values (a clip
// whose start is after its end; stills with an output limit of 0), before
// reading the key, downloading, calling a service or writing a record. The
// store script must name its commands and read's span. Any other answer means
// the installed skill and this connector disagree.
export async function checkSkillScripts() {
  const setting = { video: 'DStYkSO4Cc0', model: 'gemini-check', thinking_level: 'medium',
    max_output_tokens: 1, note: 'startup check', allowOverMediaLimit: true, repeat: true };
  const clip = { start: 1, end: 0 };
  const checks = [
    [{ ...setting, ...clip, prompt: 'startup check' }, 'Require 0 <= start < end'],
    [{ ...setting, ...clip, transcriptMode: true }, 'Require 0 <= start < end'],
    [{ ...setting, stills: [1, 2.5], prompt: 'startup check', detail: 'low', max_output_tokens: 0 },
      '--max-output-tokens must be positive'],
  ];
  for (const [request, refusal] of checks) {
    const stderr = await new Promise((resolve) => {
      execFile(python(), geminiArgs(request), { timeout: 30_000 }, (error, stdout, stderr) => resolve(String(stderr)));
    });
    if (!stderr.includes(refusal)) throw outdated(GEMINI_SCRIPT, stderr);
  }
  const speech = { video: 'DStYkSO4Cc0', start: 1, end: 0, allowOverMediaLimit: true, repeat: true,
    note: 'startup check' };
  const said = await new Promise((resolve) => {
    execFile(python(), transcribeArgs(speech), { timeout: 30_000 }, (error, stdout, stderr) => resolve(String(stderr)));
  });
  if (!said.includes('Require start < end')) throw outdated(TRANSCRIBE_SCRIPT, said);
  // The store script's help names its commands; asking for it changes nothing.
  const help = await new Promise((resolve) => {
    execFile(python(), [STORE_SCRIPT, '--help'], { timeout: 30_000 }, (error, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
  if (!help.includes('{list,brief,show,read,copy,delete,delete-answer}')) throw outdated(STORE_SCRIPT, help);
  // read takes a span (--start, --end), which read_material passes.
  const readHelp = await new Promise((resolve) => {
    execFile(python(), [STORE_SCRIPT, 'read', '--help'], { timeout: 30_000 }, (error, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
  if (!readHelp.includes('--start') || !readHelp.includes('--end')) throw outdated(STORE_SCRIPT, readHelp);
}
