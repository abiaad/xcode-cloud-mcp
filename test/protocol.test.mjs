// End-to-end over stdio: spawns the real server like Claude Code does.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/xcode-cloud-mcp.mjs', import.meta.url));

function startServer(env) {
  const child = spawn(process.execPath, [BIN], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
  });
  let next = 1;
  return {
    child,
    rpc(method, params) {
      const id = next++;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      return new Promise((resolve) => pending.set(id, resolve));
    },
    notify(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    },
    stop: () => child.kill(),
  };
}

test('MCP handshake, tool listing and a readable config error', async () => {
  const s = startServer({ XCC_ALLOW_WRITE: '1' });
  try {
    const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'xcode-cloud-mcp');
    assert.deepEqual(init.result.capabilities, { tools: {} });
    s.notify('notifications/initialized');

    const list = await s.rpc('tools/list', {});
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      'list_products', 'list_workflows', 'list_builds', 'get_build', 'get_build_issues', 'get_test_results',
      'list_artifacts', 'read_build_logs', 'download_artifact', 'wait_for_build', 'start_build', 'rerun_build',
      'list_apps', 'list_testflight_builds', 'list_beta_feedback', 'get_crash_log', 'list_reviews', 'reply_to_review', 'get_release_status',
    ]);
    for (const t of list.result.tools) assert.equal(t.inputSchema.type, 'object');

    const call = await s.rpc('tools/call', { name: 'list_products', arguments: {} });
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /Missing configuration: ASC_KEY_ID, ASC_ISSUER_ID/);

    assert.deepEqual((await s.rpc('ping')).result, {});
    assert.equal((await s.rpc('resources/list')).error.code, -32601);
  } finally {
    s.stop();
  }
});

test('unknown protocol versions fall back to the latest supported one', async () => {
  const s = startServer({});
  try {
    const init = await s.rpc('initialize', { protocolVersion: '1999-01-01' });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    const list = await s.rpc('tools/list', {});
    assert.ok(!list.result.tools.some((t) => t.name === 'start_build'), 'write tools hidden by default');
  } finally {
    s.stop();
  }
});
