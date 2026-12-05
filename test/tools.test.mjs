import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHandler } from '../src/mcp.mjs';
import { tools } from '../src/tools.mjs';

const P = '11111111-1111-1111-1111-111111111111';
const W = '22222222-2222-2222-2222-222222222222';

const run = (id, number, extra = {}) => ({
  type: 'ciBuildRuns',
  id,
  attributes: {
    number,
    executionProgress: 'COMPLETE',
    completionStatus: 'FAILED',
    startReason: 'PULL_REQUEST_UPDATE',
    startedDate: '2026-12-05T10:00:00Z',
    finishedDate: '2026-12-05T10:12:30Z',
    sourceCommit: { commitSha: 'abcdef1234567890', message: 'Fix price badge\n\nbody', author: { displayName: 'Pierre' } },
    issueCounts: { errors: 1, testFailures: 1, warnings: 3, analyzerWarnings: 0 },
    ...extra,
  },
  relationships: { workflow: { data: { type: 'ciWorkflows', id: W } }, pullRequest: { data: { type: 'scmPullRequests', id: 'pr1' } } },
});
const included = [
  { type: 'ciWorkflows', id: W, attributes: { name: 'PR tests' } },
  { type: 'scmPullRequests', id: 'pr1', attributes: { number: 42, title: 'Badges', sourceBranchName: 'feat/badges', destinationBranchName: 'main' } },
];

/** Fake client: routes "METHOD path" to fixtures and records calls. */
function fakeClient(routes) {
  const calls = [];
  const answer = (method, path, opts) => {
    calls.push({ method, path, ...opts });
    const r = routes[`${method} ${path}`];
    if (!r) throw new Error(`unexpected ${method} ${path}`);
    return typeof r === 'function' ? r(opts) : structuredClone(r);
  };
  return {
    calls,
    request: async (method, path, opts = {}) => answer(method, path, opts),
    get: async (path, query) => answer('GET', path, { query }),
    getAll: async (path, query) => {
      const r = answer('GET', path, { query });
      return { data: r.data, included: r.included ?? [] };
    },
  };
}

const baseRoutes = {
  'GET /v1/ciProducts': { data: [{ id: P, attributes: { name: 'Waaant', productType: 'APP' } }] },
  [`GET /v1/ciProducts/${P}/workflows`]: { data: [{ id: W, attributes: { name: 'PR tests', isEnabled: true } }] },
  [`GET /v1/ciProducts/${P}/buildRuns`]: { data: [run('r2', 206), run('r1', 205, { completionStatus: 'SUCCEEDED' })], included },
  'GET /v1/ciBuildRuns/r2': { data: run('r2', 206), included },
  'GET /v1/ciBuildRuns/r2/actions': {
    data: [
      { id: 'a1', attributes: { name: 'Build - iOS', actionType: 'BUILD', executionProgress: 'COMPLETE', completionStatus: 'FAILED', issueCounts: { errors: 1, warnings: 3 } } },
      { id: 'a2', attributes: { name: 'Test - iOS', actionType: 'TEST', executionProgress: 'COMPLETE', completionStatus: 'FAILED', issueCounts: { testFailures: 1 } } },
      { id: 'a3', attributes: { name: 'Analyze', actionType: 'ANALYZE', executionProgress: 'COMPLETE', completionStatus: 'SUCCEEDED', issueCounts: { errors: 0, warnings: 0, testFailures: 0, analyzerWarnings: 0 } } },
    ],
  },
  'GET /v1/ciBuildActions/a1/issues': {
    data: [
      { id: 'i1', attributes: { issueType: 'WARNING', message: 'unused var' } },
      { id: 'i2', attributes: { issueType: 'ERROR', message: "Cannot find 'Foo' in scope", fileSource: { path: 'Waaant/Home.swift', lineNumber: 12 } } },
    ],
  },
  'GET /v1/ciBuildActions/a2/issues': { data: [{ id: 'i3', attributes: { issueType: 'TEST_FAILURE', message: 'XCTAssertEqual failed' } }] },
  'GET /v1/ciBuildActions/a2/testResults': {
    data: [
      { id: 't1', attributes: { className: 'HomeTests', name: 'testBadge()', status: 'SUCCESS' } },
      {
        id: 't2',
        attributes: {
          className: 'HomeTests', name: 'testPrice()', status: 'FAILURE', message: 'XCTAssertEqual failed',
          fileSource: { path: 'WaaantTests/HomeTests.swift', lineNumber: 30 },
          destinationTestResults: [{ deviceName: 'iPhone 17 Pro', osVersion: '27.0', status: 'FAILURE' }, { deviceName: 'iPad', osVersion: '27.0', status: 'SUCCESS' }],
        },
      },
    ],
  },
};

