// Jobs (Gemini's and the speech-to-text model's) and the store tools, with a
// fake in place of the skill's scripts: the prompt says how long a request
// takes and how it ends, so no money is spent and nothing is downloaded.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { signIn, startServer } from './helpers.js';

process.env.PYTHON = join(import.meta.dirname, 'fake-python.sh');
process.env.WAIT_SECONDS = '1';

let server;
let client;

before(async () => {
  server = await startServer('gemini');
  const accessToken = (await signIn(server.base)).tokens.access_token;
  client = new Client({ name: 'test', version: '1' });
  const requestInit = { headers: { authorization: `Bearer ${accessToken}` } };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${server.base}/mcp`), { requestInit }));
});

after(async () => {
  await client.close();
  await server.close();
});

const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text;
const gemini = (prompt, extra = {}) => call('ask_gemini_about_video_clip', { video: 'DStYkSO4Cc0', start: 0, end: 60, prompt, ...extra });
const material = () => call('list_saved_transcripts_and_answers', { video: 'DStYkSO4Cc0' });
const saved = (path) => join(process.env.YOUTUBE_STORE, 'files', path);
const NAME = String.raw`question_\d+\.md`;

test('a quick answer is returned, saved in the store and named', async () => {
  const logged = [];
  const log = console.log;
  console.log = (line) => logged.push(line);
  const text = await gemini('0.1 ok').finally(() => { console.log = log; });
  const job = 'job DStYkSO4Cc0 question 0-60s';
  assert.ok(logged.includes(`${job}: attempt 1: 200 in 0.1s`), logged.join('\n'));
  assert.ok(logged.some((line) => line.startsWith(job) && / ok in \d+\.\ds$/.test(line)), logged.join('\n'));
  assert.match(text, new RegExp(String.raw`^Answer for: 0\.1 ok\nSaved in the store as (${NAME})\n`
    + String.raw`request fake ok; --caller connector --start 0 --end 60$`));
  const name = text.match(new RegExp(NAME))[0];
  assert.equal(await call('read_saved_transcript_or_answer', { video: 'DStYkSO4Cc0', name }), 'Answer for: 0.1 ok');
  assert.match(await material(), new RegExp(String.raw`Requests from this server since it started:\n(.*\n)*`
    + String.raw`  DStYkSO4Cc0 question 0-60s  ok since \S+; answer ${name}`));
});

test('a slow answer returns its name in time and lands in the store later', async () => {
  const text = await gemini('2 ok');
  assert.match(text, new RegExp(String.raw`^Still running after 1 seconds; the answer will be saved in the store as `
    + String.raw`${NAME}; list_saved_transcripts_and_answers for DStYkSO4Cc0 shows its state and, once it has ended, its finish reason, tokens and cost; read_saved_transcript_or_answer then reads it$`));
  const name = text.match(new RegExp(NAME))[0];
  await sleep(1500);
  assert.equal(await call('read_saved_transcript_or_answer', { video: 'DStYkSO4Cc0', name }), 'Answer for: 2 ok');
});

test('copy_saved_transcript_or_answer_to_user_files copies a saved answer to the user\'s files, never over a file unless asked', async () => {
  const name = (await gemini('0 ok copied')).match(new RegExp(NAME))[0];
  const copy = (args) => call('copy_saved_transcript_or_answer_to_user_files', { video: 'DStYkSO4Cc0', name, ...args });
  assert.equal(await copy({ save_as: 'Hegel/kept.md' }), `Copied ${name} to Hegel/kept.md in ${join(process.env.YOUTUBE_STORE, 'files')}`);
  assert.equal(await readFile(saved('Hegel/kept.md'), 'utf8'), 'Answer for: 0 ok copied\n');
  assert.equal(await copy({ save_as: 'Hegel/kept.md' }), 'Hegel/kept.md already exists; set overwrite to true to replace it');
  assert.match(await copy({ save_as: 'Hegel/kept.md', overwrite: true }), /^Copied /);
  assert.match(await copy({ save_as: '../escape.md' }), /outside the saved-files folder/);
  assert.match(await call('copy_saved_transcript_or_answer_to_user_files', { video: 'DStYkSO4Cc0', name: 'question_0.md', save_as: 'x.md' }),
    /has no answer named question_0\.md/);
});

test('with wait false a first request returns at once, before its download names the answer', async () => {
  const started = Date.now();
  const text = await gemini('4 ok late', { start: 600, end: 660, wait: false });
  assert.ok(Date.now() - started < 3500, `took ${Date.now() - started} ms`);
  assert.match(text, /^Started; it is getting the video first \(downloaded whole, once, which takes minutes on a long one\), so the answer has no name yet; list_saved_transcripts_and_answers for DStYkSO4Cc0/);
  assert.match(await material(), /  DStYkSO4Cc0 question 600-660s  running since \S+; getting the video first, no answer name yet/);
  await sleep(4500);
  assert.match(await material(), new RegExp(String.raw`  DStYkSO4Cc0 question 600-660s  ok since \S+; answer ${NAME}`));
});

test('with wait false a first transcript says it is getting the audio, not the video', async () => {
  const started = Date.now();
  const text = await call('transcribe_video_speech', { video: 'DStYkSO4Cc0', note: 'late', wait: false });
  assert.ok(Date.now() - started < 3500, `took ${Date.now() - started} ms`);
  assert.match(text, /^Started; it is getting the video's audio track first \(downloaded once, about 1 MB a minute\), so the answer has no name yet; /);
  assert.match(await material(), /  DStYkSO4Cc0 speech 0-ends  running since \S+; getting the audio first, no answer name yet/);
  await sleep(4500);
  assert.match(await material(), /  DStYkSO4Cc0 speech 0-ends  ok since \S+; answer speech_\d+\.md/);
});

test('a refusal after a request was started shows whole in list_saved_transcripts_and_answers', async () => {
  await gemini('0 limit', { start: 700, end: 760, wait: false });
  await sleep(300);
  assert.match(await material(), /question 700-760s  failed since \S+; answer question_\d+\.md: Not downloaded: over the 5 GB limit\.\n    Kept videos, least recently used first:\n      aaaaaaaaaaa  4 MB\n    Ask the user which to delete\./);
});

test('a failure is returned with its summary, and list_saved_transcripts_and_answers keeps it', async () => {
  assert.equal(await gemini('0 fail'), 'Fake Gemini failure\nrequest fake failed; --caller connector --start 0 --end 60');
  assert.match(await material(), /  DStYkSO4Cc0 question 0-60s  failed since \S+; answer question_\d+\.md: Fake Gemini failure/);
});

test('a refusal of several lines, such as the kept videos to choose from, comes back whole', async () => {
  assert.equal(await gemini('0 limit'), 'Not downloaded: over the 5 GB limit.\nKept videos, least recently used first:\n'
    + '  aaaaaaaaaaa  4 MB\nAsk the user which to delete.\nrequest fake failed; --caller connector --start 0 --end 60');
});

test('settings chosen by Claude reach the script, and its summary comes back', async () => {
  const text = await gemini('0 ok', { model: 'gemini-test', thinking_level: 'low', max_output_tokens: 30000, note: 'dense speech',
    allow_over_media_limit: true, repeat: true });
  assert.match(text, /\nrequest fake ok; --caller connector --start 0 --end 60 --allow-over-media-limit --repeat --model gemini-test --thinking-level low --max-output-tokens 30000 --note dense speech$/);
});

test('search_youtube passes on what was asked, the words last and after --', async () => {
  assert.equal(await call('search_youtube', { words: '-shorts physics', channel: '@physics', most_viewed: true, hd: false, after: '2026-01-01', count: 5 }),
    '[--channel=@physics][--after=2026-01-01][--most-viewed][--count=5][--][-shorts physics]');
  assert.equal(await call('search_youtube', { channel: '@physics' }), '[--channel=@physics]');
});

test('get_views_likes_and_comment_counts looks up each video, an ID that begins with a hyphen too', async () => {
  assert.equal(await call('get_views_likes_and_comment_counts', { videos: ['-aaaaaaaaaa', 'https://youtu.be/bbbbbbbbbbb'] }),
    '[--videos=-aaaaaaaaaa][--videos=https://youtu.be/bbbbbbbbbbb]');
});

test('a refused search says only why', async () => {
  assert.equal(await call('search_youtube', { words: 'used up' }), 'Today\'s YouTube searches are used up');
  assert.equal(await call('search_youtube', { words: 'clash' }), 'A playlist is listed whole');
  assert.equal((await client.callTool({ name: 'search_youtube', arguments: { words: 'x', after: 'last week' } })).isError, true);
});

test('stills come back as pictures, each after its time, and their files are deleted', async () => {
  const result = await client.callTool({ name: 'get_video_frames_at_times', arguments: { video: 'DStYkSO4Cc0', times: [2531, 2532.5] } });
  const jpeg = (text) => ({ type: 'image', data: Buffer.from(text).toString('base64'), mimeType: 'image/jpeg' });
  assert.deepEqual(result.content, [
    { type: 'text', text: 'Still at [2531]' }, jpeg('frame 2531'),
    { type: 'text', text: 'Still at [2532.5]' }, jpeg('frame 2532.5'),
  ]);
  const calls = async () => (await readFile(join(process.env.YOUTUBE_STORE, 'stills-calls'), 'utf8')).trimEnd().split('\n');
  const [, times, folder, allowed] = (await calls()).at(-1).split(' ');
  assert.deepEqual([times, existsSync(folder), allowed], ['2531,2532.5', false, undefined]);
  // An ID can start with -, and the limit is passed only when asked.
  await client.callTool({ name: 'get_video_frames_at_times', arguments: { video: '-aaaaaaaaaa', times: [5], allow_over_media_limit: true } });
  assert.match((await calls()).at(-1), /^-aaaaaaaaaa 5 \S+ allowed$/);
});

test('stills refused by the script or the limits say why', async () => {
  const late = await client.callTool({ name: 'get_video_frames_at_times', arguments: { video: 'DStYkSO4Cc0', times: [99999] } });
  assert.equal(late.isError, true);
  assert.equal(late.content[0].text, 'Stills at 99999s are past the end of the video (2732s)');
  for (const times of [[], Array.from({ length: 21 }, (_, i) => i)]) {
    assert.equal((await client.callTool({ name: 'get_video_frames_at_times', arguments: { video: 'DStYkSO4Cc0', times } })).isError, true);
  }
});

test('stills whose download outlasts the call say to call again', async () => {
  assert.match(await call('get_video_frames_at_times', { video: 'DStYkSO4Cc0', times: [777] }),
    /^No stills yet: the video is still being downloaded after 1 seconds\. .*call get_video_frames_at_times again with the same times/);
});

test('a video whose ID starts with - can be asked about and transcribed', async () => {
  assert.match(await call('ask_gemini_about_video_clip', { video: '-aaaaaaaaaa', start: 0, end: 60, prompt: '0 ok' }), /^Answer for: 0 ok\n/);
  assert.match(await call('transcribe_video_speech', { video: '-aaaaaaaaaa' }), /S0: words\n/);
});

test('the store is listed, and media and answers are deleted with the ID after --', async () => {
  assert.match(await call('list_saved_videos'), /^DStYkSO4Cc0  'A talk'; 1 answer; media 339 MB/);
  assert.equal(await call('delete_downloaded_video_and_audio', { video: 'https://youtu.be/DStYkSO4Cc0' }), 'store.py delete -- DStYkSO4Cc0');
  assert.equal(await call('delete_downloaded_video_and_audio', { video: 'DStYkSO4Cc0', video_only: true }),
    'store.py delete --video-only -- DStYkSO4Cc0');
  assert.equal(await call('delete_saved_transcript_or_answer', { video: 'DStYkSO4Cc0', name: 'a.md' }), 'store.py delete-answer -- DStYkSO4Cc0 a.md');
  const refused = await client.callTool({ name: 'delete_downloaded_video_and_audio', arguments: { video: 'aaaaaaaaaaa' } });
  assert.equal(refused.isError, true);
  assert.equal(refused.content[0].text, 'No kept media for that video');
});

test('without waiting, several requests start at once, three run at a time, and the queued one shows', async () => {
  const video = 'bbbbbbbbbbb';
  const started = [];
  for (const start of [0, 60, 120, 180]) {
    started.push(await call('ask_gemini_about_video_clip', { video, start, end: start + 60, prompt: '1 ok', wait: false }));
  }
  for (const text of started.slice(0, 3)) {
    assert.match(text, new RegExp(String.raw`^Started; the answer will be saved in the store as ${NAME}; list_saved_transcripts_and_answers for ${video}`));
  }
  assert.equal(started[3], `Queued behind 3 running requests; list_saved_transcripts_and_answers for ${video} shows its state and, once it has ended, its finish reason, tokens and cost; read_saved_transcript_or_answer then reads it`);
  assert.match(await call('list_saved_transcripts_and_answers', { video }), / bbbbbbbbbbb question 180-240s  queued since /);
  await sleep(2500);
  const listing = await call('list_saved_transcripts_and_answers', { video });
  assert.equal(listing.split('\n').filter((line) => / ok since \S+; answer question_\d+\.md$/.test(line)).length, 4);
});

test('transcribe runs the speech-to-text script on the whole video unless a span is given', async () => {
  const whole = await call('transcribe_video_speech', { video: 'DStYkSO4Cc0' });
  assert.match(whole, /^\[00:00\.040\] S0: words\nSaved in the store as speech_\d+\.md\nrequest fake ok; --caller connector$/);
  // Its every word's times, as the description promises, through read_saved_transcript_or_answer.
  const name = whole.match(/speech_\d+\.md/)[0];
  assert.equal(await call('read_saved_transcript_or_answer', { video: 'DStYkSO4Cc0', name: `${name}.reply.json` }),
    '{"words": [{"word": "words", "start": 0.04}]}');
  // A span goes to the store script, which cuts it.
  assert.equal(await call('read_saved_transcript_or_answer', { video: 'DStYkSO4Cc0', name: `${name}.reply.json`, start: 0, end: 5 }),
    'span --start 0 --end 5\n{"words": [{"word": "words", "start": 0.04}]}');
  assert.equal(await call('read_saved_transcript_or_answer', { video: 'DStYkSO4Cc0', name, start: 60 }), `span --start 60\n[00:00.040] S0: words`);
  const part = await call('transcribe_video_speech', { video: 'DStYkSO4Cc0', start: 60, end: 120, note: 'why', repeat: true });
  assert.match(part, /request fake ok; --caller connector --start 60 --end 120 --repeat --note why$/);
  assert.match(await material(), /DStYkSO4Cc0 speech 60-120s  ok since \S+; answer speech_\d+\.md/);
  const failed = await client.callTool({ name: 'transcribe_video_speech', arguments: { video: 'DStYkSO4Cc0', note: 'fail' } });
  assert.ok(failed.isError);
  assert.match(failed.content[0].text, /^Fake transcription failure\nrequest fake failed; --caller connector --note fail$/);
  const backwards = await client.callTool({ name: 'transcribe_video_speech', arguments: { video: 'DStYkSO4Cc0', start: 9, end: 3 } });
  assert.equal(backwards.content[0].text, 'end must be after start');
});
