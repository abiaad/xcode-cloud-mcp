// The Vercel entry point, with fake configuration: routing through ?path= and auth on /mcp.
import assert from 'node:assert/strict';
import { test } from 'node:test';

Object.assign(process.env, {
  AUTH_SECRET: 'x'.repeat(48),
  GITHUB_CLIENT_ID: 'gh-client',
  GITHUB_CLIENT_SECRET: 'gh-secret',
  ALLOWED_GITHUB_ID: '4242',
  PUBLIC_URL: 'https://xcc.example.vercel.app',
});
const { GET, POST, DELETE } = await import('../api/server.mjs');

test('Vercel entry routes by ?path= and protects /mcp', async () => {
  assert.equal(GET, POST);
  assert.equal(GET, DELETE);
  const meta = await GET(new Request('https://xcc.example.vercel.app/api/server?path=/.well-known/oauth-protected-resource/mcp'));
  assert.equal((await meta.json()).resource, 'https://xcc.example.vercel.app/mcp');
  for (const method of ['GET', 'POST', 'DELETE']) {
    const res = await POST(new Request('https://xcc.example.vercel.app/api/server?path=/mcp', { method, body: method === 'GET' ? undefined : '{}' }));
    assert.equal(res.status, 401, method);
  }
  // A path without the leading slash is normalized, and unknown paths are 404.
  assert.equal((await GET(new Request('https://xcc.example.vercel.app/api/server?path=mcp'))).status, 401);
  assert.equal((await GET(new Request('https://xcc.example.vercel.app/api/server?path=/src/asc.mjs'))).status, 404);
});
