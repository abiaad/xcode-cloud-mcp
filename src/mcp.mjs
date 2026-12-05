// Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0), written by hand to avoid any dependency.
// Implements: initialize, ping, tools/list, tools/call. Everything else answers "method not found".
import { createInterface } from 'node:readline';

export const SERVER_INFO = { name: 'xcode-cloud-mcp', version: '0.1.0' };
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

const INSTRUCTIONS = `Xcode Cloud (App Store Connect API).
Typical loop when a build fails: list_builds → get_build → get_build_issues (and get_test_results for test failures) → fix the code → push or start_build / rerun_build → wait_for_build.
For logs: read_build_logs (error lines by default, or the end of one file).`;

export function createHandler({ tools, ctx }) {
  const visible = tools.filter((t) => (!t.write || ctx.allowWrite) && !(t.local && ctx.remote));
  const byName = new Map(visible.map((t) => [t.name, t]));

  async function callTool({ name, arguments: args = {} }) {
    const tool = byName.get(name);
    if (!tool) {
      const hidden = tools.find((t) => t.name === name);
      throw Object.assign(new Error(hidden ? `${name} is disabled: set XCC_ALLOW_WRITE=1 to allow starting builds.` : `Unknown tool: ${name}`), { code: -32602 });
    }
    for (const key of tool.inputSchema.required ?? []) {
      if (args[key] === undefined || args[key] === '') return toolError(`Missing argument: ${key}`);
    }
    for (const [key, value] of Object.entries(args)) {
      if (key.endsWith('_id') && !SAFE_ID.test(String(value))) return toolError(`Invalid ${key}: ${value}`);
    }
    try {
      const result = await tool.handler(args, ctx);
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
