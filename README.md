# Foundation Web & Linux Desktop App (`fdn-ui-webapp`)

[The Foundation Philosophy](MANIFESTO.md) · [Release notes](CHANGELOG.md) · [Foundation Community License 1.0](LICENSE)

Foundation is source-available. You can self-host it, adapt it privately, and
sell the work your team produces. You can share copies for free under the
same terms. Selling Foundation or a modified version, or charging for hosted
access to either, requires separate written permission. Earlier versions
retain the licenses under which they were released.

The web app runs on **localhost (`127.0.0.1`)** and ships as an Electron app
for **Linux (Ubuntu)** in `.deb` and AppImage formats. It uses the installed
Foundation `agent-cli`. The [source reference](foundation-source.json) records
the original Foundation 0.3.84 baseline and does not select or install a runtime.

## Task priorities

P1 is highest and P4 is lowest. Focus groups, board lanes and the list put
P1 first. New tasks default to P3. Use **Edit** to change an existing priority.
Changing priority alone preserves the task specification and its approval.

Older versions offered a fifth priority and labelled 1 highest even though
the scheduler accepted ranks 1 through 4 and ran rank 4 first. Existing
tasks keep their scheduling order. The app shows ranks 4, 3, 2 and 1 as
P1, P2, P3 and P4 respectively. The CLI, stored proposals and technical
JSON retain those numeric ranks. If you entered 1 using the old editor
and wanted the highest urgency, choose P1 in the updated editor.

## Completion modes and project support

When creating a project task, choose **Collaborative**, **Finish it** or
**Review only**. Existing tasks default to Collaborative. On an eligible open
task, the Founder or a project delegate can select **Finish it**, pick the owner
or another mode, and publish against the displayed revision. Finish it keeps
the assignee responsible until the outcome is resolved. Review only returns
an assessment with agent tools disabled. Changing mode preserves priority and
requires fresh readiness. Choose **Review readiness** separately when eligible.
Finish it never approves a task or marks it done.

Use **Request support** on a Finish it task to describe a missing capability,
the outcome and the evidence needed. The project delegate coordinates the
linked task. Its priority follows the parent unless a delegate uses **Edit**
on the support task to override priority. **Use parent priority** restores
inheritance. The owner can resume once the request is accepted and all other
requirements are satisfied. Dismissing a request can cancel unfinished work
and releases that dependency without accepting the result.

- **Projects → Support routing** lets project leadership define capability
  pools. Select eligible agents and opt into automatic assignment per route.
  A project without routes uses delegate scheduling. Routing never grants
  access or changes a task's approval policy.
- **Tasks → Focus** shows loaded requests needing coordination in priority
  order. Open either end of a request to inspect its owner, assigned helper,
  status, escalations and accepted evidence. Repeated handoffs or rework can
  trigger a suggestion to choose one owner.
- In connected Founder chat, identify the task and owner, for example
  “Have the current assignee finish it on this task.” The assistant needs
  enough context to resolve the task before proposing a change.

These operations require a Foundation server, worker and local CLI with
completion-mode support. Upgrade those components before using new actions.
Older records remain readable. Preview mode simulates requests locally and
leaves them for manual scheduling because it has no live workers.

## Foundation version history

Open **Account → Diagnostics & maintenance → Version history**. Releases shows
the latest 50 entries. Use Older and Newer for adjacent pages. Type a version
prefix for up to eight suggestions, then compare changes after one version
through another. Overview groups milestones. Upgrade impact shows entries
with migration guidance. All three views use bounded server queries.

Version history requires **Foundation `agent-cli` 0.3.99 or later**. A
Foundation server running 0.3.99 or later provides the complete archive.

While a local identity is connected, a temporary server outage can show the
exact previously viewed page with its saved time. The private local cache
retains at most 32 pages of up to 512 KiB apiece across identities. Access
requires the same instance, agent, device and generation. Prefix searches
are never saved. A missing first page can fall back to the CLI's recent
bundled history. The viewer labels that source and its available range.
Reload retries the server from the first page.

## Architecture

- **Frontend (`src/`)**: React 19, TypeScript, Vite, Lucide icons, xterm.js, and bundled `@novnc/novnc`.
- **Shared Core (`shared/`)**: Portable TypeScript parity with `FoundationCore` — DTOs, exact `agent-cli` command builders, `HumanWritePolicy`, `ChatCommandPolicy`, named entity links (`@ID` / `@{ID}` / `@{Name}` -> `foundation://entity/<id>`), and deterministic `PreviewCLI` in-memory dataset.
- **Localhost-Only Backend Bridge (`server/`)**:
  - Strictly binds `http.Server` to `127.0.0.1` (never `0.0.0.0` or LAN interfaces).
  - Validates `remoteAddress`, `Host`, and `Origin` headers on both HTTP and WebSocket upgrades, returning `403 Forbidden` for any non-loopback request.
  - Manages persistent `agent-cli observe` JSON-lines subscriptions (protocol 1, API/schema 2), serialized CLI mutations with durable `ui_<uuid>` operation proposals in owner-only storage (`0700`/`0600` under `~/.local/share/foundation-ui`), Founder AI Chat multi-step execution, and protected interactive PTY/VNC sessions.
