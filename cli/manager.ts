import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

export interface ServiceStateFile {
  pid: number;
  host: "127.0.0.1";
  port: number;
  url: string;
  preview: boolean;
  startedAt: number;
  logFile: string;
  version: string;
}

export interface ServiceStatus {
  running: boolean;
  healthy: boolean;
  stale: boolean;
  pid?: number;
  host: "127.0.0.1";
  port?: number;
  url?: string;
  preview?: boolean;
  startedAt?: number;
  logFile: string;
  stateFile: string;
}

export function resolveStateDir(override?: string): string {
  if (override) return path.resolve(override);
  if (process.env.FOUNDATION_UI_STATE_DIR) {
    return path.resolve(process.env.FOUNDATION_UI_STATE_DIR);
  }
  if (process.platform === "linux") {
    const xdg = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
    return path.join(xdg, "foundation-ui");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "FoundationUI", "service");
  }
  return path.join(os.homedir(), ".foundation-ui", "service");
}

export function stateFilePath(stateDir: string): string {
  return path.join(stateDir, "service.json");
}

export function logFilePath(stateDir: string): string {
  return path.join(stateDir, "server.log");
}

export function ensureStateDir(stateDir: string): void {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(stateDir, 0o700);
  } catch {
    // Ignore on filesystems without POSIX chmod
  }
}

