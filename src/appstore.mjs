// App Store Connect tools beyond Xcode Cloud: apps, TestFlight builds and tester feedback, customer reviews, release status.
// Same client and same rules as src/tools.mjs: handlers get (args, ctx) with ctx.client.
const prune = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));
const findIncluded = (included, rel) => {
  const ref = rel?.data;
  return ref ? included.find((i) => i.type === ref.type && i.id === ref.id) : undefined;
};
const NUMERIC_ID = /^\d+$/;
const MAX_CRASH_LOG_CHARS = 60_000;
const MAX_TEXT = 2_000; // tester comments and review bodies are cut to this length

const appArg = { type: 'string', maxLength: 200, description: 'App id, name or bundle id. Optional when the account has a single app.' };
const limitArg = (def, max) => ({ type: 'integer', minimum: 1, maximum: max, default: def });
const cut = (s, n = MAX_TEXT) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}… [cut]` : s);

/**
 * Finds the one item whose key matches `wanted`: an exact (case-sensitive) match wins, otherwise a single
 * case-insensitive match. Several candidates is an error listing their ids, never a silent pick.
 */
export function pickByName(items, wanted, keysOf, label) {
  const exact = items.filter((i) => keysOf(i).some((k) => k === wanted));
  const loose = exact.length ? exact : items.filter((i) => keysOf(i).some((k) => k?.toLowerCase() === wanted.toLowerCase()));
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) throw new Error(`Several ${label}s match "${wanted}", pass the id: ${loose.map((i) => `${keysOf(i)[0]} = ${i.id}`).join(', ')}`);
  return undefined;
}

/** Accepts an App Store Connect app id, an app name or a bundle id. */
export async function resolveApp(client, app) {
  if (app && NUMERIC_ID.test(app)) return app;
  const { data } = await client.getAll('/v1/apps', { 'fields[apps]': ['name', 'bundleId'] });
  if (!app) {
    if (data.length === 1) return data[0].id;
    throw new Error(`Several apps exist, pass "app": ${data.map((a) => a.attributes?.name).join(', ')}`);
  }
  const hit = pickByName(data, app, (a) => [a.attributes?.name, a.attributes?.bundleId], 'app');
  if (!hit) throw new Error(`No app named "${app}". Known: ${data.map((a) => `${a.attributes?.name} (${a.attributes?.bundleId})`).join(', ')}`);
  return hit.id;
}

function summarizeFeedback(item, included, kind) {
  const a = item.attributes ?? {};
  const build = findIncluded(included, item.relationships?.build)?.attributes;
  const tester = findIncluded(included, item.relationships?.tester)?.attributes;
  return prune({
    id: item.id,
    kind,
    date: a.createdDate,
    comment: cut(a.comment),
    build: build?.version,
    tester: tester ? [tester.firstName, tester.lastName].filter(Boolean).join(' ') || tester.email : a.email,
    device: [a.deviceModel, a.osVersion].filter(Boolean).join(', '),
    appUptimeMin: a.appUptimeInMilliseconds ? Math.round(a.appUptimeInMilliseconds / 6000) / 10 : undefined,
    screenshots: a.screenshots?.map((s) => s.url).filter(Boolean),
  });
}

export const appStoreTools = [
  {
    name: 'list_apps',
    description: 'List the apps of the App Store Connect account (id, name, bundle id).',
    inputSchema: { type: 'object', properties: {} },
    async handler(_args, { client }) {
      const { data } = await client.getAll('/v1/apps', { 'fields[apps]': ['name', 'bundleId', 'sku'] });
      return data.map((a) => ({ id: a.id, name: a.attributes?.name, bundleId: a.attributes?.bundleId }));
    },
  },
  {
    name: 'list_testflight_builds',
    description: 'List the latest builds uploaded to TestFlight, newest first: version, build number, processing state, internal and external beta state, expiry.',
    inputSchema: { type: 'object', properties: { app: appArg, limit: limitArg(10, 50) } },
    async handler({ app, limit = 10 }, { client }) {
      const appId = await resolveApp(client, app);
      const res = await client.get('/v1/builds', {
        'filter[app]': appId,
        sort: '-uploadedDate',
        limit,
        include: ['preReleaseVersion', 'buildBetaDetail'],
        'fields[builds]': ['version', 'uploadedDate', 'expirationDate', 'expired', 'processingState', 'preReleaseVersion', 'buildBetaDetail'],
        'fields[preReleaseVersions]': ['version', 'platform'],
        'fields[buildBetaDetails]': ['internalBuildState', 'externalBuildState'],
      });
      return (res.data ?? []).map((b) => {
        const a = b.attributes ?? {};
        const pre = findIncluded(res.included ?? [], b.relationships?.preReleaseVersion)?.attributes;
        const beta = findIncluded(res.included ?? [], b.relationships?.buildBetaDetail)?.attributes;
        return prune({
          id: b.id,
          version: pre?.version,
          build: a.version,
          platform: pre?.platform,
          uploaded: a.uploadedDate,
          processing: a.processingState,
          internal: beta?.internalBuildState,
          external: beta?.externalBuildState,
          expires: a.expired ? 'expired' : a.expirationDate,
        });
      });
    },
  },
  {
    name: 'list_beta_feedback',
    description: 'List TestFlight feedback sent by testers, newest first: crash reports and/or screenshot feedback, with comment, build, tester, device and screenshot links (temporary). Use get_crash_log for the crash itself.',
    inputSchema: {
      type: 'object',
      properties: {
        app: appArg,
        kind: { type: 'string', enum: ['all', 'crashes', 'screenshots'], default: 'all' },
        build_id: { type: 'string', description: 'Only feedback on this TestFlight build (id from list_testflight_builds).' },
        limit: limitArg(20, 100),
      },
    },
    async handler({ app, kind = 'all', build_id, limit = 20 }, { client }) {
      const appId = await resolveApp(client, app);
      const query = {
        sort: '-createdDate',
        limit,
        include: ['build', 'tester'],
        'fields[builds]': ['version'],
        'fields[betaTesters]': ['firstName', 'lastName', 'email'],
        ...(build_id ? { 'filter[build]': build_id } : {}),
      };
      const out = [];
      if (kind !== 'screenshots') {
        const res = await client.get(`/v1/apps/${appId}/betaFeedbackCrashSubmissions`, query);
        out.push(...(res.data ?? []).map((f) => summarizeFeedback(f, res.included ?? [], 'crash')));
      }
      if (kind !== 'crashes') {
        const res = await client.get(`/v1/apps/${appId}/betaFeedbackScreenshotSubmissions`, query);
        out.push(...(res.data ?? []).map((f) => summarizeFeedback(f, res.included ?? [], 'screenshot')));
      }
      return out.sort((x, y) => String(y.date).localeCompare(String(x.date))).slice(0, limit);
    },
  },
  {
    name: 'get_crash_log',
    description: 'Get the crash log (symbolicated when Apple could) of a TestFlight crash feedback, from list_beta_feedback.',
    inputSchema: { type: 'object', properties: { feedback_id: { type: 'string', description: 'Crash feedback id.' } }, required: ['feedback_id'] },
    async handler({ feedback_id }, { client }) {
      const res = await client.get(`/v1/betaFeedbackCrashSubmissions/${feedback_id}/crashLog`);
      const text = res.data?.attributes?.logText;
      if (!text) return { note: 'No crash log available for this feedback (yet).' };
      return { chars: text.length, log: cut(text, MAX_CRASH_LOG_CHARS) };
    },
  },
  {
    name: 'list_reviews',
    description: 'List App Store customer reviews, newest first by default, with rating, title, text, country and the published reply if any.',
    inputSchema: {
      type: 'object',
      properties: {
        app: appArg,
        rating: { type: 'integer', minimum: 1, maximum: 5, description: 'Only reviews with this star rating.' },
        unanswered_only: { type: 'boolean', default: false },
        sort: { type: 'string', enum: ['newest', 'oldest', 'lowest', 'highest'], default: 'newest' },
        limit: limitArg(20, 100),
      },
    },
    async handler({ app, rating, unanswered_only = false, sort = 'newest', limit = 20 }, { client }) {
      const appId = await resolveApp(client, app);
      const res = await client.get(`/v1/apps/${appId}/customerReviews`, {
        sort: { newest: '-createdDate', oldest: 'createdDate', lowest: 'rating', highest: '-rating' }[sort],
        limit,
        include: ['response'],
        'fields[customerReviewResponses]': ['responseBody', 'lastModifiedDate', 'state'],
        ...(rating ? { 'filter[rating]': String(rating) } : {}),
        ...(unanswered_only ? { 'exists[publishedResponse]': false } : {}),
      });
      return (res.data ?? []).map((r) => {
        const a = r.attributes ?? {};
        const reply = findIncluded(res.included ?? [], r.relationships?.response)?.attributes;
        return prune({
          id: r.id,
          rating: a.rating,
          title: a.title,
          text: cut(a.body),
          author: a.reviewerNickname,
          country: a.territory,
          date: a.createdDate,
          reply: reply ? prune({ text: cut(reply.responseBody), state: reply.state, date: reply.lastModifiedDate }) : undefined,
        });
      });
    },
  },
  {
    name: 'reply_to_review',
    write: true,
    description: 'Publish a developer reply to an App Store review (replaces the existing reply if any). It becomes public on the App Store: only call this after the user has approved the exact text.',
    inputSchema: {
      type: 'object',
      properties: {
        review_id: { type: 'string', description: 'Review id from list_reviews.' },
        text: { type: 'string', maxLength: 5970, description: 'Reply text, as approved by the user.' },
      },
      required: ['review_id', 'text'],
    },
    async handler({ review_id, text }, { client }) {
      const res = await client.request('POST', '/v1/customerReviewResponses', {
        body: { data: { type: 'customerReviewResponses', attributes: { responseBody: text }, relationships: { review: { data: { type: 'customerReviews', id: review_id } } } } },
      });
      const a = res.data?.attributes ?? {};
      return prune({ result: 'Reply sent', id: res.data?.id, state: a.state, date: a.lastModifiedDate });
    },
  },
  {
    name: 'get_release_status',
    description: 'App Store release status: the latest versions with their state (e.g. WAITING_FOR_REVIEW, IN_REVIEW, REJECTED, READY_FOR_DISTRIBUTION) and the latest review submissions. The API does not expose the rejection message; it is only in App Store Connect.',
    inputSchema: { type: 'object', properties: { app: appArg, limit: limitArg(5, 20) } },
    async handler({ app, limit = 5 }, { client }) {
      const appId = await resolveApp(client, app);
      const [versions, submissions] = await Promise.all([
        // Neither endpoint can sort: read them all (bounded) and sort here.
        client.getAll(`/v1/apps/${appId}/appStoreVersions`, {
          include: ['build'],
          'fields[appStoreVersions]': ['platform', 'versionString', 'appVersionState', 'appStoreState', 'releaseType', 'earliestReleaseDate', 'createdDate', 'build'],
          'fields[builds]': ['version', 'uploadedDate'],
        }, 200),
        client.getAll(`/v1/apps/${appId}/reviewSubmissions`, {
          include: ['appStoreVersionForReview'],
          'fields[reviewSubmissions]': ['platform', 'submittedDate', 'state', 'appStoreVersionForReview'],
          'fields[appStoreVersions]': ['versionString'],
        }, 200),
      ]);
      return {
        versions: (versions.data ?? [])
          .map((v) => {
            const a = v.attributes ?? {};
            return prune({
              version: a.versionString,
              platform: a.platform,
              state: a.appVersionState ?? a.appStoreState,
              build: findIncluded(versions.included ?? [], v.relationships?.build)?.attributes?.version,
              release: a.releaseType,
              earliestRelease: a.earliestReleaseDate,
              created: a.createdDate,
            });
          })
          .sort((x, y) => String(y.created).localeCompare(String(x.created)))
          .slice(0, limit),
        submissions: (submissions.data ?? [])
          .map((s) => prune({
            state: s.attributes?.state,
            submitted: s.attributes?.submittedDate,
            version: findIncluded(submissions.included ?? [], s.relationships?.appStoreVersionForReview)?.attributes?.versionString,
          }))
          .sort((x, y) => String(y.submitted).localeCompare(String(x.submitted)))
          .slice(0, limit),
      };
    },
  },
];
