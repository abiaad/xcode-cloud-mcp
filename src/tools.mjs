// Xcode Cloud tools exposed over MCP. Each handler gets (args, ctx) where ctx = { client, allowWrite, sleep, now, downloadDir }.
import { createWriteStream } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { appStoreTools } from './appstore.mjs';
import { readZip } from './zip.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_INCLUDE = {
  include: ['workflow', 'sourceBranchOrTag', 'destinationBranch', 'pullRequest'],
  'fields[ciWorkflows]': ['name'],
  'fields[scmGitReferences]': ['name', 'kind'],
  'fields[scmPullRequests]': ['number', 'title', 'sourceBranchName', 'destinationBranchName'],
};
const DEFAULT_LOG_PATTERN = String.raw`(\berror\b|\bfatal\b|failed|\*\* .*FAILED \*\*|Testing failed|exited with)`;
const TEXT_LOG = /\.(log|txt|json)$/i;
const MAX_LOG_BYTES = 300e6; // uncompressed log text read per read_build_logs call
const MAX_LISTED_FILES = 200;
const FAILED_TEST = new Set(['FAILURE', 'MIXED']);
const ISSUE_COUNT_KEY = { ERROR: 'errors', TEST_FAILURE: 'testFailures', WARNING: 'warnings', ANALYZER_WARNING: 'analyzerWarnings' };

// ---------- formatting helpers ----------

const firstLine = (s) => (s ?? '').split('\n')[0].trim();
const minutesBetween = (a, b) => (a && b ? Math.round((Date.parse(b) - Date.parse(a)) / 6000) / 10 : undefined);
const fileRef = (f) => (f?.path ? `${f.path}${f.lineNumber ? `:${f.lineNumber}` : ''}` : undefined);
const status = (a) => (a.executionProgress === 'COMPLETE' ? a.completionStatus : a.executionProgress);
const prune = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

function findIncluded(included, rel) {
  const ref = rel?.data;
  return ref ? included.find((i) => i.type === ref.type && i.id === ref.id) : undefined;
}

export function summarizeRun(run, included = []) {
  const a = run.attributes ?? {};
  const r = run.relationships ?? {};
  const pr = findIncluded(included, r.pullRequest)?.attributes;
  const ref = findIncluded(included, r.sourceBranchOrTag)?.attributes;
  return prune({
    id: run.id,
    number: a.number,
    status: status(a),
    workflow: findIncluded(included, r.workflow)?.attributes?.name,
    branch: ref ? `${ref.kind === 'TAG' ? 'tag ' : ''}${ref.name}` : pr?.sourceBranchName,
    pullRequest: pr ? `#${pr.number} ${pr.title ?? ''} (${pr.sourceBranchName} → ${pr.destinationBranchName})`.trim() : undefined,
    commit: a.sourceCommit
      ? prune({ sha: a.sourceCommit.commitSha?.slice(0, 10), message: firstLine(a.sourceCommit.message), author: a.sourceCommit.author?.displayName })
      : undefined,
    startReason: a.startReason,
    cancelReason: a.cancelReason,
    created: a.createdDate,
    started: a.startedDate,
    finished: a.finishedDate,
    durationMin: minutesBetween(a.startedDate, a.finishedDate),
    issues: a.issueCounts,
  });
}

function summarizeAction(act) {
  const a = act.attributes ?? {};
  return prune({
    id: act.id,
    name: a.name,
    type: a.actionType,
    status: status(a),
    requiredToPass: a.isRequiredToPass,
    durationMin: minutesBetween(a.startedDate, a.finishedDate),
    issues: a.issueCounts,
  });
}

// ---------- lookups (accept names as well as ids) ----------

async function resolveProduct(client, product) {
  if (product && UUID.test(product)) return product;
  const { data } = await client.getAll('/v1/ciProducts', { 'fields[ciProducts]': ['name', 'productType'] });
  if (!product) {
    if (data.length === 1) return data[0].id;
    throw new Error(`Several Xcode Cloud products exist, pass "product": ${data.map((p) => p.attributes.name).join(', ')}`);
  }
  const hit = data.find((p) => p.attributes?.name?.toLowerCase() === product.toLowerCase());
  if (!hit) throw new Error(`No Xcode Cloud product named "${product}". Known: ${data.map((p) => p.attributes.name).join(', ')}`);
  return hit.id;
}