export function writeServiceState(stateDir: string, state: ServiceStateFile): void {
  ensureStateDir(stateDir);
  const filePath = stateFilePath(stateDir);
  const tmp = `${filePath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(state, null, 2), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

export function readServiceState(stateDir: string): ServiceStateFile | null {
  const filePath = stateFilePath(stateDir);
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as ServiceStateFile;
    if (typeof parsed.pid !== "number" || typeof parsed.port !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function removeServiceState(stateDir: string): void {
  try {
    fs.unlinkSync(stateFilePath(stateDir));
  } catch {
    // Ignore missing state file
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function probeLocalHealth(port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/health",
        method: "GET",
        headers: { Host: `127.0.0.1:${port}` },
        timeout: timeoutMs,
      },
      (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => {
          if (res.statusCode !== 200) return resolve(false);
          try {
            const parsed = JSON.parse(body) as { ok?: boolean; localhost_only?: boolean };
            resolve(parsed.ok === true && parsed.localhost_only === true);
          } catch {
            resolve(false);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

export async function getServiceStatus(stateDir: string): Promise<ServiceStatus> {
  const sf = stateFilePath(stateDir);
  const lf = logFilePath(stateDir);
  const state = readServiceState(stateDir);
  if (!state) {
    return { running: false, healthy: false, stale: false, host: "127.0.0.1", logFile: lf, stateFile: sf };
  }
  const alive = isProcessAlive(state.pid);
  if (!alive) {
    return {
      running: false,
      healthy: false,
      stale: true,
      pid: state.pid,
      host: "127.0.0.1",
      port: state.port,
      url: state.url,
      preview: state.preview,
      startedAt: state.startedAt,
      logFile: state.logFile || lf,
      stateFile: sf,
    };
  }
  const healthy = await probeLocalHealth(state.port);
  return {
    running: true,
    healthy,
    stale: false,
    pid: state.pid,
    host: "127.0.0.1",
    port: state.port,
    url: state.url,
    preview: state.preview,
    startedAt: state.startedAt,
    logFile: state.logFile || lf,
    stateFile: sf,
  };
}

export interface SpawnTarget {
  command: string;
  baseArgs: string[];
}

export async function startDetachedService(options: {
  stateDir: string;
  port: number;
  preview: boolean;
  spawnTarget: SpawnTarget;
  startupTimeoutMs?: number;
}): Promise<{ alreadyRunning: boolean; status: ServiceStatus }> {
  const existing = await getServiceStatus(options.stateDir);
  if (existing.running && existing.healthy) {
    return { alreadyRunning: true, status: existing };
  }
  if (existing.stale) {
    removeServiceState(options.stateDir);
  }

  ensureStateDir(options.stateDir);
  const lf = logFilePath(options.stateDir);
  const logFd = fs.openSync(lf, "a", 0o600);

  const serveArgs = [
    ...options.spawnTarget.baseArgs,
    "serve",
    "--port",
    String(options.port),
    "--state-dir",
    options.stateDir,
    ...(options.preview ? ["--preview"] : []),
  ];

  // Clear old state file before spawning so we wait for the new server's fresh bound state
  removeServiceState(options.stateDir);

  let childExited = false;
  let exitCode: number | null = null;
  const child = spawn(options.spawnTarget.command, serveArgs, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: process.env,
  });
  child.on("exit", (code) => {
    childExited = true;
    exitCode = code;
  });
  child.unref();
  fs.closeSync(logFd);

  const deadline = Date.now() + (options.startupTimeoutMs ?? 12000);
  while (Date.now() < deadline) {
    if (childExited) {
      const tail = readLogs(options.stateDir, 20);
      throw new Error(
        `Foundation server exited early (code ${exitCode ?? 1}).\n${tail || "Check logs for details."}`,
      );
    }
    const state = readServiceState(options.stateDir);
    if (state && state.pid === child.pid && (await probeLocalHealth(state.port, 800))) {
      const status = await getServiceStatus(options.stateDir);
      return { alreadyRunning: false, status };
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  // Timed out: stop hung child if still alive
  if (child.pid && isProcessAlive(child.pid)) {
    try {
      process.kill(child.pid, "SIGTERM");
    } catch {
      // Ignore
    }
  }
  const tail = readLogs(options.stateDir, 20);
  throw new Error(
    `Timed out waiting for Foundation localhost server to become healthy.\n${tail || ""}`.trim(),
  );
}

export async function stopService(
  stateDir: string,
  timeoutMs = 5000,
): Promise<{ stopped: boolean; wasRunning: boolean; pid?: number }> {
  const state = readServiceState(stateDir);
  if (!state) {
    return { stopped: false, wasRunning: false };
  }
  if (!isProcessAlive(state.pid)) {
    removeServiceState(stateDir);
    return { stopped: true, wasRunning: false, pid: state.pid };
  }

  try {
    process.kill(state.pid, "SIGTERM");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") {
      removeServiceState(stateDir);
      return { stopped: true, wasRunning: false, pid: state.pid };
    }
    throw err;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(state.pid)) {
      removeServiceState(stateDir);
      return { stopped: true, wasRunning: true, pid: state.pid };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  // Force kill if SIGTERM did not terminate within timeout
  try {
    process.kill(state.pid, "SIGKILL");
  } catch {
    // Ignore
  }
  removeServiceState(stateDir);
  return { stopped: true, wasRunning: true, pid: state.pid };
}

export function readLogs(stateDir: string, lines = 50): string {
  const lf = logFilePath(stateDir);
  if (!fs.existsSync(lf)) return "";
  const raw = fs.readFileSync(lf, "utf8");
  const all = raw.split(/\r?\n/);
  return all.slice(-Math.max(1, lines)).join("\n").trimEnd();
}

export function openBrowserUrl(url: string): { launched: boolean; command: string; error?: string } {
  // Strictly enforce opening only loopback URLs
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { launched: false, command: "", error: `Invalid URL: ${url}` };
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
  ) {
    return {
      launched: false,
      command: "",
      error: "Refusing to open non-localhost URL.",
    };
  }

  let cmd: string;
  let args: string[];
  if (process.platform === "darwin") {
    cmd = "open";
    args = [url];
  } else if (process.platform === "win32") {
    cmd = "cmd";
    args = ["/c", "start", "", url];
  } else {
    cmd = "xdg-open";
    args = [url];
  }

  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {
      // Handled asynchronously if desktop browser launcher isn't present (e.g. headless Linux)
    });
    child.unref();
    return { launched: true, command: `${cmd} ${url}` };
  } catch (err) {
    return {
      launched: false,
      command: `${cmd} ${url}`,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
