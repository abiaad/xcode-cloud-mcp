// Hosted mode: MCP over Streamable HTTP (POST /mcp, JSON responses) behind OAuth 2.1.
// The server is its own authorization server and delegates the login to GitHub: only the GitHub account whose numeric
// user id is ALLOWED_GITHUB_ID gets a token (ids never change; logins can be renamed and then taken by someone else).
// Stateless: clients, codes and tokens are AES-256-GCM sealed blobs keyed from AUTH_SECRET, or a key derived from the
// GitHub client secret and the Apple key when AUTH_SECRET is not set. Rotating any of them revokes everything.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;
const CODE_TTL = 5 * 60;
const LOGIN_TTL = 10 * 60;
// Redirect URIs a client may register: Claude's OAuth callback, and loopback for local clients such as Claude Code.
const ALLOWED_REDIRECT = [
  /^https:\/\/claude\.ai\/api\/mcp\/auth_callback$/,
  /^https:\/\/claude\.com\/api\/mcp\/auth_callback$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/[^\s]*$/,
];

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/; // base64url of a SHA-256 digest
const CONSENT_COOKIE = '__Host-xcc_consent';

const b64u = (b) => Buffer.from(b).toString('base64url');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const cookie = (request, name) =>
  (request.headers.get('cookie') ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

export function sealer(secret) {
  if (!secret || secret.length < 32) throw new Error('AUTH_SECRET must be at least 32 characters (or set GITHUB_CLIENT_SECRET and ASC_PRIVATE_KEY to derive it).');
  const key = (purpose) => Buffer.from(hkdfSync('sha256', secret, 'xcode-cloud-mcp', purpose, 32));
  return {
    seal(purpose, payload) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key(purpose), iv);
      const body = Buffer.concat([c.update(JSON.stringify(payload)), c.final()]);
      return b64u(Buffer.concat([iv, c.getAuthTag(), body]));
    },
    /** Returns the payload, or null if forged, from another purpose, or expired. */
    open(purpose, token, now = Date.now() / 1000) {
      try {
        const raw = Buffer.from(String(token), 'base64url');
        const d = createDecipheriv('aes-256-gcm', key(purpose), raw.subarray(0, 12));
        d.setAuthTag(raw.subarray(12, 28));
        const payload = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
        if (payload.exp && payload.exp < now) return null;
        return payload;
      } catch {
        return null;
      }
    },
  };
}

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
const oauthError = (error, description, status = 400) => json({ error, error_description: description }, status);
const redirect = (url) => new Response(null, { status: 302, headers: { Location: String(url), 'Cache-Control': 'no-store' } });
const page = (text, status) => new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/** The confirmation page shown before GitHub. It cannot be framed and posts back to this server. */
function consentPage({ consent, nonce, clientName, redirectUri }) {
  const who = clientName ? `“${esc(clientName)}”` : 'An application';
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Allow access to Xcode Cloud?</title><style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.6rem 1.2rem}</style></head>
<body><h1>Allow access to Xcode Cloud?</h1>
<p>${who} wants to read your Xcode Cloud builds and logs, and start builds if enabled. Access is sent to <b>${esc(redirectUri.origin)}</b>.</p>
<p>Only continue if you just added this connector yourself. If you followed a link from someone else, close this page.</p>
<form method="post" action="/authorize"><input type="hidden" name="consent" value="${esc(consent)}"><button type="submit">Continue with GitHub</button></form>
</body></html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // No form-action: browsers apply it to the whole redirect chain (GitHub, then the client's callback).
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Set-Cookie': `${CONSENT_COOKIE}=${nonce}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${LOGIN_TTL}`,
    },
  });
}

/**
 * @param {object} o
 * @param {(msg: object) => Promise<object|undefined>} o.handle  MCP JSON-RPC handler (createHandler)
 * @param {Record<string,string>} o.env  AUTH_SECRET, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET, ALLOWED_GITHUB_ID, PUBLIC_URL
 * @param {typeof fetch} [o.fetch]  used for GitHub calls only
 */
/**
 * Key material for sealing tokens. AUTH_SECRET if set; otherwise derived from two secrets that must exist anyway
 * (GitHub client secret + Apple private key), so the setup has one variable less. Changing either one revokes all tokens.
 */
