# xcode-cloud-mcp

A small MCP server that lets Claude Code read and drive **Xcode Cloud** through the official App Store Connect API: list builds, read errors and failed tests, download logs, start or rerun a build, and wait for the result.

## Why this one

It is built to be audited in ten minutes:

- **Zero dependencies.** Plain JavaScript run by Node (≥ 20). No `npm install`, no lockfile, no supply chain. The MCP protocol (JSON-RPC over stdio) is implemented by hand in `src/mcp.mjs`.
- **One host.** API calls only go to `https://api.appstoreconnect.apple.com`; any other origin, including in pagination links, is refused (`src/asc.mjs`). Redirects are refused.
- **The key never leaves your Mac.** The `.p8` key is read locally and only used to sign short-lived tokens (15 min). It is never logged or returned.
- **Artifact downloads** use the pre-signed URL Apple returns, without any credential attached, and file names are reduced to their base name.
- **Write tools are opt-in.** `start_build` and `rerun_build` only exist when `XCC_ALLOW_WRITE=1`.

About 600 lines in total: `src/asc.mjs` (auth + HTTP), `src/tools.mjs` (tools), `src/mcp.mjs` (protocol), `bin/` (entry points).

## Setup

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
| `download_artifact` | Downloads one (e.g. `LOG_BUNDLE`) and returns the local path |
| `wait_for_build` | Polls until the build completes (max 30 min per call) |
| `start_build` | Starts a workflow on a branch, tag, open PR, or the default branch |
| `rerun_build` | Starts a new build from an existing one |

Workflows and products can be given by name. The typical loop: `list_builds` → `get_build_issues` / `get_test_results` → fix → push or `rerun_build` → `wait_for_build`.

## Limits

- The API has no endpoint to cancel a build.
- Full logs only exist as a zip artifact (`LOG_BUNDLE`): download it, then unzip it in the shell.
- `wait_for_build` blocks the tool call while it polls. If Claude Code times out first, lower `timeout_minutes` or raise `MCP_TOOL_TIMEOUT`.

## Development

```sh
npm test   # node:test, no network: the API is mocked, the protocol test spawns the real server
```

If the key leaks or you have a doubt: revoke it in App Store Connect; nothing else is needed.
