import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHandler } from '../src/mcp.mjs';
import { tools } from '../src/tools.mjs';

const APP = '1234567890';

/** Fake client: routes "METHOD path" to fixtures (object or function of the call) and records calls. */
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

const apps = { data: [{ id: APP, attributes: { name: 'Waaant', bundleId: 'app.waaant.ios' } }, { id: '999', attributes: { name: 'Monitor', bundleId: 'com.monitor.app' } }] };

function setup(routes, ctx = {}) {
  const client = fakeClient({ 'GET /v1/apps': apps, ...routes });
  const handle = createHandler({ tools, ctx: { client, allowWrite: true, ...ctx } });
  const call = async (name, args = {}) => {
    const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    if (res.error) return { error: res.error.message };
    const text = res.result.content[0].text;
    return res.result.isError ? { error: text } : JSON.parse(text);
  };
  return { client, call, handle };
}

test('apps are resolved by name, bundle id or id, and ambiguity is reported', async () => {
  const { call, client } = setup({ 'GET /v1/builds': { data: [] } });
  await call('list_testflight_builds', { app: 'waaant' });
  await call('list_testflight_builds', { app: 'com.monitor.app' });
  await call('list_testflight_builds', { app: APP });
  const filters = client.calls.filter((c) => c.path === '/v1/builds').map((c) => c.query['filter[app]']);
  assert.deepEqual(filters, [APP, '999', APP]);
  assert.match((await call('list_testflight_builds', {})).error, /Several apps exist, pass "app": Waaant, Monitor/);
  assert.match((await call('list_testflight_builds', { app: 'nope' })).error, /No app named "nope"/);
});

test('list_testflight_builds joins version and beta states', async () => {
  const { call, client } = setup({
    'GET /v1/builds': {
      data: [{
        id: 'b1',
        attributes: { version: '312', uploadedDate: '2026-12-04T18:00:00Z', expirationDate: '2027-03-04T18:00:00Z', expired: false, processingState: 'VALID' },
        relationships: { preReleaseVersion: { data: { type: 'preReleaseVersions', id: 'p1' } }, buildBetaDetail: { data: { type: 'buildBetaDetails', id: 'd1' } } },
      }],
      included: [
        { type: 'preReleaseVersions', id: 'p1', attributes: { version: '2.4.0', platform: 'IOS' } },
        { type: 'buildBetaDetails', id: 'd1', attributes: { internalBuildState: 'IN_BETA_TESTING', externalBuildState: 'WAITING_FOR_BETA_REVIEW' } },
      ],
    },
  });
  const out = await call('list_testflight_builds', { app: 'Waaant', limit: 5 });
  assert.deepEqual(out, [{ id: 'b1', version: '2.4.0', build: '312', platform: 'IOS', uploaded: '2026-12-04T18:00:00Z', processing: 'VALID', internal: 'IN_BETA_TESTING', external: 'WAITING_FOR_BETA_REVIEW', expires: '2027-03-04T18:00:00Z' }]);
  const q = client.calls.find((c) => c.path === '/v1/builds').query;
  assert.equal(q.sort, '-uploadedDate');
  assert.equal(q.limit, 5);
});

const tester = { type: 'betaTesters', id: 't1', attributes: { firstName: 'Léa', lastName: 'M', email: 'lea@example.com' } };
const build = { type: 'builds', id: 'b1', attributes: { version: '312' } };
const rel = { build: { data: { type: 'builds', id: 'b1' } }, tester: { data: { type: 'betaTesters', id: 't1' } } };

