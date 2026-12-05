import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { test } from 'node:test';
import { AscClient, loadConfig, makeToken } from '../src/asc.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const config = { keyId: 'KEY123', issuerId: 'issuer-uuid', key: privateKey };

test('token is a valid ES256 JWT for App Store Connect', () => {
  const { token, exp } = makeToken(config, 1_000_000);
  const [h, p, s] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEY123', typ: 'JWT' });
  assert.deepEqual(JSON.parse(Buffer.from(p, 'base64url')), { iss: 'issuer-uuid', iat: 1_000_000, exp: 1_000_900, aud: 'appstoreconnect-v1' });
  assert.equal(exp, 1_000_900);
  const sig = Buffer.from(s, 'base64url');
  assert.equal(sig.length, 64, 'JOSE ES256 signature is raw r||s, 64 bytes');
  assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig));
});

test('loadConfig reports every missing variable', () => {
  assert.throws(() => loadConfig({}), /ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY_PATH/);
  assert.equal(loadConfig({ ASC_KEY_ID: 'K', ASC_ISSUER_ID: 'I', ASC_PRIVATE_KEY: pem }).keyId, 'K');
});

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const r = responses.shift();
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: r.headers });
  };
  fn.calls = calls;
  return fn;
}

test('requests carry the bearer token and encode array params', async () => {
  const fetch = fakeFetch([{ body: { data: [] } }]);
  const client = new AscClient({ config: () => config, fetch });
  await client.get('/v1/ciProducts', { include: ['a', 'b'], limit: 5, skip: undefined });
  const { url, init } = fetch.calls[0];
  assert.equal(url, 'https://api.appstoreconnect.apple.com/v1/ciProducts?include=a%2Cb&limit=5');
  assert.match(init.headers.Authorization, /^Bearer ey/);
  assert.equal(init.redirect, 'error');
});

test('pagination follows next links but never leaves the API origin', async () => {
  const fetch = fakeFetch([
    { body: { data: [{ id: '1' }], links: { next: 'https://api.appstoreconnect.apple.com/v1/x?cursor=2' } } },
    { body: { data: [{ id: '2' }], links: { next: 'https://evil.example.com/steal' } } },
  ]);
  const client = new AscClient({ config: () => config, fetch });
  await assert.rejects(client.getAll('/v1/x'), /Refusing to call https:\/\/evil\.example\.com/);
  assert.equal(fetch.calls.length, 2);
});

test('errors are readable and 429 is retried for GET', async () => {
  const fetch = fakeFetch([
    { status: 429, headers: { 'retry-after': '1' } },
    { status: 403, body: { errors: [{ title: 'Forbidden', detail: 'nope' }] } },
  ]);
  const client = new AscClient({ config: () => config, fetch, sleep: async () => {} });
  await assert.rejects(client.get('/v1/ciProducts'), /403 \(the API key role.*Forbidden: nope/);
  assert.equal(fetch.calls.length, 2);
});

test('POST is never retried', async () => {
  const fetch = fakeFetch([{ status: 500 }]);
  const client = new AscClient({ config: () => config, fetch, sleep: async () => {} });
  await assert.rejects(client.request('POST', '/v1/ciBuildRuns', { body: {} }), /500/);
  assert.equal(fetch.calls.length, 1);
});
