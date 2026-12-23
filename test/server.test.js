import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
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

test('lists exactly the YouTube tools and sends the usage rules', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(),
    ['captions', 'copy_answer', 'delete_answer', 'delete_video_media', 'gemini', 'list_files', 'read_file',
      'read_material', 'save_file', 'search_youtube', 'stills', 'stored_videos', 'transcribe', 'video_info', 'video_material',
      'video_stats']);
  // One place says which tool to use when; a tool's description speaks of itself.
  assert.match(client.getInstructions(), /captions first.*\btranscribe\b.*without usable captions, or when it\s+matters who said what/s);
  assert.match(client.getInstructions(), /look yourself: stills.*ask\s+gemini for a visual overview.*If Gemini is unavailable.*captions or\s+transcript.*only gemini can\s+see/s);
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
  // Transcripts have one route, transcribe; saved Gemini ones stay readable.
  assert.doesNotMatch(describe('gemini'), /transcript/i);
  assert.ok(!('transcript' in tools.find((tool) => tool.name === 'gemini').inputSchema.properties));
  assert.doesNotMatch(describe('transcribe'), /Gemini/i);
  assert.match(describe('read_material'), /\{word\?\}.*\[unclear\].*\[crosstalk\]/s);
  assert.match(describe('gemini'), /T and T\+1/);
  for (const name of ['video_material', 'read_material', 'delete_answer']) {
    assert.doesNotMatch(describe(name), /saved Gemini answer/);
    assert.match(describe(name), /speech-to-text/);
  }
  assert.match(describe('video_material'), /speech_ is the speech-to-text model's, question_, transcript_ and stills_ .* are Gemini's, captions_ is YouTube's/);
  assert.match(describe('captions'), /keeps the whole track in the store/);
  // One copy of every answer, in the store: no request tool writes a second one.
  for (const tool of tools) {
    if (tool.name !== 'copy_answer') assert.ok(!('save_as' in tool.inputSchema.properties), `${tool.name} takes save_as`);
  }
  assert.match(describe('captions'), /translate them yourself/);
  // Which captions a video has is video_info's to say: YouTube's search calls
  // a video with automatic captions captionless.
  assert.doesNotMatch(JSON.stringify(tools.find((tool) => tool.name === 'search_youtube')), /caption|transcri|Gemini/i);
  assert.match(describe('search_youtube'), /channel alone for its newest videos/);
  assert.match(describe('video_stats'), /views, likes and number of comments/);
  assert.match(describe('search_youtube'), /not saved anywhere/);
  assert.match(describe('search_youtube'), /running low, tell the user/);
  assert.match(describe('captions'), />> means YouTube noticed a change of speaker: it never says who/);
  // Each tool's download note speaks of what that tool downloads.
  assert.doesNotMatch(describe('stills'), /audio|transcript|Gemini/i);
  assert.match(describe('stills'), /Stills are cut from the whole video/);
  assert.match(describe('stills'), /save_file a note with the video's ID/);
  assert.match(describe('gemini'), /A question needs the whole video/);
  assert.doesNotMatch(describe('gemini'), /stills request|only the audio|never the video/);
  // Each setting speaks of its own tool's service and default, not another's.
  const field = (name, key) => tools.find((tool) => tool.name === name).inputSchema.properties[key].description;
  assert.doesNotMatch(field('transcribe', 'wait'), /Gemini/);
  assert.match(field('transcribe', 'wait'), /when the speech-to-text service is busy/);
  assert.match(field('gemini', 'wait'), /when Gemini is busy/);
  assert.match(field('gemini', 'thinking_level'), /Unset is medium\./);
  assert.ok(!('thinking_level' in tools.find((tool) => tool.name === 'transcribe').inputSchema.properties));
  assert.match(describe('transcribe'), /numbered by the model, not named/);
  assert.match(describe('transcribe'), /marks no doubt/);
  assert.match(describe('transcribe'), /one person can get two/);
  assert.match(describe('transcribe'), /written as its sound/);
  assert.match(describe('transcribe'), /downloads its audio track to this computer once/);
  assert.doesNotMatch(describe('transcribe'), /never the video|only its audio/);
  assert.doesNotMatch(describe('transcribe'), /whole video to this computer/);
  await client.close();
});

test('tool errors come back as results Claude can read, not as failures', async () => {
  const client = await connect();
  const logged = [];
  const log = console.log;
  console.log = (line) => logged.push(line);
  const result = await client.callTool({ name: 'captions', arguments: { video: 'not a video' } }).finally(() => { console.log = log; });
  assert.deepEqual(logged.slice(-2).map((line) => line.replace(/\d+\.\ds/, 'Ns')), [
    'connector.example: tools/call captions {"video":"not a video"}',
    'captions failed in Ns: Not a YouTube video link or ID: not a video',
  ]);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Not a YouTube video link or ID/);
  const gemini = await client.callTool({ name: 'gemini', arguments: { video: 'DStYkSO4Cc0', start: 60, end: 60, prompt: 'x' } });
  assert.match(gemini.content[0].text, /end must be after start/);

  const long = 'x'.repeat(500);
  console.log = (line) => logged.push(line);
  await client.callTool({ name: 'captions', arguments: { video: long, start: 5 } }).finally(() => { console.log = log; });
  assert.ok(logged.includes(`connector.example: tools/call captions {"video":"${'x'.repeat(80)}...","start":5}`), logged.join('\n'));
  await client.close();
});

test('files saved through the tools stay in the folder and are not replaced by accident', async () => {
  const client = await connect();
  const save = (args) => client.callTool({ name: 'save_file', arguments: args });
  assert.match((await save({ path: 'Hegel/notes.md', content: 'kept' })).content[0].text, /Saved Hegel\/notes.md/);
  assert.match((await save({ path: 'Hegel/notes.md', content: 'lost' })).content[0].text, /already exists/);
  assert.match((await save({ path: '../escape.md', content: 'x' })).content[0].text, /outside the saved-files folder/);
  const read = await client.callTool({ name: 'read_file', arguments: { path: 'Hegel/notes.md' } });
  assert.equal(read.content[0].text, 'kept');
  assert.ok(existsSync(join(process.env.YOUTUBE_STORE, 'files', 'Hegel', 'notes.md')));
  // The folder is the store's files/; the rest of the store (the YouTube
  // session, every record) is out of reach of the file tools.
  const store = process.env.YOUTUBE_STORE;
  mkdirSync(join(store, 'youtube-session'), { recursive: true });
  writeFileSync(join(store, 'youtube-session', 'session.json'), 'secret');
  for (const path of ['../youtube-session/session.json', '../settings.json', '../video_data']) {
    const tried = await client.callTool({ name: 'read_file', arguments: { path } });
    assert.match(tried.content[0].text, /outside the saved-files folder/);
  }
  assert.match((await client.callTool({ name: 'list_files', arguments: { folder: '..' } })).content[0].text, /outside the saved-files folder/);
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
