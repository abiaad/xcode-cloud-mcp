// Input validation and resource limits: arguments from the model, and data from Apple or the download host.
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { AscClient } from '../src/asc.mjs';
import { checkArgs, createHandler } from '../src/mcp.mjs';
import { tools } from '../src/tools.mjs';
import { readZip } from '../src/zip.mjs';
import { makeZip } from './helpers.mjs';

const schemaOf = (name) => tools.find((t) => t.name === name).inputSchema;
const callTool = async (handle, name, args) => (await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result;

test('tool arguments are checked against the schema', () => {
  const wait = schemaOf('wait_for_build');
  // A string or out-of-range timeout used to give a NaN deadline (endless polling) or a ~1 ms poll interval.
  assert.match(checkArgs(wait, { build_id: 'r1', timeout_minutes: 'abc' }), /Invalid timeout_minutes/);
  assert.match(checkArgs(wait, { build_id: 'r1', poll_seconds: 0 }), /between 10 and 300/);
  assert.match(checkArgs(wait, { build_id: 'r1', timeout_minutes: Infinity }), /Invalid timeout_minutes/);
  assert.match(checkArgs(schemaOf('read_build_logs'), { build_id: 'r1', max_lines: 1e9 }), /between 10 and 1000/);
  assert.match(checkArgs(schemaOf('read_build_logs'), { build_id: 'r1', pattern: 'a'.repeat(201) }), /at most 200/);
  assert.match(checkArgs(schemaOf('get_build'), { build_id: 42 }), /Invalid build_id/);
  assert.match(checkArgs(schemaOf('get_build'), { build_id: ['a', 'b'] }), /Invalid build_id/);
  assert.match(checkArgs(schemaOf('get_build'), { build_id: 'a/../b' }), /Invalid build_id/);
  assert.match(checkArgs(schemaOf('get_build'), null), /must be an object/);
  assert.match(checkArgs(schemaOf('get_build'), {}), /Missing argument: build_id/);
  assert.match(checkArgs(schemaOf('start_build'), { workflow: 'W', pull_request: '12' }), /Invalid pull_request/);
  assert.match(checkArgs(schemaOf('start_build'), { workflow: 'x'.repeat(1001) }), /at most 1000/);
  // Unknown arguments and nulls are dropped.
  assert.deepEqual(checkArgs(wait, { build_id: 'r1', poll_seconds: null, extra: 'x' }), { build_id: 'r1' });
});

test('tools/call reports bad arguments as tool errors without calling the API', async () => {
  const calls = [];
  const handle = createHandler({ tools, ctx: { client: { get: async (p) => calls.push(p) } } });
  const r = await callTool(handle, 'wait_for_build', { build_id: 'r1', timeout_minutes: 'abc' });
  assert.equal(r.isError, true);
  assert.equal(calls.length, 0);
});

// ----- downloads -----

const artifactClient = (attrs) => ({ get: async () => ({ data: { attributes: { downloadUrl: 'https://dl.example.apple.com/a?sig=1', ...attrs } } }) });

test('download_artifact stops when the host sends more than the limit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcc-'));
  // Apple announces 1 MB, the host streams 3 MB.
  const fetchFile = async () => new Response(new ReadableStream({
    start(c) { for (let i = 0; i < 3; i++) c.enqueue(new Uint8Array(1e6)); c.close(); },
  }));
  const handle = createHandler({ tools, ctx: { client: artifactClient({ fileName: 'a.zip', fileSize: 1e6 }), downloadDir: dir, fetchFile, maxDownloadMB: 2 } });
  const r = await callTool(handle, 'download_artifact', { artifact_id: 'art1' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /exceeded the 2 MB limit/);
});