test('list_beta_feedback merges crashes and screenshots, newest first', async () => {
  const { call, client } = setup({
    [`GET /v1/apps/${APP}/betaFeedbackCrashSubmissions`]: {
      data: [{ id: 'c1', attributes: { createdDate: '2026-12-05T09:00:00Z', comment: 'crashed on checkout', deviceModel: 'iPhone17,1', osVersion: '27.1', appUptimeInMilliseconds: 90000 }, relationships: rel }],
      included: [build, tester],
    },
    [`GET /v1/apps/${APP}/betaFeedbackScreenshotSubmissions`]: {
      data: [{ id: 's1', attributes: { createdDate: '2026-12-05T10:00:00Z', comment: 'x'.repeat(2500), email: 'anon@example.com', screenshots: [{ url: 'https://shots.apple.com/1.png' }] }, relationships: { build: rel.build } }],
      included: [build],
    },
  });
  const out = await call('list_beta_feedback', { app: 'Waaant', build_id: 'b1' });
  assert.deepEqual(out.map((f) => `${f.kind}:${f.id}`), ['screenshot:s1', 'crash:c1']);
  assert.deepEqual(out[1], { id: 'c1', kind: 'crash', date: '2026-12-05T09:00:00Z', comment: 'crashed on checkout', build: '312', tester: 'Léa M', device: 'iPhone17,1, 27.1', appUptimeMin: 1.5 });
  assert.equal(out[0].tester, 'anon@example.com');
  assert.deepEqual(out[0].screenshots, ['https://shots.apple.com/1.png']);
  assert.ok(out[0].comment.endsWith('… [cut]') && out[0].comment.length < 2100);
  assert.ok(client.calls.filter((c) => c.path.includes('betaFeedback')).every((c) => c.query['filter[build]'] === 'b1' && c.query.sort === '-createdDate'));

  const crashesOnly = await call('list_beta_feedback', { app: 'Waaant', kind: 'crashes' });
  assert.deepEqual(crashesOnly.map((f) => f.id), ['c1']);
  assert.match((await call('list_beta_feedback', { app: 'Waaant', kind: 'everything' })).error, /must be one of all, crashes, screenshots/);
});

test('get_crash_log returns the log text, cut when huge', async () => {
  const { call } = setup({
    'GET /v1/betaFeedbackCrashSubmissions/c1/crashLog': { data: { attributes: { logText: 'Exception Type: EXC_CRASH\n' + 'frame\n'.repeat(20000) } } },
    'GET /v1/betaFeedbackCrashSubmissions/c2/crashLog': { data: { attributes: {} } },
  });
  const out = await call('get_crash_log', { feedback_id: 'c1' });
  assert.ok(out.log.startsWith('Exception Type: EXC_CRASH'));
  assert.ok(out.log.length < 60_100 && out.chars > 100_000);
  assert.match((await call('get_crash_log', { feedback_id: 'c2' })).note, /No crash log/);
  assert.match((await call('get_crash_log', { feedback_id: '../apps' })).error, /Invalid feedback_id/);
});

test('list_reviews maps filters and includes the reply', async () => {
  const { call, client } = setup({
    [`GET /v1/apps/${APP}/customerReviews`]: {
      data: [
        { id: 'r1', attributes: { rating: 2, title: 'Bug', body: 'Crashes at login', reviewerNickname: 'bob', territory: 'FRA', createdDate: '2026-12-01T00:00:00Z' }, relationships: { response: { data: { type: 'customerReviewResponses', id: 'x1' } } } },
        { id: 'r2', attributes: { rating: 5, title: 'Love it', body: 'Great', territory: 'USA' }, relationships: { response: { data: null } } },
      ],
      included: [{ type: 'customerReviewResponses', id: 'x1', attributes: { responseBody: 'Fixed in 2.4', state: 'PUBLISHED', lastModifiedDate: '2026-12-02T00:00:00Z' } }],
    },
  });
  const out = await call('list_reviews', { app: 'Waaant', rating: 2, unanswered_only: true, sort: 'lowest' });
  assert.deepEqual(out[0], { id: 'r1', rating: 2, title: 'Bug', text: 'Crashes at login', author: 'bob', country: 'FRA', date: '2026-12-01T00:00:00Z', reply: { text: 'Fixed in 2.4', state: 'PUBLISHED', date: '2026-12-02T00:00:00Z' } });
  assert.equal(out[1].reply, undefined);
  const q = client.calls.find((c) => c.path.endsWith('/customerReviews')).query;
  assert.equal(q.sort, 'rating');
  assert.equal(q['filter[rating]'], '2');
  assert.equal(q['exists[publishedResponse]'], false);
  assert.match((await call('list_reviews', { app: 'Waaant', rating: 6 })).error, /between 1 and 5/);
});

