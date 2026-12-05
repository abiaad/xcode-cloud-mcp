# xcode-cloud-mcp

A small MCP server that lets Claude read and drive **Xcode Cloud** through the official App Store Connect API: list builds, read errors and failed tests, download logs, start or rerun a build, and wait for the result.

## Why this one

It is built to be audited in ten minutes:

- **Zero dependencies.** Plain JavaScript run by Node (≥ 20). No `npm install`, no lockfile, no supply chain. The MCP protocol (JSON-RPC over stdio) is implemented by hand in `src/mcp.mjs`.
- **One host.** API calls only go to `https://api.appstoreconnect.apple.com`; any other origin, including in pagination links, is refused (`src/asc.mjs`). Redirects are refused. The hosted mode also talks to GitHub, only to check who signs in.
- **The key is never exposed.** The `.p8` key only signs short-lived tokens (15 min); it is never logged or returned. In local mode it never leaves your Mac; in hosted mode it is a Vercel secret.
- **Artifact downloads** use the pre-signed URL Apple returns, without any credential attached, and file names are reduced to their base name.
- **Write tools are opt-in.** `start_build` and `rerun_build` only exist when `XCC_ALLOW_WRITE=1`.

Two ways to run the same code:

- **Local** (stdio) for Claude Code: the key stays on your Mac. See *Local setup*.
- **Hosted connector** on Vercel, usable from the Claude apps (phone included): see *Hosted connector*.

Files: `src/asc.mjs` (Apple auth + HTTP), `src/tools.mjs` (tools), `src/mcp.mjs` (MCP protocol), `src/http.mjs` (hosted mode: MCP over HTTP + OAuth), `src/zip.mjs` (log bundle reader), `bin/` and `api/` (entry points).

## Local setup

1. **Create an API key** in App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys.
   - Give it the **Developer** role (least privilege). If starting builds answers 403, use **App Manager**.
   - Name it after this tool, so you can revoke it alone.
   - Download the `.p8` (only possible once) and note the **Key ID** and the **Issuer ID**.

2. **Store the key** outside any repository:

   ```sh
   mkdir -p ~/.config/xcode-cloud-mcp
   mv ~/Downloads/AuthKey_XXXXXXXXXX.p8 ~/.config/xcode-cloud-mcp/
   chmod 600 ~/.config/xcode-cloud-mcp/AuthKey_*.p8
   ```

3. **Check the key** (lists your Xcode Cloud products):

   ```sh
   ASC_KEY_ID=XXXXXXXXXX ASC_ISSUER_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx \
   ASC_PRIVATE_KEY_PATH=~/.config/xcode-cloud-mcp/AuthKey_XXXXXXXXXX.p8 \
   npm run check
   ```

4. **Register it in Claude Code** for all projects:

   ```sh
   claude mcp add xcode-cloud --scope user \
     -e ASC_KEY_ID=XXXXXXXXXX \
     -e ASC_ISSUER_ID=xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx \
     -e ASC_PRIVATE_KEY_PATH=$HOME/.config/xcode-cloud-mcp/AuthKey_XXXXXXXXXX.p8 \
     -e XCC_ALLOW_WRITE=1 \
     -- node "$PWD/bin/xcode-cloud-mcp.mjs"
   ```

   Drop `XCC_ALLOW_WRITE=1` for read-only. Restart Claude Code, then `/mcp` should show `xcode-cloud` connected.

| Variable | Required | Meaning |
|---|---|---|
| `ASC_KEY_ID` | yes | Key ID |
| `ASC_ISSUER_ID` | yes | Issuer ID (top of the API keys page) |
| `ASC_PRIVATE_KEY_PATH` | yes* | Path to the `.p8` file (`~` allowed) |
| `ASC_PRIVATE_KEY` | yes* | PEM content instead of a path |
| `XCC_ALLOW_WRITE` | no | `1` exposes `start_build` and `rerun_build` |
| `XCC_DOWNLOAD_DIR` | no | Where artifacts go (default: a temp folder) |
| `XCC_MAX_DOWNLOAD_MB` | no | Download size cap, default 500 |