test('download_artifact refuses an announced oversize body and odd file names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcc-'));
  const big = async () => new Response('x', { headers: { 'Content-Length': String(5e6) } });
  const h1 = createHandler({ tools, ctx: { client: artifactClient({ fileSize: 10 }), downloadDir: dir, fetchFile: big, maxDownloadMB: 2 } });
  assert.match((await callTool(h1, 'download_artifact', { artifact_id: 'a1' })).content[0].text, /above the 2 MB limit/);

  const ok = async () => new Response('zip');
  const h2 = createHandler({ tools, ctx: { client: artifactClient({ fileName: '..' }), downloadDir: dir, fetchFile: ok, maxDownloadMB: 2 } });
  const r = JSON.parse((await callTool(h2, 'download_artifact', { artifact_id: 'a2' })).content[0].text);
  assert.equal(r.path, join(dir, 'a2', 'a2.zip'));
  assert.deepEqual(await readdir(join(dir, 'a2')), ['a2.zip']);
});

// ----- log bundles -----

function logsHandle(zip, fetchFile = async () => new Response(zip)) {
  const client = {
    async getAll(path) {
      if (path.endsWith('/actions')) return { data: [{ id: 'a1', attributes: { name: 'Build' } }] };
      return { data: [{ id: 'z1', attributes: { fileType: 'LOG_BUNDLE', fileSize: zip.length, downloadUrl: 'https://dl.example.apple.com/l.zip' } }] };
    },
  };
  return createHandler({ tools, ctx: { client, fetchFile, maxDownloadMB: 200, remote: true } });
}

test('read_build_logs bounds the total text it inflates (zip bomb)', async () => {
  // 7 entries of 45 MB of zeros: a few hundred KB compressed, 315 MB uncompressed.
  const files = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`f${i}.log`, Buffer.alloc(45e6)]));
  const r = await callTool(logsHandle(makeZip(files)), 'read_build_logs', { build_id: 'r1', pattern: 'never-matches' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /larger than 300 MB uncompressed/);
});

test('read_build_logs refuses a redirect to plain http', async () => {
  const zip = makeZip({ 'a.log': 'error: x' });
  const fetchFile = async () => { const res = new Response(zip); Object.defineProperty(res, 'url', { value: 'http://169.254.169.254/x' }); return res; };
  const r = await callTool(logsHandle(zip, fetchFile), 'read_build_logs', { build_id: 'r1' });
  assert.match(r.content[0].text, /redirected away from https/);
});

test('read_build_logs lists at most 200 files', async () => {
  const files = Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`f${i}.log`, 'ok']));
  const out = JSON.parse((await callTool(logsHandle(makeZip(files)), 'read_build_logs', { build_id: 'r1' })).content[0].text);
  assert.equal(out.files.length, 200);
  assert.equal(out.moreFiles, 50);
});

test('a stored zip entry cannot claim a smaller size than its data', () => {
  const zip = makeZip({ 'a.log': 'hello world' }, { stored: true });
  assert.equal(readZip(zip)[0].read().toString(), 'hello world');
  const cd = zip.readUInt32LE(zip.length - 22 + 16);
  zip.writeUInt32LE(1, cd + 24); // uncompressed size in the central directory
  assert.throws(() => readZip(zip)[0].read(), /Corrupt stored entry/);
});

// ----- App Store Connect client -----

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const config = { keyId: 'K', issuerId: 'I', key: privateKey };

test('pagination stops on an empty page that still has a next link', async () => {
  let calls = 0;
  const fetch = async () => { calls++; return Response.json({ data: [], links: { next: 'https://api.appstoreconnect.apple.com/v1/x?cursor=same' } }); };
  const client = new AscClient({ config: () => config, fetch });
  assert.deepEqual((await client.getAll('/v1/x')).data, []);
  assert.equal(calls, 1);
});

test('a non-JSON answer gives a short error without its body', async () => {
  const fetch = async () => new Response('<html>secret-looking page</html>', { status: 502 });
  const client = new AscClient({ config: () => config, fetch, sleep: async () => {} });
  await assert.rejects(client.request('POST', '/v1/ciBuildRuns', { body: {} }), (err) => {
    assert.equal(err.message, 'App Store Connect API 502: the response is not JSON.');
    return true;
  });
});
