// Vercel entry point. vercel.json rewrites every path here with ?path=<original path>.
import { AscClient, loadConfig } from '../src/asc.mjs';
import { createApp } from '../src/http.mjs';
import { createHandler } from '../src/mcp.mjs';
import { tools } from '../src/tools.mjs';

let app;
function getApp() {
  if (!app) {
    const env = process.env;
    const handle = createHandler({
      tools,
      ctx: {
        client: new AscClient({ config: () => loadConfig(env) }),
        allowWrite: env.XCC_ALLOW_WRITE === '1',
        remote: true,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: () => Date.now(),
        maxWaitMinutes: 4, // the function is stopped after 300 s
        maxDownloadMB: Number(env.XCC_MAX_DOWNLOAD_MB) || 200,
        fetchFile: (url, init) => fetch(url, init),
      },
    });
    app = createApp({ handle, env });
  }
  return app;
}

async function serve(request) {
  let handler;
  try {
    handler = getApp();
  } catch (err) {
    // Configuration errors only name missing or invalid variables, never their values.
    return new Response(`Server misconfigured: ${err.message}`, { status: 500 });
  }
  try {
    const url = new URL(request.url);
    const path = url.searchParams.get('path') ?? url.pathname;
    return await handler(request, path.startsWith('/') ? path : `/${path}`);
  } catch (err) {
    console.error(err);
    return new Response('Internal error', { status: 500 });
  }
}

export const GET = serve;
export const POST = serve;
export const DELETE = serve;
