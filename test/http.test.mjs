import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createApp, sealer } from '../src/http.mjs';
import { createHandler } from '../src/mcp.mjs';
import { tools } from '../src/tools.mjs';

const BASE = 'https://xcc.example.vercel.app';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const env = {
  AUTH_SECRET: 'x'.repeat(48),
  GITHUB_CLIENT_ID: 'gh-client',
  GITHUB_CLIENT_SECRET: 'gh-secret',
  ALLOWED_GITHUB_ID: '4242',
  PUBLIC_URL: BASE,
};

function makeApp({ githubUser = { login: 'abiaad', id: 4242 }, clock = { t: 1_000_000 } } = {}) {
  const ghCalls = [];
  const fetch = async (url, init) => {
    ghCalls.push({ url: String(url), init });
    if (String(url) === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gho_test' });
    if (String(url) === 'https://api.github.com/user') return Response.json(githubUser);
    throw new Error(`unexpected ${url}`);
  };
  const handle = createHandler({ tools, ctx: { client: {}, remote: true } });
  const app = createApp({ handle, env, fetch, now: () => clock.t });
  return { app, ghCalls, clock };
}

const req = (path, init) => new Request(BASE + path, init);
const form = (o) => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });

const CHALLENGE = createHash('sha256').update('v').digest('base64url');

/** GET /authorize: returns the consent blob from the page and the cookie the page sets. */
async function consentStep(app, params) {
  const res = await app(req(`/authorize?${new URLSearchParams({ response_type: 'code', code_challenge_method: 'S256', state: 'claude-state', ...params })}`));
  assert.equal(res.status, 200);
  const html = await res.text();
  return { res, html, consent: html.match(/name="consent" value="([^"]+)"/)[1], cookie: res.headers.get('set-cookie').split(';')[0] };
}

