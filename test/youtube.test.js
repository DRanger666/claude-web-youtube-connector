import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkGeminiScript, eventsInRange, savedFor, videoId } from '../src/youtube.js';

test('videoId accepts the usual URL forms and a bare ID', () => {
  for (const video of [
    'https://www.youtube.com/watch?v=DStYkSO4Cc0&list=PLBfV7qhH_6R0&index=32',
    'https://youtu.be/DStYkSO4Cc0?t=60',
    'https://www.youtube.com/shorts/DStYkSO4Cc0',
    'https://www.youtube.com/live/DStYkSO4Cc0',
    ' DStYkSO4Cc0 ',
  ]) assert.equal(videoId(video), 'DStYkSO4Cc0');
});

test('videoId refuses anything else', () => {
  assert.throws(() => videoId('https://example.com/watch'), /Not a YouTube video URL or ID/);
  assert.throws(() => videoId('short'), /Not a YouTube video URL or ID/);
});

test('eventsInRange keeps events that start inside a half-open range', () => {
  const events = [0, 59_999, 60_000, 119_000, 120_000].map((tStartMs) => ({ tStartMs }));
  const starts = (list) => list.map((event) => event.tStartMs);
  assert.deepEqual(starts(eventsInRange(events, 60, 120)), [60_000, 119_000]);
  assert.deepEqual(starts(eventsInRange(events, undefined, 60)), [0, 59_999]);
  assert.deepEqual(starts(eventsInRange(events)), starts(events));
});

// video_info's last line comes from the installed skill's store script.
test('savedFor says what the store has for a video, in one line', async () => {
  const store = mkdtempSync(join(tmpdir(), 'store-'));
  const before = process.env.YOUTUBE_STORE;
  process.env.YOUTUBE_STORE = store;
  try {
    assert.equal(await savedFor('aaaaaaaaaaa'), 'Nothing saved: aaaaaaaaaaa is not in the store.');
    assert.match(await savedFor('-aaaaaaaaaa'), /^Nothing saved: -aaaaaaaaaa is not in the store\.$/);
  } finally {
    if (before === undefined) delete process.env.YOUTUBE_STORE; else process.env.YOUTUBE_STORE = before;
    rmSync(store, { recursive: true, force: true });
  }
});

// The connector runs the installed skill's Gemini script; these run that real
// script, without keys or network, to catch a skill and connector that no
// longer agree on its arguments.
test('the installed skill\'s Gemini script accepts every argument the connector sends', async () => {
  await checkGeminiScript();
});

test('a skill too old for this connector is reported by name', async () => {
  process.env.PYTHON = join(import.meta.dirname, 'old-skill.sh');
  try {
    await assert.rejects(checkGeminiScript(), /does not accept the arguments.*unrecognized arguments: --caller connector$/);
  } finally {
    delete process.env.PYTHON;
  }
});
