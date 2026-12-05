#!/usr/bin/env node
// Entry point: `node bin/xcode-cloud-mcp.mjs` (started by Claude Code, see README).
import { AscClient, loadConfig } from '../src/asc.mjs';
import { createHandler, serveStdio } from '../src/mcp.mjs';
import { defaultDownloadDir, tools } from '../src/tools.mjs';

const env = process.env;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Credentials are read on the first tool call, so a missing key shows up as a readable tool error.
const client = new AscClient({ config: () => loadConfig(env) });

const handle = createHandler({
  tools,
  ctx: {
    client,
    allowWrite: env.XCC_ALLOW_WRITE === '1',
    sleep,
    now: () => Date.now(),
    downloadDir: env.XCC_DOWNLOAD_DIR || defaultDownloadDir(),
    maxDownloadMB: Number(env.XCC_MAX_DOWNLOAD_MB) || 500,
    fetchFile: (url, init) => fetch(url, init),
  },
});

serveStdio(handle);
process.stderr.write(`xcode-cloud-mcp ready (write tools ${env.XCC_ALLOW_WRITE === '1' ? 'enabled' : 'disabled'})\n`);