/** Runs the whole OAuth dance like Claude does. Returns the token response (or the final redirect on refusal). */
async function login(app, { redirectUri = CALLBACK } = {}) {
  const reg = await app(req('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [redirectUri], client_name: 'Claude' }) }));
  assert.equal(reg.status, 201);
  const { client_id } = await reg.json();

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const { consent, cookie } = await consentStep(app, { client_id, redirect_uri: redirectUri, code_challenge: challenge });
  const auth = await app(req('/authorize', { ...form({ consent }), headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie } }));
  assert.equal(auth.status, 302);
  const gh = new URL(auth.headers.get('location'));
  assert.equal(gh.origin + gh.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(gh.searchParams.get('redirect_uri'), `${BASE}/github/callback`);

  const cb = await app(req(`/github/callback?${new URLSearchParams({ code: 'gh-code', state: gh.searchParams.get('state') })}`));
  assert.equal(cb.status, 302);
  const back = new URL(cb.headers.get('location'));
  assert.equal(back.origin + back.pathname, redirectUri);
  assert.equal(back.searchParams.get('state'), 'claude-state');
  if (back.searchParams.get('error')) return { refused: back };

  const tok = await app(req('/token', form({ grant_type: 'authorization_code', code: back.searchParams.get('code'), redirect_uri: redirectUri, client_id, code_verifier: verifier })));
  return { status: tok.status, body: await tok.json(), client_id, code: back.searchParams.get('code'), verifier };
}

const mcp = (app, token, body) => app(req('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));

test('discovery documents point to this server', async () => {
  const { app } = makeApp();
  const pr = await (await app(req('/.well-known/oauth-protected-resource/mcp'))).json();
  assert.deepEqual(pr.authorization_servers, [BASE]);
  assert.equal(pr.resource, `${BASE}/mcp`);
  const as = await (await app(req('/.well-known/oauth-authorization-server'))).json();
  assert.equal(as.token_endpoint, `${BASE}/token`);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
});

test('MCP without a token answers 401 with the resource metadata', async () => {
  const { app } = makeApp();
  const res = await app(req('/mcp', { method: 'POST', body: '{}' }));
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate'), /resource_metadata="https:\/\/xcc\.example\.vercel\.app\/\.well-known\/oauth-protected-resource"/);
  const forged = await mcp(app, 'not-a-token', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(forged.status, 401);
});

test('full OAuth flow for the allowed GitHub account, then MCP calls work', async () => {
  const { app, ghCalls } = makeApp();
  const { status, body } = await login(app);
  assert.equal(status, 200);
  assert.equal(body.token_type, 'Bearer');
  assert.equal(body.expires_in, 3600);
  assert.equal(ghCalls[0].init.method, 'POST');
  assert.match(ghCalls[0].init.body, /"client_secret":"gh-secret"/);

  const init = await mcp(app, body.access_token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(init.status, 200);
  assert.equal((await init.json()).result.serverInfo.name, 'xcode-cloud-mcp');
  const notif = await mcp(app, body.access_token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif.status, 202);
  const get = await app(req('/mcp', { headers: { Authorization: `Bearer ${body.access_token}` } }));
  assert.equal(get.status, 405);
});

test('another GitHub account is refused', async () => {
  const { app } = makeApp({ githubUser: { login: 'someone-else', id: 99 } });
  const { refused } = await login(app);
  assert.equal(refused.searchParams.get('error'), 'access_denied');
});

test('identity is the numeric GitHub id, not the login', async () => {
  // Someone who registers the allowed login after a rename has a different id: refused.
  const squatter = await login(makeApp({ githubUser: { login: 'abiaad', id: 99 } }).app);
  assert.equal(squatter.refused.searchParams.get('error'), 'access_denied');
  // The owner keeps access after renaming the account.
  const renamed = await login(makeApp({ githubUser: { login: 'new-name', id: 4242 } }).app);
  assert.equal(renamed.status, 200);
  // A string id or a missing id is never accepted.
  for (const githubUser of [{ login: 'abiaad', id: '4242' }, { login: 'abiaad' }]) {
    assert.equal((await login(makeApp({ githubUser }).app)).refused.searchParams.get('error'), 'access_denied');
  }
});

test('PKCE, redirect_uri and code expiry are enforced', async () => {
  const clock = { t: 1_000_000 };
  const { app } = makeApp({ clock });
  const first = await login(app);
  const { client_id } = first;

  // Replay with a wrong verifier must fail. Build a fresh code through the flow and tamper with it.
  const box = sealer(env.AUTH_SECRET);
  const code = box.seal('code', { sub: '4242', cid: client_id, ru: CALLBACK, cc: 'expected-challenge', exp: clock.t + 300 });
  const bad = await app(req('/token', form({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: 'wrong' })));
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error_description, /PKCE/);

  const wrongRedirect = await app(req('/token', form({ grant_type: 'authorization_code', code, redirect_uri: 'https://evil.example/cb', code_verifier: 'x' })));
  assert.match((await wrongRedirect.json()).error_description, /redirect_uri/);

  clock.t += 301;
  const expired = await app(req('/token', form({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, code_verifier: 'x' })));
  assert.match((await expired.json()).error_description, /expired/);
});

test('tokens cannot be used for another purpose, and expire', async () => {
  const clock = { t: 1_000_000 };
  const { app } = makeApp({ clock });
  const { body } = await login(app);
  // A refresh token is not an access token.
  assert.equal((await mcp(app, body.refresh_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  clock.t += 3601;
  assert.equal((await mcp(app, body.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  const refreshed = await app(req('/token', form({ grant_type: 'refresh_token', refresh_token: body.refresh_token })));
  const fresh = await refreshed.json();
  assert.equal(refreshed.status, 200);
  assert.equal((await mcp(app, fresh.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
});

test('changing ALLOWED_GITHUB_ID revokes existing tokens', async () => {
  const { app } = makeApp();
  const { body } = await login(app);
  const other = createApp({ handle: createHandler({ tools, ctx: { client: {} } }), env: { ...env, ALLOWED_GITHUB_ID: '5555' } });
  assert.equal((await mcp(other, body.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  const r = await other(req('/token', form({ grant_type: 'refresh_token', refresh_token: body.refresh_token })));
  assert.equal(r.status, 400);
});

test('only Claude and loopback redirect URIs can register', async () => {
  const { app } = makeApp();
  const evil = await app(req('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'] }) }));
  assert.equal(evil.status, 400);
  const local = await app(req('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['http://localhost:51234/callback'] }) }));
  assert.equal(local.status, 201);
  // A client_id sealed for other redirect URIs cannot be used with a different one.
  const { client_id } = await local.json();
  const auth = await app(req(`/authorize?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: CALLBACK, code_challenge: 'c', code_challenge_method: 'S256' })}`));
  assert.equal(auth.status, 400);
});

test('AUTH_SECRET can be derived from the GitHub secret and the Apple key', async () => {
  const { AUTH_SECRET, ...rest } = env;
  const derivedEnv = { ...rest, ASC_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----' };
  const fetch = async (url) => (String(url).includes('access_token') ? Response.json({ access_token: 't' }) : Response.json({ login: 'abiaad', id: 4242 }));
  const app = createApp({ handle: createHandler({ tools, ctx: { client: {} } }), env: derivedEnv, fetch });
  const { status, body } = await login(app);
  assert.equal(status, 200);
  assert.equal((await mcp(app, body.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 200);
  // Rotating the GitHub client secret revokes the tokens.
  const rotated = createApp({ handle: createHandler({ tools, ctx: { client: {} } }), env: { ...derivedEnv, GITHUB_CLIENT_SECRET: 'new' }, fetch });
  assert.equal((await mcp(rotated, body.access_token, { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
});

test('configuration errors are explicit', () => {
  assert.throws(() => createApp({ handle: () => {}, env: { ...env, AUTH_SECRET: 'short' } }), /AUTH_SECRET/);
  assert.throws(() => createApp({ handle: () => {}, env: { ...env, ALLOWED_GITHUB_ID: '' } }), /ALLOWED_GITHUB_ID/);
  assert.throws(() => createApp({ handle: () => {}, env: { ...env, ALLOWED_GITHUB_ID: 'abiaad' } }), /numeric/);
});

test('authorization needs a confirmation from the same browser', async () => {
  const { app } = makeApp();
  const reg = await app(req('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [CALLBACK], client_name: '<script>x</script>' }) }));
  const { client_id } = await reg.json();
  const { res, html, consent, cookie } = await consentStep(app, { client_id, redirect_uri: CALLBACK, code_challenge: CHALLENGE });
  assert.match(res.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(res.headers.get('set-cookie'), /^__Host-xcc_consent=[\w-]+; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  assert.ok(!html.includes('<script>'), 'client name is escaped');
  assert.match(html, /https:\/\/claude\.ai/);

  const post = (headers, body = { consent }) => app(req('/authorize', { ...form(body), headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers } }));
  // A cross-site form post carries no SameSite=Strict cookie.
  assert.equal((await post({})).status, 400);
  // A cookie from another sign-in (e.g. the attacker's own) does not match.
  const other = await consentStep(app, { client_id, redirect_uri: CALLBACK, code_challenge: CHALLENGE });
  assert.equal((await post({ Cookie: other.cookie })).status, 400);
  assert.equal((await post({ Cookie: cookie }, { consent: 'forged' })).status, 400);
  const ok = await post({ Cookie: cookie });
  assert.equal(ok.status, 302);
  assert.match(ok.headers.get('location'), /^https:\/\/github\.com\/login\/oauth\/authorize\?/);
  assert.match(ok.headers.get('set-cookie'), /Max-Age=0/);
});

test('authorize rejects a malformed PKCE challenge', async () => {
  const { app } = makeApp();
  const { client_id } = await (await app(req('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [CALLBACK] }) }))).json();
  const res = await app(req(`/authorize?${new URLSearchParams({ response_type: 'code', client_id, redirect_uri: CALLBACK, code_challenge: 'short', code_challenge_method: 'S256' })}`));
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get('location')).searchParams.get('error'), 'invalid_request');
});

test('registration rejects junk bodies and oversized lists', async () => {
  const { app } = makeApp();
  assert.equal((await app(req('/register', { method: 'POST', body: 'null' }))).status, 400);
  const many = Array.from({ length: 6 }, (_, i) => `http://localhost:${5000 + i}/cb`);
  assert.equal((await app(req('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: many }) }))).status, 400);
  const long = `http://localhost/${'a'.repeat(600)}`;
  assert.equal((await app(req('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [long] }) }))).status, 400);
});

test('a refresh token is bound to its client', async () => {
  const { app } = makeApp();
  const { body, client_id } = await login(app);
  const other = await app(req('/token', form({ grant_type: 'refresh_token', refresh_token: body.refresh_token, client_id: 'someone-else' })));
  assert.equal(other.status, 400);
  const same = await app(req('/token', form({ grant_type: 'refresh_token', refresh_token: body.refresh_token, client_id })));
  assert.equal(same.status, 200);
});
