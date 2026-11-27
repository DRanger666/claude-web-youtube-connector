// YouTube and Gemini access, reusing the work-with-youtube skill's scripts so
// that Claude Code and this connector share one implementation.
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

export const SKILL_DIR = process.env.SKILL_DIR ?? join(homedir(), '.claude/skills/work-with-youtube');
const captions = await import(join(SKILL_DIR, 'scripts/save_captions.mjs'));
const GEMINI_SCRIPT = join(SKILL_DIR, 'scripts/gemini_video.py');
const MEDIA_SCRIPT = join(SKILL_DIR, 'scripts/media.py');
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

export async function describeVideo(video) {
  const id = videoId(video);
  const info = await captions.videoInfo(id);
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

// A clip is start and end; stills are a list of times instead.
function geminiArgs({ video, start, end, stills, prompt, transcriptMode, output, ...settings }) {
  const args = [GEMINI_SCRIPT, '--video-url', watchUrl(videoId(video)), '--caller', 'connector'];
  args.push(...(stills ? ['--stills', stills.join(',')] : ['--start', String(start), '--end', String(end)]));
  args.push(...(transcriptMode ? ['--transcript'] : ['--prompt', prompt]));
  if (output) args.push('--output', output);
  for (const name of GEMINI_SETTINGS) {
    if (settings[name] !== undefined) args.push(`--${name.replaceAll('_', '-')}`, String(settings[name]));
  }
  return args;
}

// The script reports each attempt on its own stderr line, as it happens, then
// a summary of the request, and ends with the reason when it fails; onLog gets
// every line, the error only the last.
export function askGemini(request, onLog = () => {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(python(), geminiArgs(request), { timeout: GEMINI_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => (error ? reject(new Error(stderr.trim().split('\n').at(-1) || error.message)) : resolve(stdout.trim())));
    createInterface({ input: child.stderr }).on('line', onLog);
  });
}

// Kept videos: the skill's media script lists them with their sizes, or
// deletes one's files (waiting for a download of it to finish first).
function runMedia(args) {
  return new Promise((resolve, reject) => {
    execFile(python(), [MEDIA_SCRIPT, ...args], { timeout: GEMINI_TIMEOUT_MS }, (error, stdout, stderr) => (error
      ? reject(new Error(String(stderr).trim().split('\n').at(-1) || error.message))
      : resolve(String(stdout).trim())));
  });
}

export const keptVideos = () => runMedia(['list']);
export const deleteKeptVideo = (video) => runMedia(['delete', videoId(video)]);

const outdated = (script, said) => new Error(`The installed work-with-youtube skill does not accept the arguments `
  + `this connector sends; update it (commit 3863993 or later) and reinstall it. ${script} said: `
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
    max_output_tokens: 1, note: 'startup check' };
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
  // The media script's help names its commands; asking for it changes nothing.
  const help = await new Promise((resolve) => {
    execFile(python(), [MEDIA_SCRIPT, '--help'], { timeout: 30_000 }, (error, stdout, stderr) => resolve(`${stdout}${stderr}`));
  });
  if (!help.includes('{list,delete}')) throw outdated(MEDIA_SCRIPT, help);
}
