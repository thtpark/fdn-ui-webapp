// @vitest-environment node
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getServiceStatus,
  openBrowserUrl,
  writeServiceState,
} from "../cli/manager";

describe("fdn-ui-web CLI service manager", () => {
  let stateDir = "";
  const rootDir = process.cwd();
  const cliBundle = path.join(rootDir, "dist-cli", "fdn-ui-web.cjs");

  beforeAll(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-ui-cli-test-"));
    if (!fs.existsSync(cliBundle)) {
      execFileSync(process.execPath, [path.join(rootDir, "scripts", "build-cli-executable.mjs"), "--bundle-only"], {
        cwd: rootDir,
        stdio: "pipe",
      });
    }
  });

  afterAll(() => {
    try {
      execFileSync(process.execPath, [cliBundle, "stop", "--state-dir", stateDir], {
        stdio: "pipe",
      });
    } catch {
      // Already stopped
    }
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  function runCli(args: string[]): string {
    return execFileSync(process.execPath, [cliBundle, ...args, "--state-dir", stateDir], {
      cwd: os.tmpdir(),
      encoding: "utf8",
    }).trim();
  }

  it("refuses to open non-localhost URLs in browser", () => {
    const res = openBrowserUrl("https://evil.example.com");
    expect(res.launched).toBe(false);
    expect(res.error).toContain("non-localhost");
  });

  it("detects stale state files for dead PIDs", async () => {
    const staleDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-ui-stale-"));
    try {
      writeServiceState(staleDir, {
        pid: 999999,
        host: "127.0.0.1",
        port: 4177,
        url: "http://127.0.0.1:4177",
        preview: false,
        startedAt: 1,
        logFile: path.join(staleDir, "server.log"),
        version: "0.4.32",
      });
      const status = await getServiceStatus(staleDir);
      expect(status.running).toBe(false);
      expect(status.stale).toBe(true);
    } finally {
      fs.rmSync(staleDir, { recursive: true, force: true });
    }
  });

  it("starts, reports status/url, serves embedded UI on 127.0.0.1 only, restarts, and stops cleanly", async () => {
    // Start detached on ephemeral port in preview mode
    const startJson = JSON.parse(runCli(["start", "--port", "0", "--preview", "--no-open", "--json"])) as {
      alreadyRunning: boolean;
      running: boolean;
      healthy: boolean;
      pid: number;
      port: number;
      url: string;
    };
    expect(startJson.alreadyRunning).toBe(false);
    expect(startJson.running).toBe(true);
    expect(startJson.healthy).toBe(true);
    expect(startJson.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?preview=1$/);

    // Calling start again reuses the healthy running instance
    const secondStart = JSON.parse(runCli(["start", "--port", "0", "--no-open", "--json"])) as {
      alreadyRunning: boolean;
      pid: number;
    };
    expect(secondStart.alreadyRunning).toBe(true);
    expect(secondStart.pid).toBe(startJson.pid);

    // Verify `url` command
    expect(runCli(["url"])).toBe(startJson.url);

    // Verify embedded HTML UI is served even when CLI started from os.tmpdir()
    const htmlStatus = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      http
        .get({ host: "127.0.0.1", port: startJson.port, path: "/" }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        })
        .on("error", reject);
    });
    expect(htmlStatus.status).toBe(200);
    expect(htmlStatus.body).toContain("<title>Foundation</title>");

    // Verify spoofed Host header still rejected with 403
    const spoofStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: startJson.port,
          path: "/api/health",
          headers: { Host: "attacker.example.com" },
        },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.on("error", reject);
      req.end();
    });
    expect(spoofStatus).toBe(403);

    // Verify logs exist
    const logs = runCli(["logs", "--lines", "10"]);
    expect(logs).toContain("Foundation localhost-only server listening on");

    // Restart produces a new PID
    const restarted = JSON.parse(runCli(["restart", "--port", "0", "--no-open", "--json"])) as {
      restarted: boolean;
      pid: number;
      running: boolean;
    };
    expect(restarted.restarted).toBe(true);
    expect(restarted.running).toBe(true);
    expect(restarted.pid).not.toBe(startJson.pid);

    // Stop cleanly terminates the server
    const stopped = JSON.parse(runCli(["stop", "--json"])) as {
      stopped: boolean;
      wasRunning: boolean;
    };
    expect(stopped.stopped).toBe(true);
    expect(stopped.wasRunning).toBe(true);

    const afterStatus = await getServiceStatus(stateDir);
    expect(afterStatus.running).toBe(false);
  });
});
