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
const SKILL_COMMIT = '4e34345';
const update = `update it (commit ${SKILL_COMMIT} or later) and reinstall it`;
const VIDEO_SCRIPT = join(SKILL_DIR, 'scripts/youtube_video.mjs');
const captions = await import(VIDEO_SCRIPT).catch((error) => {
  throw new Error(`The installed work-with-youtube skill has no usable ${VIDEO_SCRIPT}; ${update}. ${error.message}`);
});
const GEMINI_SCRIPT = join(SKILL_DIR, 'scripts/gemini_video.py');
const STORE_SCRIPT = join(SKILL_DIR, 'scripts/store.py');
const GEMINI_TIMEOUT_MS = 15 * 60 * 1000;

export function videoId(video) {
  const match = video.trim().match(/(?:v=|youtu\.be\/|shorts\/|live\/|embed\/)([A-Za-z0-9_-]{11})/);
  if (match) return match[1];
  if (/^[A-Za-z0-9_-]{11}$/.test(video.trim())) return video.trim();
  throw new Error(`Not a YouTube video URL or ID: ${video}`);
}

export function watchUrl(id) {
  return `https://www.youtube.com/watch?v=${id}`;
}

export function eventsInRange(events, start, end) {
  return events.filter((event) => {
    const seconds = (event.tStartMs ?? 0) / 1000;
    return (start === undefined || seconds >= start) && (end === undefined || seconds < end);
  });
}

// What the store has saved for a video, in one line (store.py brief).
export const savedFor = (id) => runStore(['brief', '--', id])
  .catch((error) => `The store could not be read: ${error.message}`);

// The video's details from YouTube, and in the last line what the store has
// saved for it, so that the call that opens work on a video also shows
// whether a saved answer could spare a Gemini request.
export async function describeVideo(video) {
  const id = videoId(video);
  const saved = savedFor(id);
  let info;
  try {
    info = await captions.videoInfo(id);
  } catch (error) {
    // What is saved is still worth knowing when YouTube does not answer.
    throw new Error(`${error.message}\n${await saved}`);
  }
  let language;
  try {
    const track = captions.trackFor(info);
    language = `${track.language_code} (${track.name?.text ?? 'captions'})`;
  } catch (error) {
    language = `no usable captions: ${error.message}`;
  }
  const basic = info.basic_info;
  return [
    `Title: ${basic.title}`,
    `Channel: ${basic.author}`,
    `Length: ${basic.duration} seconds`,
    `Spoken-language captions: ${language}`,
    `URL: ${watchUrl(id)}`,
    await saved,
  ].join('\n');
}

export async function transcript(video, start, end) {
  const id = videoId(video);
  const info = await captions.videoInfo(id);
  const track = captions.trackFor(info);
  const events = eventsInRange(await captions.captionEvents(track), start, end);
  if (events.length === 0) throw new Error('No captions in that time range');
  const name = track.name?.text ?? track.language_code;
  return captions.formatTranscript(info.basic_info.title, id, name, events);
}

// Settings the caller may choose; the script holds their defaults and records
// what was sent. detail is for stills only.
export const GEMINI_SETTINGS = ['model', 'thinking_level', 'max_output_tokens', 'note', 'detail'];

const python = () => process.env.PYTHON ?? 'python3';

// A clip is start and end; stills are a list of times instead. The script
// saves the answer in the store in any case; output is a copy for the user.
function geminiArgs({ video, start, end, stills, prompt, transcriptMode, output, allowOverMediaLimit, repeat, ...settings }) {
  const args = [GEMINI_SCRIPT, '--video-url', watchUrl(videoId(video)), '--caller', 'connector'];
  args.push(...(stills ? ['--stills', stills.join(',')] : ['--start', String(start), '--end', String(end)]));
  args.push(...(transcriptMode ? ['--transcript'] : ['--prompt', prompt]));
  if (output) args.push('--output', output);
  if (allowOverMediaLimit) args.push('--allow-over-media-limit');
  if (repeat) args.push('--repeat');
  for (const name of GEMINI_SETTINGS) {
    if (settings[name] !== undefined) args.push(`--${name.replaceAll('_', '-')}`, String(settings[name]));
  }
  return args;
}

// The error a Gemini request ended with. The script's summary line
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
// line.
export function askGemini(request, onLog = () => {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(python(), geminiArgs(request), { timeout: GEMINI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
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
    execFile(python(), [STORE_SCRIPT, ...args], { timeout: GEMINI_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => (error
        ? reject(new Error(String(stderr).trim() || error.message))
        : resolve(String(stdout).trimEnd())));
  });
}

export const storedVideos = () => runStore(['list']);
export const videoMaterial = (video) => runStore(['show', '--', videoId(video)]);
export async function readMaterial(video, name) {
  const text = await runStore(['read', '--', videoId(video), name]);
  if (text.length > MAX_READ_CHARS) throw new Error(`${name} has ${text.length} characters, more than ${MAX_READ_CHARS} can be read at once`);
  return text;
}
export const deleteVideoMedia = (video, videoOnly) => runStore(['delete', ...(videoOnly ? ['--video-only'] : []), '--', videoId(video)]);
export const deleteAnswer = (video, name) => runStore(['delete-answer', '--', videoId(video), name]);

const outdated = (script, said) => new Error(`The installed work-with-youtube skill does not accept the arguments `
  + `this connector sends; ${update}. ${script} said: `
  + `${said.trim().split('\n').at(-1) || 'nothing'}`);

// The connector runs whatever version of the skill is installed, so check that
// its scripts still accept every argument this connector can send. Each kind
// of Gemini request is tried with every setting and one deliberate fault: the
// script parses all the arguments, then stops at a check of their values
// (a clip whose start is after its end; stills with an output limit of 0),
// before reading the key, downloading, calling Gemini or writing a record. Any
// other answer means the installed skill and this connector disagree.
export async function checkGeminiScript() {
  const setting = { video: 'DStYkSO4Cc0', output: '/dev/null', model: 'gemini-check', thinking_level: 'medium',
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
  // The store script's help names its commands; asking for it changes nothing.
  const help = await new Promise((resolve) => {
    execFile(python(), [STORE_SCRIPT, '--help'], { timeout: 30_000 }, (error, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
  if (!help.includes('{list,brief,show,read,delete,delete-answer}')) throw outdated(STORE_SCRIPT, help);
}