## Hosted connector (Claude apps)

The server runs as one Vercel function. It is its own OAuth server and delegates sign-in to GitHub: **only the GitHub account whose numeric user id is `ALLOWED_GITHUB_ID` gets a token**, everyone else is refused. The id is used rather than the login because a login can be renamed and then registered by someone else; the id never changes. Nothing is stored: clients, codes and tokens are encrypted (access tokens last 1 h, refresh tokens 30 days). The encryption key is `AUTH_SECRET` if set, otherwise it is derived from `GITHUB_CLIENT_SECRET` and `ASC_PRIVATE_KEY`. Changing that key or `ALLOWED_GITHUB_ID` revokes every token at once.

1. **Import the repo in Vercel** (no build step, no framework). Note the production URL, e.g. `https://xcode-cloud-mcp-xxx.vercel.app`.
2. **Create a GitHub OAuth App** (GitHub → Settings → Developer settings → OAuth Apps → New): homepage = the Vercel URL, callback = `<Vercel URL>/github/callback`. Generate a client secret.
3. **Set the environment variables** in Vercel (Production), then redeploy:

   | Variable | Value |
   |---|---|
   | `ASC_KEY_ID`, `ASC_ISSUER_ID` | from App Store Connect |
   | `ASC_PRIVATE_KEY` | the whole content of the `.p8` file, mark it *Sensitive* |
   | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | from step 2 (secret marked *Sensitive*) |
   | `ALLOWED_GITHUB_ID` | your numeric GitHub user id: `gh api users/<your login> --jq .id` |
   | `AUTH_SECRET` | optional: `openssl rand -base64 48`, marked *Sensitive* (derived from the two secrets above if absent) |
   | `PUBLIC_URL` | the Vercel URL (no trailing slash) |
   | `XCC_ALLOW_WRITE` | `1` to allow starting builds |

4. **Add the connector** in Claude: Settings → Connectors → Add custom connector → URL `<Vercel URL>/mcp`. Claude registers itself, the server asks you to confirm (*Continue with GitHub*), GitHub signs you in, and the tools appear.

Hosted limits: `download_artifact` is not offered (use `read_build_logs`), and `wait_for_build` waits at most 4 minutes per call (Vercel stops the function at 300 s).

## Tools

| Tool | What it does |
|---|---|
| `list_products` | Xcode Cloud products |
| `list_workflows` | Workflows of a product (id or name; optional if there is only one product) |
| `list_builds` | Recent build runs, newest first: status, branch / PR, commit, issue counts |
| `get_build` | One build run with its actions (build, test, analyze, archive) |
| `get_build_issues` | Errors and test failures with file:line (warnings on request) |
| `get_test_results` | Failed tests, message, file:line, failing devices |
| `list_artifacts` | Logs, result bundles, archives of a build |
| `read_build_logs` | Opens the log bundles and returns the error lines, or the end of one log file |
| `download_artifact` | Local only: downloads an artifact and returns the local path |
| `wait_for_build` | Polls until the build completes (max 30 min per call) |
| `start_build` | Starts a workflow on a branch, tag, open PR, or the default branch |
| `rerun_build` | Starts a new build from an existing one |

Workflows and products can be given by name. The typical loop: `list_builds` → `get_build_issues` / `get_test_results` → fix → push or `rerun_build` → `wait_for_build`.

## Limits

- The API has no endpoint to cancel a build.
- `wait_for_build` blocks the tool call while it polls. If Claude Code times out first, lower `timeout_minutes` or raise `MCP_TOOL_TIMEOUT`.

## Development

```sh
npm test   # node:test, no network: Apple and GitHub are mocked, the protocol test spawns the real server
```

If the key leaks or you have a doubt: revoke it in App Store Connect. For the hosted connector, also regenerate the GitHub client secret (or change `AUTH_SECRET`) to log every client out.