async function resolveWorkflow(client, workflow, product) {
  if (UUID.test(workflow)) return workflow;
  const productId = await resolveProduct(client, product);
  const { data } = await client.getAll(`/v1/ciProducts/${productId}/workflows`, { 'fields[ciWorkflows]': ['name'] });
  const hit = data.find((w) => w.attributes?.name?.toLowerCase() === workflow.toLowerCase());
  if (!hit) throw new Error(`No workflow named "${workflow}". Known: ${data.map((w) => w.attributes.name).join(', ')}`);
  return hit.id;
}

async function getActions(client, buildId) {
  const { data } = await client.getAll(`/v1/ciBuildRuns/${buildId}/actions`);
  return data;
}

async function getRun(client, buildId) {
  const res = await client.get(`/v1/ciBuildRuns/${buildId}`, RUN_INCLUDE);
  return summarizeRun(res.data, res.included);
}

/**
 * Starts the download of an artifact from its pre-signed URL (no credentials sent). The size Apple announces is checked
 * first; the bytes actually received are capped by `capped`, since the download host could send more.
 */
async function openArtifact(attrs, { fetchFile, maxDownloadMB }) {
  const url = new URL(attrs.downloadUrl ?? 'about:blank');
  if (url.protocol !== 'https:') throw new Error('Artifact has no https download URL.');
  if (attrs.fileSize > maxDownloadMB * 1e6) throw new Error(`Artifact is ${Math.round(attrs.fileSize / 1e6)} MB, above the ${maxDownloadMB} MB limit (XCC_MAX_DOWNLOAD_MB).`);
  const res = await fetchFile(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);
  if (res.url && !res.url.startsWith('https:')) throw new Error('Download was redirected away from https.');
  if (Number(res.headers.get('content-length')) > maxDownloadMB * 1e6) throw new Error(`Artifact is above the ${maxDownloadMB} MB limit (XCC_MAX_DOWNLOAD_MB).`);
  return res.body;
}

/** Passes chunks through, and fails once more than maxDownloadMB went by. */
const capped = (maxDownloadMB) => async function* (source) {
  let total = 0;
  for await (const chunk of source) {
    total += chunk.length;
    if (total > maxDownloadMB * 1e6) throw new Error(`Download exceeded the ${maxDownloadMB} MB limit (XCC_MAX_DOWNLOAD_MB).`);
    yield chunk;
  }
};

async function fetchArtifact(attrs, opts) {
  const chunks = [];
  for await (const chunk of capped(opts.maxDownloadMB)(await openArtifact(attrs, opts))) chunks.push(chunk);
  return Buffer.concat(chunks);
}

// ---------- tools ----------

const id = (description) => ({ type: 'string', description });
const productArg = id('Xcode Cloud product id or name. Optional when the account has a single product.');
const buildArg = id('Build run id (the "id" field returned by list_builds, not the build number).');

