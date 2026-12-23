import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import {
  CALLBACK, CLAUDE, CLAUDE_CODE, fetched, getCode, mcpRequest, PASSPHRASE, PUBLIC_URL, send, signIn, startServer, startSignIn,
  submitPassphrase, tokenRequest,
} from './helpers.js';

let server;
let base;

before(async () => {
  server = await startServer('auth');
  base = server.base;
});

after(() => server.close());

const listTools = (token, at = base) => mcpRequest(at, 'tools/list', { token });

test('Claude can discover how to sign in', async () => {
  const unsigned = await listTools();
  assert.equal(unsigned.status, 401);
  assert.match(unsigned.headers['www-authenticate'],
    new RegExp(`resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`));

  const resource = (await send(base, '/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(resource.resource, `${PUBLIC_URL}/mcp`);
  assert.deepEqual(resource.authorization_servers, [`${PUBLIC_URL}/`]);

  // Claude names itself by a document only where the metadata says both of the first two.
  const metadata = (await send(base, '/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.equal(metadata.registration_endpoint, undefined);
});

test('Claude and Claude Code get a sign-in page that says who asks and where it leads', async () => {
  const claude = await startSignIn(base);
  assert.equal(claude.answer.status, 200);
  assert.match(claude.page, /Claude wants to use the YouTube tools/);
  assert.match(claude.page, /returns to <strong>claude\.ai<\/strong>/);
  assert.match(claude.answer.headers['content-security-policy'], /frame-ancestors 'none'/);

  // A program on a computer gets a port when it starts, so any port will do.
  for (const redirect_uri of ['http://localhost:3118/callback', 'http://127.0.0.1:50000/callback']) {
    const code = await startSignIn(base, { client_id: CLAUDE_CODE, redirect_uri });
    assert.equal(code.answer.status, 200, redirect_uri);
    assert.match(code.page, /a program on the computer you are using now/);
  }

  const markup = await startSignIn(base, { client_id: 'https://claude.ai/named-with-markup' });
  assert.match(markup.page, /&#60;script&#62;alert\(1\)&#60;\/script&#62; wants to use/);
});

test('nobody else gets a sign-in page, and no other address is ever fetched', async () => {
  const refused = {
    'a client on another site': { client_id: 'https://evil.example/client', redirect_uri: 'https://evil.example/callback' },
    'a site with a similar name': { client_id: 'https://claude.ai.evil.example/client' },
    'an address inside this network': { client_id: 'http://192.168.0.1/client' },
    'a name in the address': { client_id: 'https://claude.ai@evil.example/client' },
    'an address written another way': { client_id: 'https://claude.ai/x/../oauth/mcp-oauth-client-metadata' },
    'a client registered by name': { client_id: 'a1b2c3' },
    'no client': { client_id: undefined },
    'a document that is not there': { client_id: 'https://claude.ai/nothing-here' },
    'a document about someone else': { client_id: 'https://claude.ai/someone-else' },
    'an address the document does not list': { redirect_uri: 'https://evil.example/callback' },
    'a port on an address that is not on this computer': { redirect_uri: 'https://claude.ai:8443/api/mcp/auth_callback' },
    'another path on this computer': { client_id: CLAUDE_CODE, redirect_uri: 'http://localhost:3118/other' },
    'no address to return to': { redirect_uri: undefined },
  };
  for (const [what, fields] of Object.entries(refused)) {
    const { answer, id } = await startSignIn(base, fields);
    assert.deepEqual([answer.status, id, answer.headers.location], [400, undefined, undefined], what);
  }
  assert.ok(fetched.length > 0 && fetched.every((address) => address.startsWith('https://claude.ai/')), fetched.join(' '));
});

test('a mistake in a request from Claude goes back to Claude, with the issuer', async () => {
  for (const [fields, error] of [
    [{ response_type: 'token' }, 'unsupported_response_type'],
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ code_challenge: undefined }, 'invalid_request'],
    [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
  ]) {
    const { answer } = await startSignIn(base, fields);
    const target = new URL(answer.headers.location);
    assert.equal(target.origin + target.pathname, CALLBACK);
    assert.deepEqual(['error', 'state', 'iss'].map((name) => target.searchParams.get(name)), [error, 'state-1', `${PUBLIC_URL}/`]);
  }
});

test('a wrong passphrase is refused, and a sign-in is used once', async () => {
  const { id } = await startSignIn(base);
  const wrong = await submitPassphrase(base, id, 'not the passphrase');
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /That passphrase is wrong/);
  assert.equal((await submitPassphrase(base, id, PASSPHRASE)).status, 302);
  assert.equal((await submitPassphrase(base, id, PASSPHRASE)).status, 400);
});

test('a browser may send the passphrase from the sign-in page, not from another site', async () => {
  const from = async (origin) => (await submitPassphrase(base, (await startSignIn(base)).id, PASSPHRASE, { headers: { origin } })).status;
  assert.equal(await from(PUBLIC_URL), 302);
  assert.equal(await from('https://evil.example'), 403);
});

test('the passphrase gives tokens that open the tools', async () => {
  const { redirect, request } = await getCode(base);
  assert.equal(redirect.origin + redirect.pathname, CALLBACK);
  assert.equal(redirect.searchParams.get('state'), 'state-1');
  const metadata = (await send(base, '/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.equal(redirect.searchParams.get('iss'), metadata.issuer);

  const answer = await tokenRequest(base, request);
  assert.equal(answer.headers['cache-control'], 'no-store');
  assert.equal((await listTools(answer.json().access_token)).status, 200);
  assert.equal((await listTools('made-up-token')).status, 401);
});

test('a code works once, and only for the client that can prove it is its own', async () => {
  const error = async (change) => (await tokenRequest(base, { ...(await getCode(base)).request, ...change })).json().error;
  assert.equal(await error({}), undefined);
  assert.equal(await error({ code_verifier: 'x'.repeat(43) }), 'invalid_grant');
  assert.equal(await error({ client_id: CLAUDE_CODE }), 'invalid_grant');
  assert.equal(await error({ redirect_uri: 'http://localhost/callback' }), 'invalid_grant');
  assert.equal(await error({ resource: 'https://other.example/mcp' }), 'invalid_target');
  assert.equal(await error({ grant_type: 'client_credentials' }), 'unsupported_grant_type');

  const { request } = await getCode(base);
  assert.equal((await tokenRequest(base, request)).status, 200);
  const again = await tokenRequest(base, request);
  assert.deepEqual([again.status, again.json().error], [400, 'invalid_grant']);
  // A failed try uses the code up too.
  const guessed = (await getCode(base)).request;
  await tokenRequest(base, { ...guessed, code_verifier: 'x'.repeat(43) });
  assert.equal((await tokenRequest(base, guessed)).json().error, 'invalid_grant');
});

test('refresh tokens are replaced on use, and the old one is refused', async () => {
  const tokens = await signIn(base);
  const refresh = async (refresh_token, client_id = CLAUDE) => (await tokenRequest(base, { grant_type: 'refresh_token', refresh_token, client_id })).json();
  assert.equal((await refresh(tokens.refresh_token, CLAUDE_CODE)).error, 'invalid_grant');
  const renewed = await refresh(tokens.refresh_token);
  assert.notEqual(renewed.refresh_token, tokens.refresh_token);
  assert.equal((await listTools(renewed.access_token)).status, 200);
  assert.equal((await refresh(tokens.refresh_token)).error, 'invalid_grant');
});

test('tokens survive a restart, and the file that keeps them does not give them away', async () => {
  const tokens = await signIn(base);
  const restarted = await server.start();
  assert.equal((await listTools(tokens.access_token, restarted.base)).status, 200);
  restarted.stop();
  const kept = readFileSync(join(process.env.STATE_DIR, 'tokens.json'), 'utf8');
  assert.ok(!kept.includes(tokens.access_token) && !kept.includes(tokens.refresh_token));
});

// Last, because it locks the sign-in page for the rest of the hour.
test('after ten wrong passphrases in an hour, sign-in stops', async () => {
  const { id } = await startSignIn(base);
  await Promise.all(Array.from({ length: 10 }, () => submitPassphrase(base, id, 'guess')));
  assert.equal((await submitPassphrase(base, id, PASSPHRASE)).status, 429);
});
