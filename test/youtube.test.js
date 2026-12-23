import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSkillScripts, savedFor, videoId } from '../src/youtube.js';

// The skill's youtube_video.mjs reads the ID, and its tests hold the full
// set of cases; these check that the connector uses it.
test('videoId takes the ID from a link or a bare ID, through the skill', () => {
  for (const video of [
    'https://www.youtube.com/watch?v=DStYkSO4Cc0&list=PLBfV7qhH_6R0&index=32',
    'https://youtu.be/DStYkSO4Cc0?t=60',
    ' DStYkSO4Cc0 ',
  ]) assert.equal(videoId(video), 'DStYkSO4Cc0');
});

test('videoId refuses a link on another site, as the skill does', () => {
  assert.throws(() => videoId('https://example.com/watch?v=DStYkSO4Cc0'),
    /^Error: Not a YouTube video link or ID: https:\/\/example.com\/watch\?v=DStYkSO4Cc0$/);
});

// get_title_length_caption_language_and_saved_work's last line comes from the installed skill's store script.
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

// The connector runs the installed skill's scripts; these run those real
// scripts, without keys or network, to catch a skill and connector that no
// longer agree on their arguments.
test('the installed skill\'s scripts accept every argument the connector sends', async () => {
  await checkSkillScripts();
});

test('a skill too old for this connector is reported by name', async () => {
  process.env.PYTHON = join(import.meta.dirname, 'old-skill.sh');
  try {
    await assert.rejects(checkSkillScripts(), /does not accept the arguments.*unrecognized arguments: --caller connector$/);
  } finally {
    delete process.env.PYTHON;
  }
});

test('a skill whose youtube_video.mjs lacks what the connector calls is reported by name', () => {
  const skill = mkdtempSync(join(tmpdir(), 'skill-'));
  try {
    mkdirSync(join(skill, 'scripts'));
    writeFileSync(join(skill, 'scripts/youtube_video.mjs'), 'export const requireVideoId = () => {};\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(process.argv[1])',
      join(import.meta.dirname, '../src/youtube.js')], { env: { ...process.env, SKILL_DIR: skill }, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /youtube_video\.mjs lacks videoDetails, captions, requestsFile; update it \(commit \w+ or later\) and reinstall it/);
  } finally {
    rmSync(skill, { recursive: true });
  }
});
