import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { signIn, startServer } from './helpers.js';

let server;
let base;
let accessToken;

before(async () => {
  server = await startServer('server');
  base = server.base;
  accessToken = (await signIn(base)).tokens.access_token;
});

after(() => server.close());

async function connect() {
  const client = new Client({ name: 'test', version: '1' });
  const requestInit = { headers: { authorization: `Bearer ${accessToken}` } };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit }));
  return client;
}

test('health answers without MCP', async () => {
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'awake\n');
});

// The specification of 2026-07-28 replaced the opening handshake with
// server/discover. claude.ai asks it at the start of every chat and falls back
// to initialize; Claude Code may use either.
test('serves clients of both generations: the same instructions and tools', async () => {
  const seen = [];
  for (const versionNegotiation of [{ mode: 'legacy' }, { mode: { pin: '2026-07-28' } }]) {
    const client = new Client({ name: 'test', version: '1' }, { versionNegotiation });
    const requestInit = { headers: { authorization: `Bearer ${accessToken}` } };
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit }));
    const files = await client.callTool({ name: 'list_user_files', arguments: {} });
    assert.ok(!files.isError, files.content[0].text);
    seen.push({ version: client.getNegotiatedProtocolVersion(), instructions: client.getInstructions(), tools: (await client.listTools()).tools });
    await client.close();
  }
  const [old, modern] = seen;
  assert.deepEqual([old.version < '2026', modern.version], [true, '2026-07-28']);
  assert.ok(old.instructions.length > 1000);
  assert.equal(modern.instructions, old.instructions);
  assert.deepEqual(modern.tools, old.tools);
});

test('server/discover answers with the instructions, in one request', async () => {
  const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta } }),
  });
  const { result } = JSON.parse((await response.text()).match(/^data: (.*)$/m)[1]);
  assert.match(result.instructions, /YouTube/);
  assert.ok(result.supportedVersions.includes('2026-07-28'));
});

test('lists exactly the YouTube tools and sends the usage rules', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(),
    [
      'ask_gemini_about_video_clip',
      'copy_saved_transcript_or_answer_to_user_files',
      'delete_downloaded_video_and_audio',
      'delete_saved_transcript_or_answer',
      'get_title_length_caption_language_and_saved_work',
      'get_video_frames_at_times',
      'get_views_likes_and_comment_counts',
      'get_youtube_captions',
      'list_saved_transcripts_and_answers',
      'list_saved_videos',
      'list_user_files',
      'read_saved_transcript_or_answer',
      'read_user_file',
      'save_text_to_user_file',
      'search_youtube',
      'transcribe_video_speech',
    ]);
  // One place says which tool to use when; a tool's description speaks of itself.
  assert.match(client.getInstructions(), /captions first.*Transcribe\s+speech without usable captions, or when it matters who said what/s);
  assert.match(client.getInstructions(), /look yourself, at frames.*ask Gemini for a visual overview.*If Gemini is unavailable.*captions or\s+transcript.*only Gemini can\s+see/s);
  await client.close();
});

