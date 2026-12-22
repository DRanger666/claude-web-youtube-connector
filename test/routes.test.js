import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { advice, checkRoute } from '../src/check-routes.js';
import { routeOf, routesFrom } from '../src/routes.js';
import { PUBLIC_URL, SECOND_URL, signIn, startServer } from './helpers.js';

let server;

before(async () => { server = await startServer('routes'); });
after(() => server.close());

// fetch sets the Host header itself, so the tunnels' requests are made by hand.
function through(host, path, { method = 'GET', token, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(new URL(path, server.base), {
      method,
      headers: {
        host, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }));
    });
    request.on('error', reject);
    request.end(body && JSON.stringify(body));
  });
}
const listTools = { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } };

test('the settings name one route or several, and the log calls them by their tunnel', () => {
  assert.deepEqual(routesFrom('https://a-b.ngrok-free.dev').map(({ name, mcpUrl }) => [name, mcpUrl.href]),
    [['ngrok', 'https://a-b.ngrok-free.dev/mcp']]);
  const routes = routesFrom(' https://machine.example.ts.net  https://yt.example.org ');
  assert.deepEqual(routes.map(({ name }) => name), ['Tailscale', 'yt.example.org']);
  assert.equal(routeOf(routes, 'yt.example.org:443').name, 'yt.example.org');
  assert.equal(routeOf(routes, '127.0.0.1:8790').name, 'Tailscale');
  assert.throws(() => routesFrom('machine.example.ts.net'));
});

test('on each route, sign-in names that route\'s own address', async () => {
  for (const url of [PUBLIC_URL, SECOND_URL]) {
    const { host } = new URL(url);
    const refused = await through(host, '/mcp', listTools);
    assert.equal(refused.status, 401);
    assert.ok(refused.headers['www-authenticate'].includes(`resource_metadata="${url}/.well-known/oauth-protected-resource/mcp"`));
    const resource = JSON.parse((await through(host, '/.well-known/oauth-protected-resource/mcp')).text);
    assert.deepEqual([resource.resource, resource.authorization_servers], [`${url}/mcp`, [`${url}/`]]);
    const metadata = JSON.parse((await through(host, '/.well-known/oauth-authorization-server')).text);
    assert.deepEqual([metadata.issuer, metadata.authorization_endpoint, metadata.token_endpoint, metadata.registration_endpoint],
      [`${url}/`, `${url}/authorize`, `${url}/token`, `${url}/register`]);
  }
});

test('every route leads to the same server, and no other name does', async () => {
  const { tokens } = await signIn(server.base);
  for (const url of [PUBLIC_URL, SECOND_URL]) {
    assert.equal((await through(new URL(url).host, '/mcp', { ...listTools, token: tokens.access_token })).status, 200, url);
  }
  assert.equal((await through('other.example', '/mcp', { ...listTools, token: tokens.access_token })).status, 403);
});

test('a route with one dead address is unreliable, and with none that answers it is down', async () => {
  const options = { tries: 2, timeoutSeconds: 1 };
  const { port } = new URL(server.base);
  const url = new URL(`http://machine.example.ts.net:${port}`);
  const good = await checkRoute(url, ['127.0.0.1'], options);
  assert.deepEqual([good.state, good.results[0].answered], ['works', 2]);
  // The server listens on 127.0.0.1 only, so nothing answers at 127.0.0.2.
  const mixed = await checkRoute(url, ['127.0.0.1', '127.0.0.2'], options);
  assert.deepEqual([mixed.state, mixed.results.map(({ answered }) => answered)], ['unreliable', [2, 0]]);
  assert.equal((await checkRoute(url, ['127.0.0.2'], options)).state, 'down');
  assert.equal((await checkRoute(url, [], options)).state, 'down');

  // Like the dead relay: it accepts the connection and never answers.
  const silent = http.createServer(() => {}).listen(0, '127.0.0.1');
  await new Promise((resolve) => silent.once('listening', resolve));
  assert.equal((await checkRoute(new URL(`http://x.example:${silent.address().port}`), ['127.0.0.1'], options)).state, 'down');
  silent.closeAllConnections();
  silent.close();
  // Another program's page is not this server.
  const other = http.createServer((req, res) => res.end('hello')).listen(0, '127.0.0.1');
  await new Promise((resolve) => other.once('listening', resolve));
  assert.equal((await checkRoute(new URL(`http://x.example:${other.address().port}`), ['127.0.0.1'], options)).state, 'down');
  other.close();
});

test('the advice names a route that works fully', () => {
  const states = (tailscale, ngrok) => [{ name: 'Tailscale', state: tailscale }, { name: 'ngrok', state: ngrok }];
  assert.match(advice(states('works', 'works')), /use either/);
  assert.equal(advice(states('unreliable', 'works')), 'Use ngrok.');
  assert.match(advice(states('unreliable', 'down')), /some calls will get through Tailscale/);
  assert.equal(advice(states('down', 'down')), 'No route works.');
});
