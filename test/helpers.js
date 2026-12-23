// Starts the server with scratch folders and signs in the way Claude does.
import { createHash, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

export const PUBLIC_URL = 'https://connector.example';
export const SECOND_URL = 'https://machine.example.ts.net';
export const PASSPHRASE = 'correct horse battery staple';
export const MCP_VERSION = '2026-07-28';

// What claude.ai serves about its two clients, and pages that claim things they may not.
export const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
export const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
export const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const document = (client_id, client_name, redirect_uris) => [client_id, { client_id, client_name, redirect_uris }];
export const documents = new Map([
  document(CLAUDE, 'Claude', [CALLBACK]),
  document(CLAUDE_CODE, 'Claude Code', ['http://localhost/callback', 'http://127.0.0.1/callback']),
  document('https://evil.example/client', 'Claude', ['https://evil.example/callback']),
  document('https://claude.ai/named-with-markup', '<script>alert(1)</script>', [CALLBACK]),
  ['https://claude.ai/someone-else', { client_id: CLAUDE, client_name: 'Claude', redirect_uris: [CALLBACK] }],
]);
export const fetched = [];
async function getDocument(address) {
  fetched.push(address);
  return documents.has(address) ? Response.json(documents.get(address)) : new Response('not found', { status: 404 });
}

// Folders are fixed when the server modules load, so set them before importing.
export async function startServer(name) {
  const scratch = join(import.meta.dirname, `.scratch-${name}`);
  await rm(scratch, { recursive: true, force: true });
  process.env.STATE_DIR = join(scratch, 'state');
  process.env.YOUTUBE_STORE = join(scratch, 'store');
  process.env.PUBLIC_URL = `${PUBLIC_URL} ${SECOND_URL}`;
  const { savePassphrase } = await import('../src/auth.js');
  savePassphrase(PASSPHRASE);
  const { createApp } = await import('../src/server.js');
  const start = async () => {
    const listener = createApp(getDocument).listen(0, '127.0.0.1');
    await new Promise((resolve) => listener.once('listening', resolve));
    return { base: `http://127.0.0.1:${listener.address().port}`, stop: () => { listener.closeAllConnections(); listener.close(); } };
  };
  const { base, stop } = await start();
  return {
    base,
    start,
    close: async () => {
      stop();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

// One request, as a tunnel passes it on: with the public address it came to in
// the Host header, which fetch would not let us set.
export function send(base, path, { url = PUBLIC_URL, method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(new URL(path, base), { method, headers: { host: new URL(url).host, ...headers } }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text, json: () => JSON.parse(text) }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

const postForm = (base, path, fields, { url, headers } = {}) => send(base, path, {
  url, method: 'POST', body: String(new URLSearchParams(fields)), headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
});

// Asks for the sign-in page. Returns the answer, and what is needed to finish.
// A field given as undefined is left out.
export async function startSignIn(base, fields = {}, url = PUBLIC_URL) {
  const verifier = randomBytes(32).toString('base64url');
  const query = {
    response_type: 'code',
    client_id: CLAUDE,
    redirect_uri: CALLBACK,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state: 'state-1',
    resource: `${url}/mcp`,
    ...fields,
  };
  const given = Object.entries(query).filter(([, value]) => value !== undefined);
  const answer = await send(base, `/authorize?${new URLSearchParams(given)}`, { url });
  return { answer, query, url, verifier, page: answer.text, id: answer.text.match(/name="id" value="([^"]+)"/)?.[1] };
}

export const submitPassphrase = (base, id, passphrase, options) => postForm(base, '/sign-in', { id, passphrase }, options);
export const tokenRequest = (base, fields, url = PUBLIC_URL) => postForm(base, '/token', fields, { url });

// Goes as far as the code, which is in the address the browser is sent back to.
export async function getCode(base, fields, url) {
  const started = await startSignIn(base, fields, url);
  const redirect = new URL((await submitPassphrase(base, started.id, PASSPHRASE, { url })).headers.location);
  return {
    redirect,
    request: {
      grant_type: 'authorization_code', code: redirect.searchParams.get('code'), code_verifier: started.verifier,
      client_id: started.query.client_id, redirect_uri: started.query.redirect_uri, resource: started.query.resource,
    },
  };
}

export async function signIn(base, url = PUBLIC_URL) {
  const { request } = await getCode(base, {}, url);
  return (await tokenRequest(base, request, url)).json();
}

// One MCP request without a client, to see the HTTP answer itself.
export function mcpRequest(base, method, { token, url, version = MCP_VERSION } = {}) {
  const _meta = { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {} };
  return send(base, '/mcp', {
    url,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': version,
      'mcp-method': method,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { _meta } }),
  });
}

export async function connectClient(base, token, mode = { pin: MCP_VERSION }) {
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } });
  const requestInit = { headers: { authorization: `Bearer ${token}` } };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit }));
  return client;
}
