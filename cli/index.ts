#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { FoundationLocalServer } from "../server/appServer.js";
import { CLI_VERSION, loadEmbeddedWebAssets } from "./embeddedAssets.js";
import {
  ensureStateDir,
  getServiceStatus,
  logFilePath,
  openBrowserUrl,
  readLogs,
  removeServiceState,
  resolveStateDir,
  startDetachedService,
  stopService,
  writeServiceState,
  type SpawnTarget,
} from "./manager.js";

interface ParsedArgs {
  command: string;
  port: number;
  portSpecified: boolean;
  preview: boolean;
  foreground: boolean;
  open: boolean;
  noOpen: boolean;
  json: boolean;
  startIfStopped: boolean;
  follow: boolean;
  lines: number;
  stateDir?: string;
}

function printHelp(): void {
  console.log(`Foundation Webapp Service CLI (fdn-ui-web v${CLI_VERSION})
Manage the localhost-only (127.0.0.1) Foundation web app for browser users.

Usage:
  fdn-ui-web <command> [options]

Commands:
  start       Start the localhost webapp server in the background
  stop        Stop the running localhost webapp server
  restart     Restart the localhost webapp server
  status      Show service status, PID, and localhost URL
  url         Print the active localhost URL
  open        Open the running localhost URL in your default web browser
  logs        Display recent server logs
  serve       Run the localhost server directly in the foreground
  version     Print CLI version
  help        Show this help message

Options:
  -p, --port <port>       Port to bind on 127.0.0.1 (default: 4177, 0 = random free port)
      --preview           Launch connected to fictional Preview Mode
  -f, --foreground        (start) Run attached in the foreground instead of detaching
      --open              (start/restart) Open the localhost URL in the default browser
      --no-open           Do not open a browser automatically
      --start             (open) Start the service first if it is not running
  -n, --lines <count>     (logs) Number of log lines to show (default: 50)
      --follow            (logs) Follow log output continuously
      --state-dir <path>  Override service state/PID directory
      --json              Output machine-readable JSON (status/start/stop/url)
  -h, --help              Show help
  -v, --version           Show version

Examples:
  fdn-ui-web start --open
  fdn-ui-web start --port 4177 --preview
  fdn-ui-web status
  fdn-ui-web url
  fdn-ui-web open
  fdn-ui-web stop`);
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = [...argv];
  let command = "help";
  if (args.length > 0 && !args[0].startsWith("-")) {
    command = args.shift()!;
  } else if (args.includes("--version") || args.includes("-v")) {
    command = "version";
  }

  let port = Number.parseInt(process.env.FOUNDATION_PORT ?? "4177", 10);
  if (!Number.isFinite(port) || port < 0 || port > 65535) port = 4177;
  let portSpecified = false;
  let preview = process.env.FOUNDATION_PREVIEW === "1";
  let foreground = false;
  let open = false;
  let noOpen = false;
  let json = false;
  let startIfStopped = false;
  let follow = false;
  let lines = 50;
  let stateDir: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === "-h" || tok === "--help") {
      command = "help";
    } else if (tok === "-v" || tok === "--version") {
      command = "version";
    } else if (tok === "-p" || tok === "--port") {
      const next = args[++i];
      const parsed = Number.parseInt(next ?? "", 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port '${next ?? ""}'. Use 0-65535.`);
      }
      port = parsed;
      portSpecified = true;
    } else if (tok.startsWith("--port=")) {
      const raw = tok.slice("--port=".length);
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port '${raw}'. Use 0-65535.`);
      }
      port = parsed;
      portSpecified = true;
    } else if (tok === "--preview") {
      preview = true;
    } else if (tok === "-f" || tok === "--foreground") {
      foreground = true;
      if (command === "logs") follow = true;
    } else if (tok === "--open") {
      open = true;
    } else if (tok === "--no-open") {
      noOpen = true;
    } else if (tok === "--json") {
      json = true;
    } else if (tok === "--start") {
      startIfStopped = true;
    } else if (tok === "--follow") {
      follow = true;
    } else if (tok === "-n" || tok === "--lines") {
      const parsed = Number.parseInt(args[++i] ?? "50", 10);
      if (Number.isInteger(parsed) && parsed > 0) lines = parsed;
    } else if (tok === "--state-dir") {
      stateDir = args[++i];
    } else if (tok.startsWith("--state-dir=")) {
      stateDir = tok.slice("--state-dir=".length);
    } else {
      throw new Error(`Unknown option: ${tok}`);
    }
  }

  return {
    command,
    port,
    portSpecified,
    preview,
    foreground,
    open,
    noOpen,
    json,
    startIfStopped,
    follow,
    lines,
    stateDir,
  };
}

