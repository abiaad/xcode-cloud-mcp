# xcode-cloud-mcp

A small MCP server that lets Claude read and drive **Xcode Cloud**, and follow **TestFlight** and the **App Store**, through the official App Store Connect API: list builds, read errors and failed tests, download logs, start or rerun a build, and wait for the result.

## Why this one

It is built to be audited in ten minutes:

- **Zero dependencies.** Plain JavaScript run by Node (≥ 20). No `npm install`, no lockfile, no supply chain. The MCP protocol (JSON-RPC over stdio) is implemented by hand in `src/mcp.mjs`.
- **One host.** API calls only go to `https://api.appstoreconnect.apple.com`; any other origin, including in pagination links, is refused (`src/asc.mjs`). Redirects are refused. The hosted mode also talks to GitHub, only to check who signs in.
- **The key is never exposed.** The `.p8` key only signs short-lived tokens (15 min); it is never logged or returned. In local mode it never leaves your Mac; in hosted mode it is a Vercel secret.
- **Artifact downloads** use the pre-signed URL Apple returns, without any credential attached, over https only, capped on the bytes actually received, and file names are reduced to their base name.
- **Tool arguments are checked** against each tool's schema (types, ranges, string lengths) before anything runs; ids must be plain `[A-Za-z0-9_-]`.
- **Write tools are opt-in.** `start_build` and `rerun_build` only exist when `XCC_ALLOW_WRITE=1`.

Two ways to run the same code:

- **Local** (stdio) for Claude Code: the key stays on your Mac. See *Local setup*.
- **Hosted connector** on Vercel, usable from the Claude apps (phone included): see *Hosted connector*.

Files: `src/asc.mjs` (Apple auth + HTTP), `src/tools.mjs` (tools), `src/mcp.mjs` (MCP protocol), `src/http.mjs` (hosted mode: MCP over HTTP + OAuth), `src/zip.mjs` (log bundle reader), `bin/` and `api/` (entry points).

## Local setup

1. **Create an API key** in App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys.
   - Give it the **Developer** role (least privilege). If starting builds answers 403, use **App Manager**. Reading and answering customer reviews, and possibly TestFlight feedback, may need **App Manager** or **Customer Support**: a 403 on those tools means the role is too narrow.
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
| `XCC_MAX_DOWNLOAD_MB` | no | Download size cap, default 500 (200 hosted) |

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
   | `PUBLIC_URL` | the Vercel URL (no trailing slash). Set it: otherwise the OAuth URLs are built from the request's host |
   | `XCC_ALLOW_WRITE` | `1` to allow starting builds |

4. **Add the connector** in Claude: Settings → Connectors → Add custom connector → URL `<Vercel URL>/mcp`. Claude registers itself, the server asks you to confirm (*Continue with GitHub*), GitHub signs you in, and the tools appear.

Hosted limits: `download_artifact` is not offered (use `read_build_logs`), and `wait_for_build` waits at most 4 minutes per call (Vercel stops the function at 300 s).

### Security notes (hosted)

- **Who gets in.** Only the GitHub account with id `ALLOWED_GITHUB_ID`; the id is checked at sign-in and again on every token use, so changing it revokes all tokens. The GitHub token obtained at sign-in has no scope, is used once to read `GET /user`, and is not stored.
- **Confirmation page.** GitHub does not prompt again once its OAuth app is authorized, so the server shows its own *Continue with GitHub* page. It only proceeds with a cookie set by that page in the same browser, which a link or a form from another site cannot provide. Only continue when you just added the connector yourself.
- **Clients.** Anyone can register a client (nothing is stored), but only with Claude's callback or a loopback redirect URI, and a client can only use the redirect URIs it registered.
- **Trade-offs of the stateless design** (documented, not fixed):
  - an authorization code can be redeemed more than once during its 5 minutes, but only together with the PKCE verifier that only the client holds;
  - refresh tokens (30 days) are not rotated and cannot be revoked one by one. To log everything out, change `AUTH_SECRET` (or the GitHub client secret when `AUTH_SECRET` is not set), or `ALLOWED_GITHUB_ID`.
- **Write access.** With `XCC_ALLOW_WRITE=1`, a token can start builds (which uses Xcode Cloud compute hours). Leave it out for a read-only connector.
- **Limits against oversized or hostile data.** Pagination stops on empty pages; downloads are capped on the bytes received and refused if redirected away from https; `read_build_logs` inflates at most 300 MB of log text per call and lists at most 200 files.
- **`read_build_logs` patterns** are JavaScript regular expressions (max 200 characters, matched against the first 2000 characters of each line). A pathological pattern can still keep the function busy until Vercel stops it (300 s); only the signed-in owner can call tools.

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
| `list_apps` | Apps of the account |
| `list_testflight_builds` | Latest TestFlight builds: version, build number, processing and beta review states, expiry |
| `list_beta_feedback` | Tester feedback: crashes and screenshot feedback, with comment, build, tester, device, screenshot links |
| `get_crash_log` | The crash log of a tester crash |
| `list_reviews` | App Store reviews (filter by rating, unanswered only) with the published reply |
| `reply_to_review` | Write tool: publishes a reply to a review (public). Claude must get the exact text approved first |
| `get_release_status` | App Store versions and review submissions with their state (the rejection message itself is not in the API) |

Workflows and products can be given by name; apps by name, bundle id or id. The typical loop: `list_builds` → `get_build_issues` / `get_test_results` → fix → push or `rerun_build` → `wait_for_build`.

## Limits

- The API has no endpoint to cancel a build.
- `wait_for_build` blocks the tool call while it polls. If Claude Code times out first, lower `timeout_minutes` or raise `MCP_TOOL_TIMEOUT`.

## Development

```sh
npm test   # node:test, no network: Apple and GitHub are mocked, the protocol test spawns the real server
```

If the key leaks or you have a doubt: revoke it in App Store Connect. For the hosted connector, also regenerate the GitHub client secret (or change `AUTH_SECRET`) to log every client out.