export function authSecret(env) {
  if (env.AUTH_SECRET) return env.AUTH_SECRET;
  if (!env.GITHUB_CLIENT_SECRET || !env.ASC_PRIVATE_KEY) return undefined;
  return createHash('sha256').update(`xcode-cloud-mcp\0${env.GITHUB_CLIENT_SECRET}\0${env.ASC_PRIVATE_KEY}`).digest('base64url');
}

export function createApp({ handle, env, fetch: fetchImpl = globalThis.fetch, now = () => Math.floor(Date.now() / 1000) }) {
  const box = sealer(authSecret(env));
  // Tokens carry this id as `sub`: changing ALLOWED_GITHUB_ID revokes every token.
  const allowed = env.ALLOWED_GITHUB_ID?.trim();
  if (!/^[1-9]\d*$/.test(allowed ?? '')) throw new Error('ALLOWED_GITHUB_ID is required: the numeric GitHub user id (gh api users/<login> --jq .id).');
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) throw new Error('GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are required.');

  return async function app(request, path = new URL(request.url).pathname) {
    const url = new URL(request.url);
    const base = (env.PUBLIC_URL || url.origin).replace(/\/$/, '');
    const method = request.method;

    // ----- discovery (RFC 9728 + RFC 8414) -----
    if (path.startsWith('/.well-known/oauth-protected-resource')) {
      return json({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'] });
    }
    if (path.startsWith('/.well-known/oauth-authorization-server') || path.startsWith('/.well-known/openid-configuration')) {
      return json({
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['xcode-cloud'],
      });
    }

    // ----- dynamic client registration (RFC 7591): the client_id is the sealed registration -----
    if (path === '/register' && method === 'POST') {
      const body = (await request.json().catch(() => null)) ?? {};
      const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
      if (!uris.length || uris.length > 5 || !uris.every((u) => u.length <= 500 && ALLOWED_REDIRECT.some((re) => re.test(u)))) {
        return oauthError('invalid_redirect_uri', 'Only Claude callback and loopback redirect URIs are accepted.');
      }
      const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 100) : undefined;
      const client_id = box.seal('client', { r: uris, n: name });
      return json({
        client_id,
        client_id_issued_at: now(),
        redirect_uris: uris,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        client_name: name,
      }, 201);
    }

    // ----- authorization: check the client, ask the user to confirm, then send them to GitHub -----
    // GitHub skips its own prompt once the OAuth app is authorized, so without this page a link crafted by someone else
    // (e.g. an authorize URL from their own Claude account) would complete silently in the owner's browser.
    // The confirmation is a POST that must carry a SameSite=Strict cookie set by the page itself: a cross-site form cannot.
    if (path === '/authorize' && method === 'GET') {
      const q = url.searchParams;
      const client = box.open('client', q.get('client_id'));
      const redirectUri = q.get('redirect_uri');
      if (!client || !client.r.includes(redirectUri)) return page('Unknown client or redirect URI.', 400);
      const back = new URL(redirectUri);
      const fail = (error) => { back.searchParams.set('error', error); if (q.get('state')) back.searchParams.set('state', q.get('state')); return redirect(back); };
      if (q.get('response_type') !== 'code') return fail('unsupported_response_type');
      if (q.get('code_challenge_method') !== 'S256' || !PKCE_CHALLENGE.test(q.get('code_challenge') ?? '')) return fail('invalid_request');
      const nonce = b64u(randomBytes(16));
      const consent = box.seal('consent', {
        cid: q.get('client_id'), ru: redirectUri, st: q.get('state') ?? '', cc: q.get('code_challenge'), n: nonce, exp: now() + LOGIN_TTL,
      });
      return consentPage({ consent, nonce, clientName: client.n, redirectUri: back });
    }
    if (path === '/authorize' && method === 'POST') {
      const c = box.open('consent', new URLSearchParams(await request.text()).get('consent'), now());
      if (!c || !c.n || cookie(request, CONSENT_COOKIE) !== c.n) return page('This sign-in was not started in this browser, start again from Claude.', 400);
      const state = box.seal('login', { cid: c.cid, ru: c.ru, st: c.st, cc: c.cc, exp: now() + LOGIN_TTL });
      const gh = new URL('https://github.com/login/oauth/authorize');
      gh.searchParams.set('client_id', env.GITHUB_CLIENT_ID);
      gh.searchParams.set('redirect_uri', `${base}/github/callback`);
      gh.searchParams.set('state', state);
      gh.searchParams.set('allow_signup', 'false');
      const res = redirect(gh);
      res.headers.append('Set-Cookie', `${CONSENT_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`);
      return res;
    }

    // ----- GitHub callback: identify the user, keep only the allowed account, hand a code to the client -----
    if (path === '/github/callback' && method === 'GET') {
      const login = box.open('login', url.searchParams.get('state'), now());
      if (!login) return page('Login expired, start again from Claude.', 400);
      const back = new URL(login.ru);
      if (login.st) back.searchParams.set('state', login.st);
      const ghCode = url.searchParams.get('code');
      if (!ghCode) { back.searchParams.set('error', 'access_denied'); return redirect(back); }
      const tokenRes = await fetchImpl('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code: ghCode, redirect_uri: `${base}/github/callback` }),
      });
      const ghToken = (await tokenRes.json().catch(() => ({}))).access_token;
      if (!ghToken) return page('GitHub sign-in failed.', 502);
      const userRes = await fetchImpl('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/vnd.github+json', 'User-Agent': 'xcode-cloud-mcp' },
      });
      const user = userRes.ok ? await userRes.json().catch(() => ({})) : {};
      // The GitHub token is only used for this check and then dropped. Compare the immutable id, never the login.
      if (!Number.isSafeInteger(user?.id) || String(user.id) !== allowed) {
        back.searchParams.set('error', 'access_denied');
        back.searchParams.set('error_description', 'This GitHub account is not allowed.');
        return redirect(back);
      }
      back.searchParams.set('code', box.seal('code', { sub: allowed, cid: login.cid, ru: login.ru, cc: login.cc, exp: now() + CODE_TTL }));
      return redirect(back);
    }

    // ----- token endpoint -----
    if (path === '/token' && method === 'POST') {
      const form = new URLSearchParams(await request.text());
      const issue = (sub, cid) => json({
        access_token: box.seal('access', { sub, exp: now() + ACCESS_TTL }),
        token_type: 'Bearer',
        expires_in: ACCESS_TTL,
        refresh_token: box.seal('refresh', { sub, cid, exp: now() + REFRESH_TTL }),
        scope: 'xcode-cloud',
      });
      const grant = form.get('grant_type');
      if (grant === 'authorization_code') {
        const code = box.open('code', form.get('code'), now());
        if (!code) return oauthError('invalid_grant', 'Code is invalid or expired.');
        if (form.get('redirect_uri') !== code.ru) return oauthError('invalid_grant', 'redirect_uri mismatch.');
        if (form.get('client_id') && form.get('client_id') !== code.cid) return oauthError('invalid_grant', 'client_id mismatch.');
        const verifier = form.get('code_verifier') ?? '';
        if (b64u(createHash('sha256').update(verifier).digest()) !== code.cc) return oauthError('invalid_grant', 'PKCE verification failed.');
        if (code.sub !== allowed) return oauthError('invalid_grant', 'User no longer allowed.');
        return issue(code.sub, code.cid);
      }
      if (grant === 'refresh_token') {
        const r = box.open('refresh', form.get('refresh_token'), now());
        if (!r || r.sub !== allowed) return oauthError('invalid_grant', 'Refresh token is invalid or expired.');
        if (form.get('client_id') && form.get('client_id') !== r.cid) return oauthError('invalid_grant', 'client_id mismatch.');
        return issue(r.sub, r.cid);
      }
      return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
    }

    // ----- MCP endpoint -----
    if (path === '/mcp') {
      const auth = request.headers.get('authorization') ?? '';
      const token = auth.startsWith('Bearer ') ? box.open('access', auth.slice(7), now()) : null;
      if (!token || token.sub !== allowed) {
        return json({ error: 'invalid_token' }, 401, {
          'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
        });
      }
      if (method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      let msg;
      try {
        msg = await request.json();
      } catch {
        return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400);
      }
      const batch = Array.isArray(msg) ? msg : [msg];
      const replies = (await Promise.all(batch.map(handle))).filter(Boolean);
      if (!replies.length) return new Response(null, { status: 202 });
      return json(Array.isArray(msg) ? replies : replies[0]);
    }

    if (path === '/' && method === 'GET') return page('xcode-cloud-mcp: add this server in Claude as a custom connector with the URL ending in /mcp.', 200);
    return page('Not found', 404);
  };
}