// claude.ai passes on only the first 4,095 characters of the instructions
// (measured 2026-12-03). When they grow too long, shorten the wording: every
// tool stays in them, or Claude does not learn that it exists.
test('the instructions arrive whole and name every tool, and each tool carries its own guidance', async () => {
  const client = await connect();
  const instructions = client.getInstructions();
  assert.ok(instructions.length <= 4000, `the instructions are ${instructions.length} characters`);
  const { tools } = await client.listTools();
  const purposes = instructions.split('\n\n')[0];
  for (const { name } of tools) assert.match(purposes, new RegExp(`\\b${name}\\b.*:`), `the instructions do not say what ${name} is for`);
  const describe = (name) => tools.find((tool) => tool.name === name).description;
  // Transcripts have one route, transcribe_video_speech; saved Gemini ones stay
  // readable. The names of the tools for saved work say transcript themselves.
  const withoutNames = (text) => tools.reduce((rest, { name }) => rest.replaceAll(name, ''), text);
  assert.doesNotMatch(withoutNames(describe('ask_gemini_about_video_clip')), /transcript/i);
  assert.ok(!('transcript' in tools.find((tool) => tool.name === 'ask_gemini_about_video_clip').inputSchema.properties));
  assert.doesNotMatch(describe('transcribe_video_speech'), /Gemini/i);
  assert.match(describe('read_saved_transcript_or_answer'), /\{word\?\}.*\[unclear\].*\[crosstalk\]/s);
  assert.match(describe('ask_gemini_about_video_clip'), /T and T\+1/);
  for (const name of ['list_saved_transcripts_and_answers', 'read_saved_transcript_or_answer', 'delete_saved_transcript_or_answer']) {
    assert.doesNotMatch(describe(name), /saved Gemini answer/);
    assert.match(describe(name), /speech-to-text/);
  }
  assert.match(describe('list_saved_transcripts_and_answers'), /speech_ is the speech-to-text model's, question_, transcript_ and stills_ .* are Gemini's, captions_ is YouTube's/);
  assert.match(describe('get_youtube_captions'), /keeps the whole track in the store/);
  // One copy of every answer, in the store: no request tool writes a second one.
  for (const tool of tools) {
    if (tool.name !== 'copy_saved_transcript_or_answer_to_user_files') assert.ok(!('save_as' in tool.inputSchema.properties), `${tool.name} takes save_as`);
  }
  assert.match(describe('get_youtube_captions'), /translate them yourself/);
  // Which captions a video has is get_title_length_caption_language_and_saved_work's to say: YouTube's search calls
  // a video with automatic captions captionless.
  assert.doesNotMatch(JSON.stringify(tools.find((tool) => tool.name === 'search_youtube')), /caption|transcri|Gemini/i);
  assert.match(describe('search_youtube'), /channel alone for its newest videos/);
  assert.match(describe('get_views_likes_and_comment_counts'), /views, likes and number of comments/);
  assert.match(describe('search_youtube'), /not saved anywhere/);
  assert.match(describe('search_youtube'), /running low, tell the user/);
  assert.match(describe('get_youtube_captions'), />> means YouTube noticed a change of speaker: it never says who/);
  // Each tool's download note speaks of what that tool downloads.
  assert.doesNotMatch(describe('get_video_frames_at_times'), /audio|transcript|Gemini/i);
  assert.match(describe('get_video_frames_at_times'), /Stills are cut from the whole video/);
  assert.match(describe('get_video_frames_at_times'), /write a note with the video's ID and the times in it, with save_text_to_user_file/);
  assert.match(describe('ask_gemini_about_video_clip'), /A question needs the whole video/);
  assert.doesNotMatch(describe('ask_gemini_about_video_clip'), /stills request|only the audio|never the video/);
  // Each setting speaks of its own tool's service and default, not another's.
  const field = (name, key) => tools.find((tool) => tool.name === name).inputSchema.properties[key].description;
  assert.doesNotMatch(field('transcribe_video_speech', 'wait'), /Gemini/);
  assert.match(field('transcribe_video_speech', 'wait'), /when the speech-to-text service is busy/);
  assert.match(field('ask_gemini_about_video_clip', 'wait'), /when Gemini is busy/);
  assert.match(field('ask_gemini_about_video_clip', 'thinking_level'), /Unset is medium\./);
  assert.ok(!('thinking_level' in tools.find((tool) => tool.name === 'transcribe_video_speech').inputSchema.properties));
  assert.match(describe('transcribe_video_speech'), /numbered by the model, not named/);
  assert.match(describe('transcribe_video_speech'), /marks no doubt/);
  assert.match(describe('transcribe_video_speech'), /one person can get two/);
  assert.match(describe('transcribe_video_speech'), /written as its sound/);
  assert.match(describe('transcribe_video_speech'), /downloads its audio track to the user's computer once/);
  assert.doesNotMatch(describe('transcribe_video_speech'), /never the video|only its audio/);
  assert.doesNotMatch(describe('transcribe_video_speech'), /whole video to the user's computer/);
  await client.close();
});

test('tool errors come back as results Claude can read, not as failures', async () => {
  const client = await connect();
  const logged = [];
  const log = console.log;
  console.log = (line) => logged.push(line);
  const result = await client.callTool({ name: 'get_youtube_captions', arguments: { video: 'not a video' } }).finally(() => { console.log = log; });
  assert.deepEqual(logged.slice(-2).map((line) => line.replace(/\d+\.\ds/, 'Ns')), [
    'connector.example: tools/call get_youtube_captions {"video":"not a video"}',
    'get_youtube_captions failed in Ns: Not a YouTube video link or ID: not a video',
  ]);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Not a YouTube video link or ID/);
  const gemini = await client.callTool({ name: 'ask_gemini_about_video_clip', arguments: { video: 'DStYkSO4Cc0', start: 60, end: 60, prompt: 'x' } });
  assert.match(gemini.content[0].text, /end must be after start/);

  const long = 'x'.repeat(500);
  console.log = (line) => logged.push(line);
  await client.callTool({ name: 'get_youtube_captions', arguments: { video: long, start: 5 } }).finally(() => { console.log = log; });
  assert.ok(logged.includes(`connector.example: tools/call get_youtube_captions {"video":"${'x'.repeat(80)}...","start":5}`), logged.join('\n'));
  await client.close();
});

test('files saved through the tools stay in the folder and are not replaced by accident', async () => {
  const client = await connect();
  const save = (args) => client.callTool({ name: 'save_text_to_user_file', arguments: args });
  assert.match((await save({ path: 'Hegel/notes.md', content: 'kept' })).content[0].text, /Saved Hegel\/notes.md/);
  assert.match((await save({ path: 'Hegel/notes.md', content: 'lost' })).content[0].text, /already exists/);
  assert.match((await save({ path: '../escape.md', content: 'x' })).content[0].text, /outside the saved-files folder/);
  const read = await client.callTool({ name: 'read_user_file', arguments: { path: 'Hegel/notes.md' } });
  assert.equal(read.content[0].text, 'kept');
  assert.ok(existsSync(join(process.env.YOUTUBE_STORE, 'files', 'Hegel', 'notes.md')));
  // The folder is the store's files/; the rest of the store (the YouTube
  // session, every record) is out of reach of the file tools.
  const store = process.env.YOUTUBE_STORE;
  mkdirSync(join(store, 'youtube-session'), { recursive: true });
  writeFileSync(join(store, 'youtube-session', 'session.json'), 'secret');
  for (const path of ['../youtube-session/session.json', '../settings.json', '../video_data']) {
    const tried = await client.callTool({ name: 'read_user_file', arguments: { path } });
    assert.match(tried.content[0].text, /outside the saved-files folder/);
  }
  assert.match((await client.callTool({ name: 'list_user_files', arguments: { folder: '..' } })).content[0].text, /outside the saved-files folder/);
  await client.close();
});

// fetch drops a custom Host header, so this uses a raw request.
function statusFor(host) {
  return new Promise((resolve, reject) => {
    http.get(`${base}/health`, { headers: { host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
}

test('requests for another host are refused, against DNS rebinding', async () => {
  assert.equal(await statusFor('attacker.example'), 403);
  assert.equal(await statusFor('127.0.0.1'), 200);
});