export const tools = [
  {
    name: 'list_products',
    description: 'List Xcode Cloud products (apps or frameworks set up in Xcode Cloud).',
    inputSchema: { type: 'object', properties: {} },
    async handler(_args, { client }) {
      const { data } = await client.getAll('/v1/ciProducts', { 'fields[ciProducts]': ['name', 'productType', 'createdDate'] });
      return data.map((p) => ({ id: p.id, name: p.attributes?.name, type: p.attributes?.productType }));
    },
  },
  {
    name: 'list_workflows',
    description: 'List the workflows of an Xcode Cloud product.',
    inputSchema: { type: 'object', properties: { product: productArg } },
    async handler({ product }, { client }) {
      const productId = await resolveProduct(client, product);
      const { data } = await client.getAll(`/v1/ciProducts/${productId}/workflows`, {
        'fields[ciWorkflows]': ['name', 'description', 'isEnabled', 'clean', 'lastModifiedDate'],
      });
      return data.map((w) => prune({ id: w.id, name: w.attributes?.name, description: w.attributes?.description, enabled: w.attributes?.isEnabled, clean: w.attributes?.clean }));
    },
  },
  {
    name: 'list_builds',
    description: 'List recent Xcode Cloud build runs, newest first, with status, branch or pull request, commit and issue counts.',
    inputSchema: {
      type: 'object',
      properties: {
        product: productArg,
        workflow: id('Workflow id or name, to only list builds of that workflow.'),
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
      },
    },
    async handler({ product, workflow, limit = 10 }, { client }) {
      const path = workflow
        ? `/v1/ciWorkflows/${await resolveWorkflow(client, workflow, product)}/buildRuns`
        : `/v1/ciProducts/${await resolveProduct(client, product)}/buildRuns`;
      const res = await client.get(path, { sort: '-number', limit: Math.min(Math.max(limit, 1), 50), ...RUN_INCLUDE });
      return (res.data ?? []).map((r) => summarizeRun(r, res.included));
    },
  },
  {
    name: 'get_build',
    description: 'Get one build run with its actions (build, test, analyze, archive) and their status and issue counts.',
    inputSchema: { type: 'object', properties: { build_id: buildArg }, required: ['build_id'] },
    async handler({ build_id }, { client }) {
      const [run, actions] = await Promise.all([getRun(client, build_id), getActions(client, build_id)]);
      return { ...run, actions: actions.map(summarizeAction) };
    },
  },
  {
    name: 'get_build_issues',
    description: 'Get the errors (and optionally warnings) of a build run, with file and line. Start here when a build failed.',
    inputSchema: {
      type: 'object',
      properties: {
        build_id: buildArg,
        include_warnings: { type: 'boolean', default: false },
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      },
      required: ['build_id'],
    },
    async handler({ build_id, include_warnings = false, limit = 100 }, { client }) {
      const types = include_warnings ? ['ERROR', 'TEST_FAILURE', 'WARNING', 'ANALYZER_WARNING'] : ['ERROR', 'TEST_FAILURE'];
      const actions = await getActions(client, build_id);
      const out = [];
      for (const act of actions) {
        const counts = act.attributes?.issueCounts;
        if (counts && !types.some((t) => counts[ISSUE_COUNT_KEY[t]] > 0)) continue;
        const { data } = await client.getAll(`/v1/ciBuildActions/${act.id}/issues`, {}, 500);
        for (const issue of data) {
          const a = issue.attributes ?? {};
          if (!types.includes(a.issueType)) continue;
          out.push(prune({ action: act.attributes?.name, type: a.issueType, message: a.message, file: fileRef(a.fileSource), category: a.category }));
        }
      }
      out.sort((x, y) => types.indexOf(x.type) - types.indexOf(y.type));
      return { total: out.length, issues: out.slice(0, limit) };
    },
  },
  {
    name: 'get_test_results',
    description: 'Get test results of a build run. By default only failed tests, with message, file and failing devices.',
    inputSchema: {
      type: 'object',
      properties: { build_id: buildArg, only_failures: { type: 'boolean', default: true }, limit: { type: 'integer', minimum: 1, maximum: 500, default: 100 } },
      required: ['build_id'],
    },
    async handler({ build_id, only_failures = true, limit = 100 }, { client }) {
      const actions = (await getActions(client, build_id)).filter((a) => a.attributes?.actionType === 'TEST');
      const out = [];
      let total = 0;
      for (const act of actions) {
        const { data } = await client.getAll(`/v1/ciBuildActions/${act.id}/testResults`, {}, 2000);
        total += data.length;
        for (const t of data) {
          const a = t.attributes ?? {};
          if (only_failures && !FAILED_TEST.has(a.status)) continue;
          out.push(prune({
            action: act.attributes?.name,
            test: `${a.className}.${a.name}`,
            status: a.status,
            message: a.message,
            file: fileRef(a.fileSource),
            failingOn: (a.destinationTestResults ?? []).filter((d) => FAILED_TEST.has(d.status)).map((d) => `${d.deviceName} (${d.osVersion})`),
          }));
        }
      }
      return { testsRun: total, returned: Math.min(out.length, limit), results: out.slice(0, limit) };
    },
  },
  {
    name: 'list_artifacts',
    description: 'List the artifacts of a build run (logs, result bundles, archives). Use download_artifact to fetch one.',
    inputSchema: { type: 'object', properties: { build_id: buildArg }, required: ['build_id'] },
    async handler({ build_id }, { client }) {
      const actions = await getActions(client, build_id);
      const out = [];
      for (const act of actions) {
        const { data } = await client.getAll(`/v1/ciBuildActions/${act.id}/artifacts`, { 'fields[ciArtifacts]': ['fileType', 'fileName', 'fileSize'] });
        for (const art of data) {
          const a = art.attributes ?? {};
          out.push(prune({ id: art.id, action: act.attributes?.name, type: a.fileType, name: a.fileName, sizeMB: a.fileSize ? Math.round(a.fileSize / 1e5) / 10 : undefined }));
        }
      }
      return out;
    },
  },
  {
    name: 'read_build_logs',
    description: 'Read the logs of a build run without downloading anything: fetches the LOG_BUNDLE zips, then returns the lines matching a pattern (errors by default), or the tail of one log file.',
    inputSchema: {
      type: 'object',
      properties: {
        build_id: buildArg,
        action: id('Only actions whose name contains this text, e.g. "Test".'),
        pattern: { ...id('Case-insensitive regex for the lines to return. Default: error lines.'), maxLength: 200 },
        file: id('Return the end of the first log file whose path contains this text instead of matching lines.'),
        max_lines: { type: 'integer', minimum: 10, maximum: 1000, default: 200 },
      },
      required: ['build_id'],
    },
    async handler({ build_id, action, pattern, file, max_lines = 200 }, { client, fetchFile, maxDownloadMB }) {
      const re = new RegExp(pattern || DEFAULT_LOG_PATTERN, 'i');
      const actions = (await getActions(client, build_id)).filter((a) => !action || a.attributes?.name?.toLowerCase().includes(action.toLowerCase()));
      const out = { files: [], lines: [] };
      let fileCount = 0;
      // Log bundles come from a download host: bound what is inflated in total, not only per file (zip bombs).
      let budget = MAX_LOG_BYTES;
      const read = (entry) => {
        if (entry.size > budget) throw new Error(`Log bundles are larger than ${MAX_LOG_BYTES / 1e6} MB uncompressed: use "action" or "file" to narrow down.`);
        budget -= entry.size;
        return entry.read().toString('utf8');
      };
      for (const act of actions) {
        const { data } = await client.getAll(`/v1/ciBuildActions/${act.id}/artifacts`, { 'fields[ciArtifacts]': ['fileType', 'fileName', 'fileSize', 'downloadUrl'] });
        for (const art of data.filter((a) => a.attributes?.fileType === 'LOG_BUNDLE')) {
          const buf = await fetchArtifact(art.attributes, { fetchFile, maxDownloadMB });
          for (const entry of readZip(buf)) {
            if (entry.isDirectory || !TEXT_LOG.test(entry.name) || entry.size > 50e6) continue;
            const where = `${act.attributes?.name}/${entry.name}`;
            if (++fileCount <= MAX_LISTED_FILES) out.files.push({ file: where, sizeKB: Math.round(entry.size / 1024) });
            if (file && !out.tail && where.toLowerCase().includes(file.toLowerCase())) {
              out.tail = { file: where, lines: read(entry).split('\n').slice(-max_lines).map((l) => l.slice(0, 2000)) };
            } else if (!file && out.lines.length < max_lines) {
              read(entry).split('\n').forEach((line, i) => {
                // Only the start of a line is matched, to bound the cost of a pathological pattern.
                if (out.lines.length < max_lines && re.test(line.slice(0, 2000))) out.lines.push(`${where}:${i + 1}: ${line.trim().slice(0, 500)}`);
              });
            }
          }
        }
      }
      if (!fileCount) return { note: 'No log bundle found for this build (it may still be running, or have been cleaned up).' };
      if (fileCount > MAX_LISTED_FILES) out.moreFiles = fileCount - MAX_LISTED_FILES;
      if (file) delete out.lines;
      return out;
    },
  },
  {
    name: 'download_artifact',
    local: true,
    description: 'Download a build artifact (e.g. the LOG_BUNDLE zip) to a local folder and return its path. Unzip it with the shell to read the logs.',
    inputSchema: {
      type: 'object',
      properties: { artifact_id: id('Artifact id from list_artifacts.'), directory: id('Destination folder. Default: a temp folder.') },
      required: ['artifact_id'],
    },
    async handler({ artifact_id, directory }, { client, downloadDir, fetchFile, maxDownloadMB }) {
      const res = await client.get(`/v1/ciArtifacts/${artifact_id}`);
      const a = res.data?.attributes ?? {};
      // Pre-signed URL from Apple: no credentials are sent with this request.
      const body = await openArtifact(a, { fetchFile, maxDownloadMB });
      const dir = directory || join(downloadDir, artifact_id);
      await mkdir(dir, { recursive: true });
      const name = basename(String(a.fileName ?? ''));
      const file = join(dir, name && name !== '.' && name !== '..' ? name : `${artifact_id}.zip`);
      await pipeline(Readable.fromWeb(body), capped(maxDownloadMB), createWriteStream(file));
      return { path: file, type: a.fileType, sizeMB: Math.round((await stat(file)).size / 1e5) / 10 };
    },
  },
  {
    name: 'wait_for_build',
    description: 'Poll a build run until it completes or the timeout is reached (at most 30 minutes locally, 4 minutes as a hosted connector), then return its summary. Call again if it is still running.',
    inputSchema: {
      type: 'object',
      properties: {
        build_id: buildArg,
        timeout_minutes: { type: 'number', minimum: 1, maximum: 30, default: 15 },
        poll_seconds: { type: 'number', minimum: 10, maximum: 300, default: 30 },
      },
      required: ['build_id'],
    },
    async handler({ build_id, timeout_minutes = 15, poll_seconds = 30 }, { client, sleep, now, maxWaitMinutes }) {
      const deadline = now() + Math.min(timeout_minutes, maxWaitMinutes ?? 30) * 60_000;
      for (;;) {
        const run = await getRun(client, build_id);
        const done = !['PENDING', 'RUNNING'].includes(run.status);
        if (done || now() >= deadline) return { done, ...run, ...(done ? {} : { note: 'Still running: call wait_for_build again.' }) };
        await sleep(Math.max(poll_seconds, 10) * 1000);
      }
    },
  },
  {
    name: 'start_build',
    write: true,
    description: 'Start a build of a workflow on a branch, a tag or an open pull request. Without any of them, builds the repository default branch.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow: id('Workflow id or name.'),
        product: productArg,
        branch: id('Branch name, e.g. "main".'),
        tag: id('Tag name.'),
        pull_request: { type: 'integer', description: 'Pull request number.' },
        clean: { type: 'boolean', description: 'Clean build (no cached derived data).', default: false },
      },
      required: ['workflow'],
    },
    async handler({ workflow, product, branch, tag, pull_request, clean = false }, { client }) {
      if ([branch, tag, pull_request].filter((v) => v !== undefined && v !== '').length > 1) throw new Error('Pass only one of branch, tag or pull_request.');
      const workflowId = await resolveWorkflow(client, workflow, product);
      const repo = await client.get(`/v1/ciWorkflows/${workflowId}/repository`, { include: ['defaultBranch'], 'fields[scmGitReferences]': ['name', 'kind'] });
      const repoId = repo.data.id;
      const relationships = { workflow: { data: { type: 'ciWorkflows', id: workflowId } } };
      if (pull_request !== undefined) {
        const { data } = await client.getAll(`/v1/scmRepositories/${repoId}/pullRequests`, { 'fields[scmPullRequests]': ['number', 'isClosed'] }, 1000);
        const pr = data.find((p) => p.attributes?.number === Number(pull_request) && !p.attributes?.isClosed);
        if (!pr) throw new Error(`No open pull request #${pull_request} in this repository.`);
        relationships.pullRequest = { data: { type: 'scmPullRequests', id: pr.id } };
      } else {
        let refId = repo.data.relationships?.defaultBranch?.data?.id;
        if (branch || tag) {
          const kind = tag ? 'TAG' : 'BRANCH';
          const name = tag || branch;
          const { data } = await client.getAll(`/v1/scmRepositories/${repoId}/gitReferences`, { 'fields[scmGitReferences]': ['name', 'kind', 'isDeleted'] }, 5000);
          const ref = data.find((r) => r.attributes?.kind === kind && r.attributes?.name === name && !r.attributes?.isDeleted);
          if (!ref) throw new Error(`No ${kind.toLowerCase()} named "${name}" in this repository (Xcode Cloud only sees pushed refs).`);
          refId = ref.id;
        }
        if (!refId) throw new Error('Could not find the default branch: pass "branch".');
        relationships.sourceBranchOrTag = { data: { type: 'scmGitReferences', id: refId } };
      }
      const res = await client.request('POST', '/v1/ciBuildRuns', { body: { data: { type: 'ciBuildRuns', attributes: { clean }, relationships } } });
      return { result: 'Build started', ...summarizeRun(res.data, res.included) };
    },
  },
  {
    name: 'rerun_build',
    write: true,
    description: 'Start a new build from an existing build run (same workflow, same commit), like "Rebuild" in App Store Connect.',
    inputSchema: {
      type: 'object',
      properties: { build_id: buildArg, clean: { type: 'boolean', default: false } },
      required: ['build_id'],
    },
    async handler({ build_id, clean = false }, { client }) {
      const res = await client.request('POST', '/v1/ciBuildRuns', {
        body: { data: { type: 'ciBuildRuns', attributes: { clean }, relationships: { buildRun: { data: { type: 'ciBuildRuns', id: build_id } } } } },
      });
      return { result: 'Build started', ...summarizeRun(res.data, res.included) };
    },
  },
  ...appStoreTools,
];

export const defaultDownloadDir = () => join(tmpdir(), 'xcode-cloud-mcp');
