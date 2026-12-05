// App Store Connect API client: ES256 JWT auth + JSON:API requests.
// Only talks to https://api.appstoreconnect.apple.com. No dependencies.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

export const API_ORIGIN = 'https://api.appstoreconnect.apple.com';
const TOKEN_TTL_S = 15 * 60; // Apple allows at most 20 minutes.

const b64u = (b) => Buffer.from(b).toString('base64url');
const expandHome = (p) => (p.startsWith('~/') ? homedir() + p.slice(1) : p);

/** Reads credentials from the environment. Throws a readable error if something is missing. */
export function loadConfig(env = process.env) {
  const keyId = env.ASC_KEY_ID?.trim();
  const issuerId = env.ASC_ISSUER_ID?.trim();
  // Hosting dashboards sometimes store multi-line values with literal "\n".
  let pem = env.ASC_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (!pem && env.ASC_PRIVATE_KEY_PATH) pem = readFileSync(expandHome(env.ASC_PRIVATE_KEY_PATH.trim()), 'utf8');
  const missing = [];
  if (!keyId) missing.push('ASC_KEY_ID');
  if (!issuerId) missing.push('ASC_ISSUER_ID');
  if (!pem) missing.push('ASC_PRIVATE_KEY_PATH (or ASC_PRIVATE_KEY)');
  if (missing.length) throw new Error(`Missing configuration: ${missing.join(', ')}. See README.`);
  return { keyId, issuerId, key: createPrivateKey(pem) };
}

/** Builds a signed App Store Connect token (ES256, raw r||s signature as JOSE requires). */
export function makeToken({ keyId, issuerId, key }, now = Math.floor(Date.now() / 1000)) {
  const header = b64u(JSON.stringify({ alg: 'ES256', kid: keyId, typ: 'JWT' }));
  const payload = b64u(JSON.stringify({ iss: issuerId, iat: now, exp: now + TOKEN_TTL_S, aud: 'appstoreconnect-v1' }));
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key, dsaEncoding: 'ieee-p1363' });
  return { token: `${header}.${payload}.${b64u(signature)}`, exp: now + TOKEN_TTL_S };
}

export class AscClient {
  /** @param {{config: () => object, fetch?: typeof fetch, sleep?: (ms:number)=>Promise<void>}} opts */
  constructor({ config, fetch: fetchImpl = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    this.getConfig = config;
    this.fetch = fetchImpl;
    this.sleep = sleep;
    this.cached = null;
  }

  token() {
    const now = Math.floor(Date.now() / 1000);
    if (!this.cached || this.cached.exp - now < 60) {
      this.config ??= this.getConfig();
      this.cached = makeToken(this.config, now);
    }
    return this.cached.token;
  }

  buildUrl(path, query) {
    const url = new URL(path, API_ORIGIN);
    if (url.origin !== API_ORIGIN) throw new Error(`Refusing to call ${url.origin}: only ${API_ORIGIN} is allowed.`);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null) continue;
      url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    return url;
  }

  async request(method, path, { query, body } = {}) {
    const url = this.buildUrl(path, query);
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token()}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 2 && method === 'GET') {
        const wait = Number(res.headers.get('retry-after')) || 2 ** attempt * 2;
        await this.sleep(Math.min(wait, 30) * 1000);
        continue;
      }
      const text = await res.text();
      let json;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        // e.g. an HTML error page from a proxy: report the status, not the body.
        throw new Error(`App Store Connect API ${res.status}: the response is not JSON.`);
      }
      if (!res.ok) throw new Error(describeError(res.status, json));
      return json;
    }
  }

  get(path, query) {
    return this.request('GET', path, { query });
  }

  /** GET a collection and follow `links.next` until `max` items. Returns { data, included }. */
  async getAll(path, query, max = 200) {
    const data = [];
    const included = [];
    let page = await this.get(path, { limit: Math.min(max, 200), ...query });
    for (;;) {
      data.push(...(page.data ?? []));
      included.push(...(page.included ?? []));
      const next = page.links?.next;
      // An empty page with a next link would loop forever.
      if (!next || !page.data?.length || data.length >= max) break;
      page = await this.get(next); // buildUrl rejects any origin other than the API's.
    }
    return { data: data.slice(0, max), included };
  }
}

function describeError(status, json) {
  const details = (json.errors ?? []).map((e) => [e.title, e.detail].filter(Boolean).join(': ')).join(' | ');
  const hint =
    status === 401 ? ' (check ASC_KEY_ID, ASC_ISSUER_ID and the .p8 key; the key may have been revoked)'
    : status === 403 ? ' (the API key role does not allow this; use a key with the Developer or App Manager role)'
    : status === 404 ? ' (unknown id, or not visible to this key)'
    : '';
  return `App Store Connect API ${status}${hint}${details ? ` — ${details}` : ''}`;
}