const ctx = (client, extra = {}) => ({ client, allowWrite: true, sleep: async () => {}, now: () => 0, ...extra });
const call = async (handle, name, args = {}) => {
  const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const text = res.result.content[0].text;
  return { isError: res.result.isError, text, json: res.result.isError ? undefined : JSON.parse(text) };
};

test('list_builds resolves the single product and summarizes runs', async () => {
  const client = fakeClient(baseRoutes);
  const handle = createHandler({ tools, ctx: ctx(client) });
  const { json } = await call(handle, 'list_builds', { limit: 2 });
  assert.equal(json.length, 2);
  assert.deepEqual(json[0], {
    id: 'r2', number: 206, status: 'FAILED', workflow: 'PR tests', branch: 'feat/badges',
    pullRequest: '#42 Badges (feat/badges → main)',
    commit: { sha: 'abcdef1234', message: 'Fix price badge', author: 'Pierre' },
    startReason: 'PULL_REQUEST_UPDATE', started: '2026-12-05T10:00:00Z', finished: '2026-12-05T10:12:30Z', durationMin: 12.5,
    issues: { errors: 1, testFailures: 1, warnings: 3, analyzerWarnings: 0 },
  });
  const q = client.calls.find((c) => c.path.endsWith('/buildRuns')).query;
  assert.equal(q.sort, '-number');
  assert.deepEqual(q.include, ['workflow', 'sourceBranchOrTag', 'destinationBranch', 'pullRequest']);
});

test('list_builds accepts a workflow name', async () => {
  const client = fakeClient({ ...baseRoutes, [`GET /v1/ciWorkflows/${W}/buildRuns`]: { data: [], included: [] } });
  const handle = createHandler({ tools, ctx: ctx(client) });
  const { json } = await call(handle, 'list_builds', { workflow: 'pr TESTS' });
  assert.deepEqual(json, []);
});

test('get_build_issues returns errors first, skips clean actions and warnings by default', async () => {
  const client = fakeClient(baseRoutes);
  const handle = createHandler({ tools, ctx: ctx(client) });
  const { json } = await call(handle, 'get_build_issues', { build_id: 'r2' });
  assert.deepEqual(json, {
    total: 2,
    issues: [
      { action: 'Build - iOS', type: 'ERROR', message: "Cannot find 'Foo' in scope", file: 'Waaant/Home.swift:12' },
      { action: 'Test - iOS', type: 'TEST_FAILURE', message: 'XCTAssertEqual failed' },
    ],
  });
  assert.ok(!client.calls.some((c) => c.path.includes('/a3/')), 'clean action not queried');
  const withWarnings = await call(handle, 'get_build_issues', { build_id: 'r2', include_warnings: true });
  assert.equal(withWarnings.json.total, 3);
});

test('get_test_results returns only failures with failing devices', async () => {
  const handle = createHandler({ tools, ctx: ctx(fakeClient(baseRoutes)) });
  const { json } = await call(handle, 'get_test_results', { build_id: 'r2' });
  assert.deepEqual(json, {
    testsRun: 2, returned: 1,
    results: [{ action: 'Test - iOS', test: 'HomeTests.testPrice()', status: 'FAILURE', message: 'XCTAssertEqual failed', file: 'WaaantTests/HomeTests.swift:30', failingOn: ['iPhone 17 Pro (27.0)'] }],
  });
});

