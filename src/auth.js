// Sign-in for one person: the OAuth authorization server that gives Claude a
// token once the passphrase has been typed on the sign-in page. It follows the
// authorization part of the MCP specification of 2026-07-28, for the one kind
// of client that specification recommends: a client is named by the https
// address of a document that describes it (a Client ID Metadata Document), has
// no password, and proves with PKCE that a code is its own.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { mcpAuthMetadataRouter } from '@modelcontextprotocol/express';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { z } from 'zod';

export const STATE_DIR = process.env.STATE_DIR ?? join(homedir(), '.local/state/claude-web-youtube-connector');
const PASSPHRASE_FILE = join(STATE_DIR, 'passphrase');
const TOKENS_FILE = join(STATE_DIR, 'tokens.json');

const ACCESS_SECONDS = 60 * 60;
const REFRESH_SECONDS = 90 * 24 * 60 * 60;
const SIGN_IN_SECONDS = 10 * 60;
const CODE_SECONDS = 5 * 60;
const MAX_FAILURES_PER_HOUR = 10;

export function hashPassphrase(passphrase) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(passphrase, salt, 32).toString('hex')}`;
}

function passphraseMatches(passphrase) {
  if (!existsSync(PASSPHRASE_FILE)) return false;
  const [salt, hash] = readFileSync(PASSPHRASE_FILE, 'utf8').trim().split(':');
  return timingSafeEqual(scryptSync(passphrase, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

export function savePassphrase(passphrase) {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(PASSPHRASE_FILE, `${hashPassphrase(passphrase)}\n`, { mode: 0o600 });
}

const now = () => Math.floor(Date.now() / 1000);
const newSecret = () => randomBytes(32).toString('base64url');
const sha256 = (text) => createHash('sha256').update(text).digest('base64url');
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const refuse = (code, message) => { throw new OAuthError(OAuthErrorCode[code], message); };

const ClientDocument = z.object({
  client_id: z.string(),
  client_name: z.string().min(1),
  redirect_uris: z.array(z.url()).min(1),
});

// Only Claude's own sites may name a client. A document's address is its
// identity, so this decides who can ask to sign in at all, and it keeps this
// server from being sent to fetch any other address.
function isClaudeAddress(clientId) {
  if (!URL.canParse(clientId)) return false;
  const url = new URL(clientId);
  return url.href === clientId && ['https://claude.ai', 'https://claude.com'].includes(url.origin)
    && !url.username && !url.password && !url.hash && url.pathname !== '/';
}

const isLoopback = (url) => url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

// The address a code is sent to must be one the document lists, exactly. A
// program on a computer, such as Claude Code, listens on a port it gets when it
// starts, so for a loopback address the port may be any (RFC 8252, 7.3).
function redirectAllowed(requested, listed) {
  if (listed.includes(requested)) return true;
  if (!URL.canParse(requested)) return false;
  const withoutPort = (address) => Object.assign(new URL(address), { port: '' }).href;
  return isLoopback(new URL(requested)) && listed.some((address) => withoutPort(address) === withoutPort(requested));
}

export class SignIn {
  // getDocument fetches a client's document; the tests give their own.
  constructor(getDocument = fetch) {
    this.getDocument = getDocument;
    // Tokens survive a restart; sign-ins in progress and codes do not need to.
    // Only a token's hash is kept, so the file does not open the tools.
    this.tokens = existsSync(TOKENS_FILE) ? JSON.parse(readFileSync(TOKENS_FILE, 'utf8')) : { access: {}, refresh: {} };
    this.signIns = new Map();
    this.codes = new Map();
    this.failures = [];
  }

  // Everything one route serves for signing in. Claude checks that these pages
  // name the address it asked, so each route has its own.
  router(route) {
    const router = express.Router();
    const address = (path) => new URL(path, route.url).href;
    router.use(mcpAuthMetadataRouter({
      resourceServerUrl: route.mcpUrl,
      resourceName: 'YouTube on my computer',
      oauthMetadata: {
        issuer: route.url.href,
        authorization_endpoint: address('/authorize'),
        token_endpoint: address('/token'),
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      },
    }));

    const form = express.urlencoded({ extended: false });
    const limit = () => rateLimit({ windowMs: 15 * 60 * 1000, limit: 100, standardHeaders: true, legacyHeaders: false });
    const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
    router.get('/authorize', limit(), noStore, (req, res) => this.authorize(route, req.query, res));
    router.post('/sign-in', limit(), noStore, form, (req, res) => this.checkPassphrase(req.body, res));
    router.post('/token', limit(), noStore, form, (req, res) => res.json(this.answerTokenRequest(route, req.body ?? {})));
    router.use((error, req, res, next) => { // Express knows an error handler by its four arguments
      if (error instanceof OAuthError) return res.status(400).json(error.toResponseObject());
      console.log(`sign-in: ${req.path} failed: ${error.message}`);
      return res.status(error.status ?? 500).json(new OAuthError(OAuthErrorCode.ServerError, 'Internal Server Error').toResponseObject());
    });
    return router;
  }

  async clientNamed(clientId) {
    if (!isClaudeAddress(clientId)) return undefined;
    try {
      const response = await this.getDocument(clientId, { redirect: 'error', signal: AbortSignal.timeout(8000) });
      const client = ClientDocument.parse(await response.json());
      return client.client_id === clientId ? client : undefined;
    } catch (error) {
      console.log(`sign-in: could not read ${clientId}: ${String(error.message).split('\n')[0]}`);
      return undefined;
    }
  }

  async authorize(route, query, res) {
    // Until the client and the address to return to are known to be right, a
    // refusal is shown here and sent nowhere.
    const stop = (message) => res.status(400).type('text/plain').send(`${message}\n`);
    const client = await this.clientNamed(query.client_id);
    if (!client) return stop('Only Claude can sign in here, and this request did not show that it comes from Claude. Start again from Claude.');
    const redirectUri = query.redirect_uri;
    if (!redirectAllowed(redirectUri, client.redirect_uris)) return stop(`${client.client_name} does not list the address this sign-in would return to.`);

    const signIn = {
      client, redirectUri, state: query.state, issuer: route.url.href, resource: route.mcpUrl.href, codeChallenge: query.code_challenge,
    };
    const fail = (error, description) => res.redirect(returnAddress(signIn, { error, error_description: description }));
    if (query.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code');
    if (query.code_challenge_method !== 'S256' || !/^[\w-]{43}$/.test(query.code_challenge)) {
      return fail('invalid_request', 'A PKCE code_challenge with the method S256 is required');
    }
    if (!namesResource(query.resource, signIn.resource)) return fail('invalid_target', `This server gives tokens for ${signIn.resource} only`);

    const id = newSecret();
    keep(this.signIns, id, signIn, SIGN_IN_SECONDS);
    return showSignInPage(res, id, signIn);
  }

  // The sign-in page's form posts here.
  async checkPassphrase({ id, passphrase } = {}, res) {
    const signIn = unexpired(this.signIns.get(id));
    if (!signIn) return res.status(400).type('text/plain').send('This sign-in has expired. Start again from Claude.\n');
    this.failures = this.failures.filter((time) => time > now() - 3600);
    if (this.failures.length >= MAX_FAILURES_PER_HOUR) {
      return res.status(429).type('text/plain').send('Too many wrong passphrases in the last hour. Try again later.\n');
    }
    if (!passphraseMatches(String(passphrase ?? ''))) {
      this.failures.push(now());
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return showSignInPage(res.status(401), id, signIn, true);
    }
    this.signIns.delete(id);
    const code = newSecret();
    keep(this.codes, code, signIn, CODE_SECONDS);
    return res.redirect(returnAddress(signIn, { code }));
  }

  answerTokenRequest(route, body) {
    // A token opens the address it was asked for and no other.
    if (!namesResource(body.resource, route.mcpUrl.href)) refuse('InvalidTarget', `This server gives tokens for ${route.mcpUrl.href} only`);
    if (body.grant_type === 'authorization_code') {
      const granted = unexpired(this.codes.get(body.code));
      this.codes.delete(body.code); // whatever comes of it: a code works once
      if (!granted || granted.client.client_id !== body.client_id || granted.resource !== route.mcpUrl.href) {
        refuse('InvalidGrant', 'Unknown or expired authorization code');
      }
      if (body.redirect_uri !== undefined && body.redirect_uri !== granted.redirectUri) refuse('InvalidGrant', 'redirect_uri does not match');
      if (sha256(String(body.code_verifier)) !== granted.codeChallenge) refuse('InvalidGrant', 'code_verifier does not match the challenge');
      return this.issueTokens(body.client_id, granted.resource);
    }
    if (body.grant_type === 'refresh_token') {
      const key = sha256(String(body.refresh_token));
      const granted = unexpired(this.tokens.refresh[key]);
      if (!granted || granted.clientId !== body.client_id || granted.resource !== route.mcpUrl.href) {
        refuse('InvalidGrant', 'Unknown or expired refresh token');
      }
      delete this.tokens.refresh[key];
      return this.issueTokens(granted.clientId, granted.resource);
    }
    return refuse('UnsupportedGrantType', 'grant_type must be authorization_code or refresh_token');
  }

  issueTokens(clientId, resource) {
    const access = newSecret();
    const refresh = newSecret();
    this.tokens.access[sha256(access)] = { clientId, resource, expiresAt: now() + ACCESS_SECONDS };
    this.tokens.refresh[sha256(refresh)] = { clientId, resource, expiresAt: now() + REFRESH_SECONDS };
    this.saveTokens();
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, refresh_token: refresh };
  }

  saveTokens() {
    for (const kept of Object.values(this.tokens)) {
      for (const [key, entry] of Object.entries(kept)) if (!unexpired(entry)) delete kept[key];
    }
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(TOKENS_FILE, JSON.stringify(this.tokens, null, 2), { mode: 0o600 });
  }

  // For requireBearerAuth, which also checks that the token is for the route asked.
  async verifyAccessToken(accessToken) {
    const granted = unexpired(this.tokens.access[sha256(accessToken)]);
    if (!granted) refuse('InvalidToken', 'Unknown or expired access token');
    return { token: accessToken, clientId: granted.clientId, scopes: [], expiresAt: granted.expiresAt, resource: new URL(granted.resource) };
  }
}

const unexpired = (entry) => (entry && entry.expiresAt > now() ? entry : undefined);

// Keeps an entry for some seconds, and drops the ones whose time is over.
function keep(map, key, entry, seconds) {
  for (const [old, { expiresAt }] of map) if (expiresAt <= now()) map.delete(old);
  map.set(key, { ...entry, expiresAt: now() + seconds });
}

// A client says which server it wants a token for (RFC 8707). One that does not
// say gets one for the address it asked.
const namesResource = (named, resource) => named === undefined || (URL.canParse(named) && new URL(named).href === resource);

// Every reply names who issued it (RFC 9207), as the metadata promises.
function returnAddress({ redirectUri, state, issuer }, reply) {
  const target = new URL(redirectUri);
  for (const [name, value] of Object.entries({ ...reply, state, iss: issuer })) if (value !== undefined) target.searchParams.set(name, value);
  return target.href;
}

function showSignInPage(res, id, { client, redirectUri }, wrong = false) {
  const name = escapeHtml(client.client_name);
  const target = new URL(redirectUri);
  const returnsTo = isLoopback(target)
    ? `It returns to a program on the computer you are using now (<strong>${escapeHtml(target.hostname)}</strong>).
Any program there could ask in the name of ${name}, so allow this only if you have just started it yourself.`
    : `It returns to <strong>${escapeHtml(target.hostname)}</strong>.`;
  res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in to the YouTube connector</title>
<style>body{font:16px system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem}
input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin-top:.5rem}.wrong{color:#b00}</style></head>
<body><h1>YouTube connector</h1>
<p>${name} wants to use the YouTube tools on your computer.</p>
<p>${returnsTo}</p>
${wrong ? '<p class="wrong">That passphrase is wrong.</p>' : ''}
<form method="post" action="/sign-in">
<input type="hidden" name="id" value="${escapeHtml(id)}">
<label>Passphrase <input type="password" name="passphrase" autocomplete="current-password" autofocus required></label>
<button type="submit">Allow</button>
</form></body></html>
`);
}
