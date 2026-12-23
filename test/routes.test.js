import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { advice, checkRoute } from '../src/check-routes.js';
import { routeOf, routesFrom } from '../src/routes.js';
import { mcpRequest, PUBLIC_URL, SECOND_URL, send, signIn, startServer } from './helpers.js';

let server;

before(async () => { server = await startServer('routes'); });
after(() => server.close());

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
    const refused = await mcpRequest(server.base, 'tools/list', { url });
    assert.equal(refused.status, 401);
    assert.ok(refused.headers['www-authenticate'].includes(`resource_metadata="${url}/.well-known/oauth-protected-resource/mcp"`));
    const resource = (await send(server.base, '/.well-known/oauth-protected-resource/mcp', { url })).json();
    assert.deepEqual([resource.resource, resource.authorization_servers], [`${url}/mcp`, [`${url}/`]]);
    const metadata = (await send(server.base, '/.well-known/oauth-authorization-server', { url })).json();
    assert.deepEqual([metadata.issuer, metadata.authorization_endpoint, metadata.token_endpoint],
      [`${url}/`, `${url}/authorize`, `${url}/token`]);
  }
});

test('every route leads to the tools with a sign-in of its own, and no other name does', async () => {
  const statusOf = async (token, url) => (await mcpRequest(server.base, 'tools/list', { token, url })).status;
  const first = (await signIn(server.base, PUBLIC_URL)).access_token;
  const second = (await signIn(server.base, SECOND_URL)).access_token;
  assert.deepEqual([await statusOf(first, PUBLIC_URL), await statusOf(second, SECOND_URL)], [200, 200]);
  // A token is for the address it was asked for.
  assert.deepEqual([await statusOf(first, SECOND_URL), await statusOf(second, PUBLIC_URL)], [401, 401]);
  assert.equal(await statusOf(first, 'https://other.example'), 403);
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
