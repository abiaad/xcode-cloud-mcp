import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHandler } from '../src/mcp.mjs';
import { tools } from '../src/tools.mjs';
import { readZip } from '../src/zip.mjs';
import { makeZip } from './helpers.mjs';

const xcodebuildLog = [
  'CompileSwift normal arm64 Home.swift',
  "Home.swift:12:5: error: cannot find 'Foo' in scope",
  'note: something harmless',
  '** BUILD FAILED **',
].join('\n');

test('readZip reads deflated entries', () => {
  const entries = readZip(makeZip({ 'logs/xcodebuild.log': xcodebuildLog, 'logs/': '' }));
  assert.deepEqual(entries.map((e) => e.name), ['logs/xcodebuild.log', 'logs/']);
  assert.equal(entries[0].read().toString(), xcodebuildLog);
  assert.throws(() => readZip(Buffer.from('nope')), /Not a zip/);
});

function setup() {
  const zip = makeZip({ 'xcodebuild-build.log': xcodebuildLog, 'ci_post_clone.log': 'clone ok\nall good', 'image.png': 'error binary' });
  const client = {
    async getAll(path) {
      if (path === '/v1/ciBuildRuns/r1/actions') return { data: [{ id: 'a1', attributes: { name: 'Build - iOS' } }, { id: 'a2', attributes: { name: 'Test - iOS' } }] };
      if (path === '/v1/ciBuildActions/a1/artifacts') return { data: [{ id: 'z1', attributes: { fileType: 'LOG_BUNDLE', fileSize: zip.length, downloadUrl: 'https://cdn.apple.com/logs.zip?sig=1' } }, { id: 'z2', attributes: { fileType: 'ARCHIVE' } }] };
      if (path === '/v1/ciBuildActions/a2/artifacts') return { data: [] };
      throw new Error(`unexpected ${path}`);
    },
  };
  const downloads = [];
  const fetchFile = async (url, init) => { downloads.push({ url: String(url), init }); return new Response(zip); };
  const handle = createHandler({ tools, ctx: { client, fetchFile, maxDownloadMB: 200, remote: true } });
  const call = async (args) => {
    const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_build_logs', arguments: args } });
    return JSON.parse(res.result.content[0].text);
  };
  return { call, downloads, handle };
}

test('read_build_logs returns error lines from the log bundle', async () => {
  const { call, downloads } = setup();
  const out = await call({ build_id: 'r1' });
  assert.deepEqual(out.lines, [
    "Build - iOS/xcodebuild-build.log:2: Home.swift:12:5: error: cannot find 'Foo' in scope",
    'Build - iOS/xcodebuild-build.log:4: ** BUILD FAILED **',
  ]);
  assert.deepEqual(out.files.map((f) => f.file), ['Build - iOS/xcodebuild-build.log', 'Build - iOS/ci_post_clone.log']);
  assert.equal(downloads.length, 1, 'only the LOG_BUNDLE is downloaded');
  assert.equal(downloads[0].init.headers, undefined, 'no credentials on the pre-signed URL');
});

test('read_build_logs can return the tail of one file, or match a custom pattern', async () => {
  const { call } = setup();
  const tail = await call({ build_id: 'r1', file: 'post_clone', max_lines: 10 });
  assert.deepEqual(tail.tail, { file: 'Build - iOS/ci_post_clone.log', lines: ['clone ok', 'all good'] });
  assert.equal(tail.lines, undefined);
  const custom = await call({ build_id: 'r1', pattern: 'compileswift' });
  assert.deepEqual(custom.lines, ['Build - iOS/xcodebuild-build.log:1: CompileSwift normal arm64 Home.swift']);
});

test('hosted mode hides download_artifact', async () => {
  const { handle } = setup();
  const list = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes('read_build_logs'));
  assert.ok(!names.includes('download_artifact'));
});