- **Electron Linux Desktop Shell (`electron/`)**:
  - Context-isolated (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`) native window with embedded ephemeral loopback server (`127.0.0.1:0`), strict loopback navigation guards, native file dialogs, and keyboard shortcuts (`Ctrl+[`, `Ctrl+0..7`, `Ctrl+Shift+K/M/T`, `Ctrl+R`).
  - Configured in [electron-builder.yml](electron-builder.yml) to build Ubuntu **`.deb`** and **`AppImage`** packages (`x64` and `arm64`).

## Implemented Workspaces

- **Connection & Preview Mode**: Connect to an installed local `agent-cli` + optional config JSON, or launch zero-dependency **Preview Mode** with fictional actors (Mira Founder, Atlas, Ember), 60 discussion entries per task, 144 messages & rooms, shared files, publications, credit usage, telemetry, and diagnostics.
- **Tasks**: Focus (Awaiting Verification, Pending Mentions, Assigned to Me), Board (Backlog, To Do, In Progress, Awaiting Verification, Done, Closed), and List views with per-actor Saved Filters, pinned status banner, metadata inspector, recurring schedules/occurrences, and unified Activity timeline (Comments, Worklogs, Runs).
- **Realtime Messages & Founder AI Chat**: 1:1 Direct, Group, and Project rooms with unread/`@` mention badges, reply quotes, verified `foundation-file://` inline previews, read receipts, protected agent alerts & **Help NAME** actions, and pinned Founder-only AI assistant (`Copilot`, `Codex`, `Antigravity CLI`, local `Ollama`) with executed action cards and explicit `Allow & Run` / `Deny` destructive confirmations.
- **Agents & Projects**: Hardware/software telemetry, preferred authenticated provider/model defaults, mode controls, per-agent credit summary, global/project **Announcements**, and Founder **Add Agent** (direct or Foundation-relayed SSH in protected terminal).
- **Library**: Finder-style **Files** explorer (Locations sidebar, Icons/List views, Preview Inspector, Upload & Share, Grants/Publish/Delete), **Shared Notes** (Company/Project/Agent), **Publications** (Diaries, Skills & Ideas with immutable versions), **Activity**, and local-only **Private Knowledge**.
- **Account & System**: Founder **Credit Usage** date-range explorer, **Sessions & Assistance** (tmux terminal + bundled loopback noVNC), **Providers & Preferences** (install/login PTY), **Workspaces & Inventory**, **Founder Devices**, **Per-Agent Diagnostics & Recovery** + exact `ui_...` proposal reconciliation, and **Offline Guide**.

## Development & Build Commands

```sh
npm install
```

### Run localhost-only web app (dev)

Starts the loopback backend on `http://127.0.0.1:4177` and Vite on `http://127.0.0.1:5173`:

```sh
npm run dev
# Open http://127.0.0.1:5173 (or http://127.0.0.1:5173/?preview=1 for preview mode)
```

### Run localhost-only production web server

```sh
npm run start:web
# Serves built UI + API strictly on http://127.0.0.1:4177
```

### Manage the webapp via standalone CLI (`fdn-ui-web`)

For users who prefer using their own web browser instead of Electron, `fdn-ui-web` packages the complete localhost server and embedded web UI into a single executable binary with service lifecycle commands:

```sh
# Build standalone native executable (bundles web UI + server + CLI into release/fdn-ui-web-<os>-<arch>)
npm run build:cli:executable

# Or cross-target Linux x64 / arm64:
npm run build:web && node scripts/build-cli-executable.mjs --target linux-x64
npm run build:web && node scripts/build-cli-executable.mjs --target linux-arm64
```

CLI usage:

```sh
fdn-ui-web start --open              # Start localhost server (127.0.0.1:4177) in background & open browser
fdn-ui-web start --port 4177 --preview  # Start in Preview mode without opening a browser
fdn-ui-web status                    # Show running status, PID, localhost URL, and log path
fdn-ui-web url                       # Print the active localhost URL
fdn-ui-web open                      # Open the running localhost URL in your default browser
fdn-ui-web open --start              # Start service if needed, then open in browser
fdn-ui-web logs --lines 50           # Show recent server logs (add --follow to stream)
fdn-ui-web restart                   # Restart the background service
fdn-ui-web stop                      # Stop the localhost server cleanly
```

### Run Electron desktop app locally

```sh
npm run start:electron          # Live mode
npm run start:electron:preview  # Preview mode
```

### Build native Linux (Ubuntu) Electron packages (`.deb` and `AppImage`)

```sh
npm run dist:linux
# Or x64 only:
npm run build && npx electron-builder --linux deb AppImage --x64
```

Output artifacts are created in `release/` (for example `release/fdn-ui-webapp_0.4.32_amd64.deb` and `release/Foundation-0.4.32.AppImage`).

> **Note on cross-building `.deb` from macOS:** `AppImage` cross-builds cleanly on macOS, while `.deb` packaging requires GNU `ar` (build on Ubuntu Linux, in a Linux Docker container, or with GNU `binutils` ahead of `/usr/bin` on PATH).

### GitHub Actions CI & Releases

- [`.github/workflows/ci.yml`](.github/workflows/ci.yml): Runs typecheck, tests, and builds **Linux Electron** (`.deb` + `.AppImage`) and the **standalone Linux CLI executable** (`fdn-ui-web-linux-x64` / `fdn-ui-web-linux-arm64`) on `ubuntu-24.04` and `ubuntu-24.04-arm`, including `dpkg-deb` verification and a live `/tmp` smoke test of the CLI binary.
- [`.github/workflows/release.yml`](.github/workflows/release.yml): Builds all Linux `x64`/`arm64` Electron and CLI artifacts with combined `SHA256SUMS.txt` and publishes a GitHub Release on `v*` tags (or manual `workflow_dispatch`).

### Typecheck & Tests

```sh
npm run typecheck
npm test
```
