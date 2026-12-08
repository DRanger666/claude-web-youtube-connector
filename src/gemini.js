// Requests to Gemini and to the speech-to-text model run as jobs, at most
// MAX_RUNNING at once. The skill's script
// saves every answer in the store and names its file first ("answer: PATH"),
// and marks it NAME.running while it works, so a request that outlasts the
// client's wait still ends up there, and the store's listing shows its state.
// What the store cannot show, a job still waiting for a slot here or one that
// failed before reaching the service (a download refused, say), this server keeps
// in memory, newest last, for jobsFor().
import { askGemini, videoId } from './youtube.js';

export const MAX_RUNNING = 3;
const KEPT_JOBS = 100;
let running = 0;
const queue = [];
const jobs = [];

const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

// A job's state is set before takeSlot first waits, so the caller can tell at
// once whether it was queued.
async function takeSlot(job) {
  if (running < MAX_RUNNING) {
    running += 1;
    return;
  }
  job.state = 'queued';
  await new Promise((resolve) => queue.push(resolve));
}

// A finished job hands its slot straight to the next queued one.
function releaseSlot() {
  const next = queue.shift();
  if (next) next();
  else running -= 1;
}

// Starts a job and returns it at once, with `answer`, which settles with the
// stored answer's path as soon as the script names it (null if it ends first),
// and `done`, which settles when the job ends: with the script's summary of the
// request (settings, finish reason, tokens, cost), or with an error that
// includes it. The service log gets one line when the job ends, since the
// caller may be gone.
export function startJob(request, label) {
  // What a first request on the video downloads before the answer is named:
  // a transcript only the audio track, a question or stills the whole video.
  const media = request.speech || request.transcriptMode ? 'audio' : 'video';
  const job = { video: videoId(request.video), label, state: 'running', since: now(), path: null, media };
  jobs.push(job);
  if (jobs.length > KEPT_JOBS) jobs.shift();
  let named;
  const answer = new Promise((resolve) => { named = resolve; });
  const done = (async () => {
    await takeSlot(job);
    Object.assign(job, { state: 'running', since: now() });
    const started = Date.now();
    const took = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
    let summary = '';
    const onLog = (line) => {
      if (line.startsWith('answer: ')) named(job.path = line.slice('answer: '.length));
      if (line.startsWith('request ')) summary = line;
      console.log(`job ${label}: ${line.slice(0, 400)}`);
    };
    try {
      await askGemini(request, onLog);
      console.log(`job ${label} ok in ${took()}`);
      Object.assign(job, { state: 'ok', since: now() });
      return summary;
    } catch (error) {
      console.log(`job ${label} failed in ${took()}: ${error.message.slice(0, 300)}`);
      Object.assign(job, { state: 'failed', since: now(), error: error.message });
      throw new Error(summary ? `${error.message}\n${summary}` : error.message);
    } finally {
      named(null);
      releaseSlot();
    }
  })();
  done.catch(() => {}); // the caller may never wait for it; jobsFor() and the store keep the outcome
  return { job, answer, done };
}

const fileName = (path) => path.split('/').at(-1);

// This server's jobs for one video since it started, one line each.
export function jobsFor(video) {
  return jobs.filter((job) => job.video === video).map((job) => {
    const answer = job.path ? `; answer ${fileName(job.path)}`
      : job.state === 'running' ? `; getting the ${job.media} first, no answer name yet` : '';
    // The whole error: a refused download lists the kept videos to choose from.
    const error = job.error ? `: ${job.error.slice(0, 2000).replaceAll('\n', '\n    ')}` : '';
    return `  ${job.label}  ${job.state} since ${job.since}${answer}${error}`;
  });
}

export { fileName };