test('get_build includes actions', async () => {
  const handle = createHandler({ tools, ctx: ctx(fakeClient(baseRoutes)) });
  const { json } = await call(handle, 'get_build', { build_id: 'r2' });
  assert.equal(json.number, 206);
  assert.deepEqual(json.actions.map((a) => `${a.name}:${a.status}`), ['Build - iOS:FAILED', 'Test - iOS:FAILED', 'Analyze:SUCCEEDED']);
});

test('wait_for_build polls until complete', async () => {
  let n = 0;
  const client = fakeClient({ 'GET /v1/ciBuildRuns/r3': () => ({ data: run('r3', 207, { executionProgress: ++n < 3 ? 'RUNNING' : 'COMPLETE', completionStatus: 'SUCCEEDED' }), included }) });
  const sleeps = [];
  const handle = createHandler({ tools, ctx: ctx(client, { sleep: async (ms) => sleeps.push(ms) }) });
  const { json } = await call(handle, 'wait_for_build', { build_id: 'r3', poll_seconds: 20 });
  assert.equal(json.done, true);
  assert.equal(json.status, 'SUCCEEDED');
  assert.deepEqual(sleeps, [20000, 20000]);
});

test('wait_for_build stops at the timeout', async () => {
  let t = 0;
  const client = fakeClient({ 'GET /v1/ciBuildRuns/r3': { data: run('r3', 207, { executionProgress: 'RUNNING' }), included } });
  const handle = createHandler({ tools, ctx: ctx(client, { now: () => t, sleep: async (ms) => { t += ms; } }) });
  const { json } = await call(handle, 'wait_for_build', { build_id: 'r3', timeout_minutes: 1 });
  assert.equal(json.done, false);
  assert.match(json.note, /call wait_for_build again/);
});

const repoRoutes = {
  ...baseRoutes,
  [`GET /v1/ciWorkflows/${W}/repository`]: { data: { id: 'repo1', relationships: { defaultBranch: { data: { type: 'scmGitReferences', id: 'refMain' } } } } },
  'GET /v1/scmRepositories/repo1/gitReferences': {
    data: [
      { id: 'refOld', attributes: { name: 'feat/x', kind: 'BRANCH', isDeleted: true } },
      { id: 'refX', attributes: { name: 'feat/x', kind: 'BRANCH', isDeleted: false } },
      { id: 'refTag', attributes: { name: 'v2.0.3', kind: 'TAG', isDeleted: false } },
    ],
  },
  'GET /v1/scmRepositories/repo1/pullRequests': { data: [{ id: 'prA', attributes: { number: 41, isClosed: true } }, { id: 'prB', attributes: { number: 42, isClosed: false } }] },
  'POST /v1/ciBuildRuns': ({ body }) => ({ data: { ...run('new', 208, { executionProgress: 'PENDING' }), relationships: {} }, echo: body }),
};

function lastPost(client) {
  return client.calls.filter((c) => c.method === 'POST').at(-1).body.data;
}