test('reply_to_review posts the reply, and is hidden without write access', async () => {
  const { call, client } = setup({
    'POST /v1/customerReviewResponses': { data: { id: 'x2', attributes: { state: 'PENDING_PUBLISH', lastModifiedDate: '2026-12-05T12:00:00Z' } } },
  });
  const out = await call('reply_to_review', { review_id: 'r1', text: 'Merci, corrigé dans la 2.4 !' });
  assert.deepEqual(out, { result: 'Reply sent', id: 'x2', state: 'PENDING_PUBLISH', date: '2026-12-05T12:00:00Z' });
  assert.deepEqual(client.calls.at(-1).body, { data: { type: 'customerReviewResponses', attributes: { responseBody: 'Merci, corrigé dans la 2.4 !' }, relationships: { review: { data: { type: 'customerReviews', id: 'r1' } } } } });

  const readOnly = setup({}, { allowWrite: false });
  const list = await readOnly.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.ok(!list.result.tools.some((t) => t.name === 'reply_to_review'));
  assert.match((await readOnly.call('reply_to_review', { review_id: 'r1', text: 'x' })).error, /XCC_ALLOW_WRITE/);
});

test('get_release_status sorts versions and submissions newest first', async () => {
  const { call } = setup({
    [`GET /v1/apps/${APP}/appStoreVersions`]: {
      data: [
        { id: 'v1', attributes: { versionString: '2.3.0', platform: 'IOS', appVersionState: 'READY_FOR_DISTRIBUTION', createdDate: '2026-10-01T00:00:00Z' } },
        { id: 'v2', attributes: { versionString: '2.4.0', platform: 'IOS', appVersionState: 'REJECTED', releaseType: 'MANUAL', createdDate: '2026-12-01T00:00:00Z' }, relationships: { build: { data: { type: 'builds', id: 'b1' } } } },
      ],
      included: [build],
    },
    [`GET /v1/apps/${APP}/reviewSubmissions`]: {
      data: [
        { id: 'rs1', attributes: { state: 'COMPLETE', submittedDate: '2026-10-02T00:00:00Z' } },
        { id: 'rs2', attributes: { state: 'UNRESOLVED_ISSUES', submittedDate: '2026-12-02T00:00:00Z' }, relationships: { appStoreVersionForReview: { data: { type: 'appStoreVersions', id: 'v2' } } } },
      ],
      included: [{ type: 'appStoreVersions', id: 'v2', attributes: { versionString: '2.4.0' } }],
    },
  });
  const out = await call('get_release_status', { app: 'Waaant', limit: 1 });
  assert.deepEqual(out, {
    versions: [{ version: '2.4.0', platform: 'IOS', state: 'REJECTED', build: '312', release: 'MANUAL', created: '2026-12-01T00:00:00Z' }],
    submissions: [{ state: 'UNRESOLVED_ISSUES', submitted: '2026-12-02T00:00:00Z', version: '2.4.0' }],
  });
});

test('names that differ only by case are never picked silently', async () => {
  const { pickByName } = await import('../src/appstore.mjs');
  const items = [{ id: 'A', n: 'Waaant' }, { id: 'B', n: 'waaant' }, { id: 'C', n: 'Monitor' }];
  const keys = (i) => [i.n];
  assert.equal(pickByName(items, 'Waaant', keys, 'product').id, 'A');
  assert.equal(pickByName(items, 'waaant', keys, 'product').id, 'B');
  assert.throws(() => pickByName(items, 'WAAANT', keys, 'product'), /Several products match "WAAANT", pass the id: Waaant = A, waaant = B/);
  assert.equal(pickByName(items, 'monitor', keys, 'product').id, 'C');
  assert.equal(pickByName(items, 'nope', keys, 'product'), undefined);
});
