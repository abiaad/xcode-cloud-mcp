// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0), written by hand to avoid any dependency.
// Implements: initialize, ping, tools/list, tools/call. Everything else answers "method not found".
import { createInterface } from 'node:readline';

export const SERVER_INFO = { name: 'xcode-cloud-mcp', version: '0.1.0' };
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_STRING = 1000;

const INSTRUCTIONS = `Xcode Cloud (App Store Connect API).
Typical loop when a build fails: list_builds → get_build → get_build_issues (and get_test_results for test failures) → fix the code → push or start_build / rerun_build → wait_for_build.
For logs: read_build_logs (error lines by default, or the end of one file).
TestFlight: list_testflight_builds, list_beta_feedback → get_crash_log for a tester crash. App Store: list_reviews, get_release_status.
reply_to_review publishes publicly: always show the exact reply to the user and wait for their approval before calling it.`;

export function createHandler({ tools, ctx }) {
  const visible = tools.filter((t) => (!t.write || ctx.allowWrite) && !(t.local && ctx.remote));
  const byName = new Map(visible.map((t) => [t.name, t]));

  async function callTool({ name, arguments: args = {} }) {
    const tool = byName.get(name);
    if (!tool) {
      const hidden = tools.find((t) => t.name === name);
      throw Object.assign(new Error(hidden ? `${name} is disabled: set XCC_ALLOW_WRITE=1 to allow starting builds.` : `Unknown tool: ${name}`), { code: -32602 });
    }
    const checked = checkArgs(tool.inputSchema, args);
    if (typeof checked === 'string') return toolError(checked);
    try {
      const result = await tool.handler(checked, ctx);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return toolError(err.message);
    }
  }

  /** Handles one parsed JSON-RPC message. Returns the response object, or undefined for notifications. */
  return async function handle(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return msg?.id !== undefined ? rpcError(msg.id, -32600, 'Invalid request') : undefined;
    }
    const isNotification = msg.id === undefined || msg.id === null;
    try {
      let result;
      switch (msg.method) {
        case 'initialize': {
          const requested = msg.params?.protocolVersion;
          result = {
            protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions: INSTRUCTIONS,
          };
          break;
        }
        case 'ping':
          result = {};
          break;
        case 'tools/list':
          result = { tools: visible.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
          break;
        case 'tools/call':
          result = await callTool(msg.params ?? {});
          break;
        default:
          if (isNotification) return undefined; // e.g. notifications/initialized, notifications/cancelled
          return rpcError(msg.id, -32601, `Method not found: ${msg.method}`);
      }
      return isNotification ? undefined : { jsonrpc: '2.0', id: msg.id, result };
    } catch (err) {
      return isNotification ? undefined : rpcError(msg.id, err.code ?? -32603, err.message);
    }
  };
}

/**
 * Checks tool arguments against the tool's inputSchema (type, minimum, maximum, maxLength, required) and ids against
 * SAFE_ID, so handlers only see the declared, well-typed arguments. Returns the cleaned arguments or an error message.
 * Unknown arguments and nulls are dropped.
 */
export function checkArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Arguments must be an object.';
  const out = {};
  for (const [key, spec] of Object.entries(schema.properties ?? {})) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    const ok = spec.type === 'string' ? typeof value === 'string' && value.length <= (spec.maxLength ?? MAX_STRING)
      : spec.type === 'integer' ? Number.isInteger(value)
      : spec.type === 'number' ? Number.isFinite(value)
      : spec.type === 'boolean' ? typeof value === 'boolean'
      : false;
    if (!ok) return `Invalid ${key}: expected ${spec.type}${spec.type === 'string' ? ` of at most ${spec.maxLength ?? MAX_STRING} characters` : ''}.`;
    if ((spec.minimum !== undefined && value < spec.minimum) || (spec.maximum !== undefined && value > spec.maximum)) {
      return `Invalid ${key}: must be between ${spec.minimum ?? '-∞'} and ${spec.maximum ?? '∞'}.`;
    }
    if (spec.enum && !spec.enum.includes(value)) return `Invalid ${key}: must be one of ${spec.enum.join(', ')}.`;
    if (key.endsWith('_id') && !SAFE_ID.test(value)) return `Invalid ${key}.`;
    out[key] = value;
  }
  for (const key of schema.required ?? []) {
    if (out[key] === undefined || out[key] === '') return `Missing argument: ${key}`;
  }
  return out;
}

const toolError = (text) => ({ content: [{ type: 'text', text }], isError: true });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** Wires a handler to stdin/stdout. Logs go to stderr only: stdout is reserved for the protocol. */
export function serveStdio(handle, { input = process.stdin, output = process.stdout } = {}) {
  const send = (obj) => output.write(JSON.stringify(obj) + '\n');
  const rl = createInterface({ input, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return send(rpcError(null, -32700, 'Parse error'));
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    const replies = (await Promise.all(batch.map(handle))).filter(Boolean);
    if (Array.isArray(msg)) {
      if (replies.length) send(replies);
    } else if (replies[0]) send(replies[0]);
  });
  return rl;
}