test('start_build targets the right branch, tag, pull request or default branch', async () => {
  const client = fakeClient(repoRoutes);
  const handle = createHandler({ tools, ctx: ctx(client) });

  const r = await call(handle, 'start_build', { workflow: 'PR tests', branch: 'feat/x' });
  assert.equal(r.json.result, 'Build started');
  assert.equal(r.json.status, 'PENDING');
  assert.deepEqual(lastPost(client).relationships, {
    workflow: { data: { type: 'ciWorkflows', id: W } },
    sourceBranchOrTag: { data: { type: 'scmGitReferences', id: 'refX' } },
  });
  assert.deepEqual(lastPost(client).attributes, { clean: false });

  await call(handle, 'start_build', { workflow: W, tag: 'v2.0.3', clean: true });
  assert.equal(lastPost(client).relationships.sourceBranchOrTag.data.id, 'refTag');
  assert.deepEqual(lastPost(client).attributes, { clean: true });

  await call(handle, 'start_build', { workflow: W, pull_request: 42 });
  assert.deepEqual(lastPost(client).relationships.pullRequest, { data: { type: 'scmPullRequests', id: 'prB' } });

  await call(handle, 'start_build', { workflow: W });
  assert.equal(lastPost(client).relationships.sourceBranchOrTag.data.id, 'refMain');

  const missing = await call(handle, 'start_build', { workflow: W, branch: 'nope' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /No branch named "nope"/);

  const closed = await call(handle, 'start_build', { workflow: W, pull_request: 41 });
  assert.match(closed.text, /No open pull request #41/);

  const both = await call(handle, 'start_build', { workflow: W, branch: 'a', tag: 'b' });
  assert.match(both.text, /only one of/);
});

test('rerun_build posts a buildRun relationship', async () => {
  const client = fakeClient(repoRoutes);
  const handle = createHandler({ tools, ctx: ctx(client) });
  await call(handle, 'rerun_build', { build_id: 'r2' });
  assert.deepEqual(lastPost(client), { type: 'ciBuildRuns', attributes: { clean: false }, relationships: { buildRun: { data: { type: 'ciBuildRuns', id: 'r2' } } } });
});

test('write tools are hidden and refused without XCC_ALLOW_WRITE', async () => {
  const client = fakeClient(repoRoutes);
  const handle = createHandler({ tools, ctx: ctx(client, { allowWrite: false }) });
  const list = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.result.tools.map((t) => t.name);
  assert.ok(!names.includes('start_build') && !names.includes('rerun_build'));
  assert.ok(names.includes('list_builds'));
  const res = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'rerun_build', arguments: { build_id: 'r2' } } });
  assert.match(res.error.message, /XCC_ALLOW_WRITE=1/);
  assert.equal(client.calls.length, 0);
});

test('ids that could escape the URL path are rejected', async () => {
  const client = fakeClient(baseRoutes);
  const handle = createHandler({ tools, ctx: ctx(client) });
  const r = await call(handle, 'get_build', { build_id: '../../v1/users' });
  assert.equal(r.isError, true);
  assert.equal(client.calls.length, 0);
});

test('download_artifact streams the file without sending credentials', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xcc-'));
  const client = fakeClient({
    'GET /v1/ciArtifacts/art1': { data: { attributes: { fileType: 'LOG_BUNDLE', fileName: '../../Logs for Build 206.zip', fileSize: 11, downloadUrl: 'https://download.example.apple.com/signed?x=1' } } },
  });
  const seen = [];
  const fetchFile = async (url, init) => {
    seen.push({ url: String(url), init });
    return new Response('zip-content');
  };
  const handle = createHandler({ tools, ctx: ctx(client, { downloadDir: dir, fetchFile, maxDownloadMB: 500 }) });
  const { json } = await call(handle, 'download_artifact', { artifact_id: 'art1' });
  assert.equal(json.path, join(dir, 'art1', 'Logs for Build 206.zip'), 'file name cannot escape the folder');
  assert.equal(await readFile(json.path, 'utf8'), 'zip-content');
  assert.equal(seen[0].init.headers, undefined, 'no Authorization header on the pre-signed URL');

  const big = fakeClient({ 'GET /v1/ciArtifacts/art2': { data: { attributes: { fileSize: 2e9, downloadUrl: 'https://x.apple.com/a' } } } });
  const h2 = createHandler({ tools, ctx: ctx(big, { downloadDir: dir, fetchFile, maxDownloadMB: 500 }) });
  assert.match((await call(h2, 'download_artifact', { artifact_id: 'art2' })).text, /above the 500 MB limit/);
});