async function detectRunningAsSea(): Promise<boolean> {
  try {
    // Dynamic import avoids compile errors on older @types/node while working natively in Node 22+
    const seaModuleName = "node:sea";
    const sea = (await import(seaModuleName)) as { isSea?: () => boolean };
    return typeof sea.isSea === "function" ? sea.isSea() : false;
  } catch {
    return false;
  }
}

async function resolveSelfSpawnTarget(): Promise<SpawnTarget> {
  const isSea = await detectRunningAsSea();
  if (isSea) {
    return { command: process.execPath, baseArgs: [] };
  }
  const scriptPath = process.argv[1];
  if (scriptPath && scriptPath.endsWith(".ts")) {
    // Running under tsx during development
    return { command: process.execPath, baseArgs: ["--import", "tsx", scriptPath] };
  }
  return { command: process.execPath, baseArgs: scriptPath ? [scriptPath] : [] };
}

function resolveDiskDir(candidates: string[]): string | undefined {
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

async function runServe(opts: ParsedArgs, stateDir: string): Promise<void> {
  const embeddedAssets = loadEmbeddedWebAssets();
  const staticDir =
    embeddedAssets.size > 0
      ? undefined
      : resolveDiskDir([
          path.resolve(process.cwd(), "dist"),
          path.resolve(path.dirname(process.argv[1] || process.cwd()), "../dist"),
          path.resolve(path.dirname(process.argv[1] || process.cwd()), "../../dist"),
        ]);
  const novncDir = resolveDiskDir([
    path.resolve(process.cwd(), "node_modules/@novnc/novnc"),
    path.resolve(path.dirname(process.argv[1] || process.cwd()), "../node_modules/@novnc/novnc"),
    path.resolve(path.dirname(process.argv[1] || process.cwd()), "../../node_modules/@novnc/novnc"),
  ]);

  const server = new FoundationLocalServer({
    port: opts.port,
    staticDir,
    novncDir,
    embeddedAssets: embeddedAssets.size > 0 ? embeddedAssets : undefined,
    initialPreview: opts.preview,
  });

  const bound = await server.start();
  const accessUrl = opts.preview ? `${bound.url}/?preview=1` : bound.url;
  ensureStateDir(stateDir);
  writeServiceState(stateDir, {
    pid: process.pid,
    host: "127.0.0.1",
    port: bound.port,
    url: accessUrl,
    preview: opts.preview,
    startedAt: Math.floor(Date.now() / 1000),
    logFile: logFilePath(stateDir),
    version: CLI_VERSION,
  });

  console.log(`Foundation localhost-only server listening on ${accessUrl} (127.0.0.1 only)`);
  console.log(`PID: ${process.pid} | Mode: ${opts.preview ? "preview" : "live"}`);

  if (opts.open && !opts.noOpen) {
    openBrowserUrl(accessUrl);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await server.stop();
    removeServiceState(stateDir);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const stateDir = resolveStateDir(opts.stateDir);

  switch (opts.command) {
    case "help":
      printHelp();
      return;

    case "version":
      if (opts.json) {
        console.log(JSON.stringify({ name: "fdn-ui-web", version: CLI_VERSION }));
      } else {
        console.log(`fdn-ui-web ${CLI_VERSION}`);
      }
      return;

    case "serve":
      await runServe(opts, stateDir);
      return;

    case "start": {
      if (opts.foreground) {
        await runServe(opts, stateDir);
        return;
      }
      const spawnTarget = await resolveSelfSpawnTarget();
      const { alreadyRunning, status } = await startDetachedService({
        stateDir,
        port: opts.port,
        preview: opts.preview,
        spawnTarget,
      });

      const shouldOpen = opts.open && !opts.noOpen;
      const browserResult = shouldOpen && status.url ? openBrowserUrl(status.url) : undefined;

      if (opts.json) {
        console.log(JSON.stringify({ alreadyRunning, ...status, browserOpened: browserResult?.launched ?? false }));
        return;
      }
      if (alreadyRunning) {
        console.log(`Foundation webapp service is already running (PID ${status.pid}).`);
      } else {
        console.log(`Foundation webapp service started (PID ${status.pid}).`);
      }
      console.log(`Localhost URL: ${status.url}`);
      console.log(`Mode:          ${status.preview ? "preview" : "live"}`);
      console.log(`Log file:      ${status.logFile}`);
      if (browserResult?.launched) {
        console.log(`Browser:       Opened ${status.url}`);
      }
      return;
    }

    case "stop": {
      const result = await stopService(stateDir);
      if (opts.json) {
        console.log(JSON.stringify(result));
        return;
      }
      if (result.wasRunning) {
        console.log(`Stopped Foundation webapp service (PID ${result.pid}).`);
      } else {
        console.log("Foundation webapp service is not running.");
      }
      return;
    }

    case "restart": {
      const prev = await getServiceStatus(stateDir);
      const effectivePort = opts.portSpecified ? opts.port : (prev.port ?? opts.port);
      const effectivePreview = opts.preview || (prev.preview ?? false);
      await stopService(stateDir);
      const spawnTarget = await resolveSelfSpawnTarget();
      const { status } = await startDetachedService({
        stateDir,
        port: effectivePort,
        preview: effectivePreview,
        spawnTarget,
      });
      const shouldOpen = opts.open && !opts.noOpen;
      if (shouldOpen && status.url) {
        openBrowserUrl(status.url);
      }
      if (opts.json) {
        console.log(JSON.stringify({ restarted: true, ...status }));
        return;
      }
      console.log(`Restarted Foundation webapp service (PID ${status.pid}).`);
      console.log(`Localhost URL: ${status.url}`);
      return;
    }

    case "status": {
      const status = await getServiceStatus(stateDir);
      if (opts.json) {
        console.log(JSON.stringify(status));
        return;
      }
      if (status.running && status.healthy) {
        console.log(`Status:        running (healthy)`);
        console.log(`PID:           ${status.pid}`);
        console.log(`Localhost URL: ${status.url}`);
        console.log(`Mode:          ${status.preview ? "preview" : "live"}`);
        console.log(`Log file:      ${status.logFile}`);
      } else if (status.running) {
        console.log(`Status:        running (unhealthy / starting)`);
        console.log(`PID:           ${status.pid}`);
        console.log(`Localhost URL: ${status.url}`);
        console.log(`Log file:      ${status.logFile}`);
        process.exitCode = 1;
      } else if (status.stale) {
        console.log(`Status:        stopped (stale PID ${status.pid} found; run 'stop' or 'start' to clean up)`);
        process.exitCode = 1;
      } else {
        console.log("Status:        stopped");
        process.exitCode = 1;
      }
      return;
    }

    case "url": {
      const status = await getServiceStatus(stateDir);
      if (!status.running || !status.url) {
        if (opts.json) {
          console.log(JSON.stringify({ running: false, url: null }));
        } else {
          console.error("Foundation webapp service is not running. Start it with: fdn-ui-web start");
        }
        process.exitCode = 1;
        return;
      }
      if (opts.json) {
        console.log(JSON.stringify({ running: true, url: status.url }));
      } else {
        console.log(status.url);
      }
      return;
    }

    case "open": {
      let status = await getServiceStatus(stateDir);
      if ((!status.running || !status.healthy) && opts.startIfStopped) {
        const spawnTarget = await resolveSelfSpawnTarget();
        const started = await startDetachedService({
          stateDir,
          port: opts.port,
          preview: opts.preview,
          spawnTarget,
        });
        status = started.status;
      }
      if (!status.running || !status.url) {
        console.error(
          "Foundation webapp service is not running. Run 'fdn-ui-web start --open' or 'fdn-ui-web open --start'.",
        );
        process.exitCode = 1;
        return;
      }
      const res = openBrowserUrl(status.url);
      if (res.launched) {
        console.log(`Opened ${status.url} in your default browser.`);
      } else {
        console.log(`Open this localhost URL in your browser: ${status.url}`);
        if (res.error) console.error(res.error);
      }
      return;
    }

    case "logs": {
      const lf = logFilePath(stateDir);
      const output = readLogs(stateDir, opts.lines);
      if (output) {
        console.log(output);
      } else if (!opts.follow) {
        console.log(`No logs found at ${lf}.`);
      }
      if (opts.follow) {
        ensureStateDir(stateDir);
        if (!fs.existsSync(lf)) fs.writeFileSync(lf, "", { mode: 0o600 });
        let offset = fs.statSync(lf).size;
        const watcher = fs.watch(lf, () => {
          try {
            const stat = fs.statSync(lf);
            if (stat.size > offset) {
              const stream = fs.createReadStream(lf, { start: offset, end: stat.size - 1 });
              stream.pipe(process.stdout);
              offset = stat.size;
            }
          } catch {
            // Ignore transient read error
          }
        });
        process.on("SIGINT", () => {
          watcher.close();
          process.exit(0);
        });
      }
      return;
    }

    default:
      console.error(`Unknown command: '${opts.command}'. Run 'fdn-ui-web --help' for usage.`);
      process.exitCode = 2;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
