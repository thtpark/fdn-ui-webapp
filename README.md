# Foundation Web & Linux Desktop App (`fdn-ui-webapp`)

[The Foundation Philosophy](MANIFESTO.md) · [Apache License 2.0](LICENSE)

A **React + TypeScript + Vite** replication of `../fdn-ui-macos` (v`0.4.32`, pinned to Foundation `0.3.84`), strictly accessible on **localhost (`127.0.0.1`)** and packaged with **Electron** as a native desktop app for **Linux (Ubuntu)** (`.deb` and `AppImage`).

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

### Typecheck & Tests

```sh
npm run typecheck
npm test
```
