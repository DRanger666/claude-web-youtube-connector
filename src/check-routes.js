// Says which routes to the running server work now: npm run check-routes.
//
// A tunnel gives its public name several addresses, and Claude may be sent to
// any of them, so one dead address makes some calls fail and others not. Each
// address is therefore asked by itself, several times.
import { Resolver } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { routesFrom } from './routes.js';

const ENV_FILE = join(homedir(), '.config/claude-web-youtube-connector/env');
// Slower than any answer seen from a relay that works (2.3 seconds).
const TIMEOUT_SECONDS = 10;
const TRIES = 3;

// Asks url's /health at one address; the seconds it took, or null if it did
// not answer as this server does.
function ask(url, address, timeoutSeconds) {
  const began = performance.now();
  return new Promise((resolve) => {
    const request = (url.protocol === 'https:' ? https : http).get(new URL('/health', url), {
      agent: false,
      signal: AbortSignal.timeout(timeoutSeconds * 1000),
      lookup: (host, options, done) => (options.all ? done(null, [{ address, family: 4 }]) : done(null, address, 4)),
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve(response.statusCode === 200 && body === 'awake\n' ? (performance.now() - began) / 1000 : null));
      response.on('error', () => resolve(null));
    });
    request.on('error', () => resolve(null));
  });
}

// What each address answered, and the route's state: works, unreliable, down.
export async function checkRoute(url, addresses, { tries = TRIES, timeoutSeconds = TIMEOUT_SECONDS } = {}) {
  const results = await Promise.all(addresses.map(async (address) => {
    const times = await Promise.all(Array.from({ length: tries }, () => ask(url, address, timeoutSeconds)));
    const answered = times.filter((time) => time !== null);
    return { address, answered: answered.length, tries, slowest: answered.length ? Math.max(...answered) : null };
  }));
  const answered = results.reduce((sum, result) => sum + result.answered, 0);
  const state = answered === 0 ? 'down' : answered < results.length * tries ? 'unreliable' : 'works';
  return { results, state };
}

// Asks public name servers: on a computer signed in to Tailscale, its own
// answer for the public name is a private address, which skips the relays.
async function publicAddresses(hostname) {
  const resolver = new Resolver({ timeout: 4000, tries: 2 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  return resolver.resolve4(hostname).catch(() => []);
}

export function advice(states) {
  const working = states.filter(({ state }) => state === 'works').map(({ name }) => name);
  if (working.length > 1) return `${working.join(' and ')} both work: use either.`;
  if (working.length === 1) return `Use ${working[0]}.`;
  const unreliable = states.filter(({ state }) => state === 'unreliable').map(({ name }) => name);
  return unreliable.length ? `No route works fully; some calls will get through ${unreliable.join(' and ')}.` : 'No route works.';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!process.env.PUBLIC_URL) process.loadEnvFile(ENV_FILE);
  const local = new URL(`http://127.0.0.1:${process.env.PORT ?? 8790}`);
  const { state } = await checkRoute(local, ['127.0.0.1'], { tries: 1 });
  console.log(`The connector on this computer: ${state === 'works' ? 'running' : 'not answering, so no route can work'}`);
  const states = await Promise.all(routesFrom(process.env.PUBLIC_URL).map(async ({ name, url }) => (
    { name, ...await checkRoute(url, await publicAddresses(url.hostname)) })));
  for (const { name, state, results } of states) {
    console.log(`\n${name}: ${state}${results.length ? '' : ' (its name has no public address: the tunnel is off or signed out)'}`);
    for (const { address, answered, tries, slowest } of results) {
      console.log(`  ${address.padEnd(15)}  ${answered} of ${tries} answered${slowest === null ? '' : `, slowest ${slowest.toFixed(1)} s`}`);
    }
  }
  console.log(`\n${advice(states)}`);
  process.exitCode = states.some(({ state }) => state === 'works') ? 0 : 1;
}
