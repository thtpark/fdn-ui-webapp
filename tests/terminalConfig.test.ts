// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { FoundationLocalServer } from "../server/appServer";
import { isValidConfigurationPath } from "../server/cliDiscovery";
import { resolveTerminalLaunch } from "../server/terminalLaunch";

interface SyntheticActorConfig {
  instance_id: string;
  agent_id: string;
  device_id: string;
  generation: number;
  name: string;
  founder: boolean;
  mode: "ai" | "manual";
  revision: number;
}

interface LoggedInvocation {
  argv: string[];
  resolvedConfig: string;
  workerConfigEnv: string;
}

function buildSyntheticCliScript(nodePath: string, defaultConfigPath: string, logPath: string): string {
  return `#!${nodePath}
"use strict";
const fs = require("node:fs");
const readline = require("node:readline");

const DEFAULT_CONFIG = ${JSON.stringify(defaultConfigPath)};
const LOG_PATH = ${JSON.stringify(logPath)};

function parseArgs(argv) {
  let configPath = "";
  let explicitConfig = false;
  let version = false;
  const positional = [];
  let inFlags = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (inFlags && arg === "--") {
      inFlags = false;
      continue;
    }
    if (inFlags && arg.startsWith("-")) {
      if (arg === "--config" || arg === "-config") {
        if (i + 1 >= argv.length) {
          return { error: "missing --config value" };
        }
        configPath = argv[++i];
        explicitConfig = true;
        continue;
      }
      if (arg.startsWith("--config=") || arg.startsWith("-config=")) {
        configPath = arg.slice(arg.indexOf("=") + 1);
        explicitConfig = true;
        continue;
      }
      if (arg === "--version" || arg === "-version") {
        version = true;
        continue;
      }
      if (arg === "--json" || arg === "-json" || arg === "--non-interactive" || arg === "-non-interactive") {
        continue;
      }
      if (
        arg === "--timeout" ||
        arg === "-timeout" ||
        arg === "--operation-id" ||
        arg === "-operation-id" ||
        arg === "--expected-rev" ||
        arg === "-expected-rev"
      ) {
        i += 1;
        continue;
      }
      if (
        arg.startsWith("--timeout=") ||
        arg.startsWith("-timeout=") ||
        arg.startsWith("--operation-id=") ||
        arg.startsWith("-operation-id=") ||
        arg.startsWith("--expected-rev=") ||
        arg.startsWith("-expected-rev=")
      ) {
        continue;
      }
      return { error: "unknown global flag: " + arg };
    }
    inFlags = false;
    positional.push(arg);
  }

  return {
    configPath: explicitConfig
      ? configPath
      : process.env.FDN_WORKER_CONFIG || DEFAULT_CONFIG,
    explicitConfig,
    version,
    positional,
  };
}

function loadActor(configPath) {
  const raw = fs.readFileSync(configPath, "utf8");
  return JSON.parse(raw);
}

function emit(payload, code = 0) {
  process.stdout.write(JSON.stringify(payload) + "\\n");
  process.exit(code);
}

function makeVersion() {
  return { version: "0.3.85-synth", commit: "synthetic", api_version: 2, schema_version: 2 };
}

function makeHelp() {
  return { commands: ["status", "agent identity", "share open", "assistance open"] };
}

function makeIdentity(actor) {
  return {
    instance_id: actor.instance_id,
    agent_id: actor.agent_id,
    device_id: actor.device_id,
    generation: actor.generation,
  };
}

function makeStatus(actor) {
  return {
    agent: {
      id: actor.agent_id,
      name: actor.name,
      mode: actor.mode,
      revision: actor.revision,
      founder: actor.founder,
      active: true,
    },
  };
}

const rawArgv = process.argv.slice(2);
const parsed = parseArgs(rawArgv);
if (parsed.error) {
  emit({ ok: false, error: { code: "invalid", message: parsed.error, retryable: false } }, 2);
}

const cmd0 = parsed.positional[0] || "";
const cmd1 = parsed.positional[1] || "";

if (cmd0 !== "observe") {
  fs.appendFileSync(
    LOG_PATH,
    JSON.stringify({
      argv: rawArgv,
      resolvedConfig: parsed.configPath,
      workerConfigEnv: process.env.FDN_WORKER_CONFIG || "",
    }) + "\\n",
    "utf8",
  );
}

if (parsed.version) {
  emit({ ok: true, data: makeVersion(), operation_id: null, warnings: [] });
}

if (cmd0 === "help" || cmd0 === "") {
  emit({ ok: true, data: makeHelp(), operation_id: null, warnings: [] });
}

let actor;
try {
  actor = loadActor(parsed.configPath);
} catch (err) {
  emit(
    {
      ok: false,
      error: {
        code: "invalid",
        message: "Failed to read synthetic configuration: " + String(err && err.message ? err.message : err),
        retryable: false,
      },
    },
    2,
  );
}

if (cmd0 === "observe") {
  process.stdout.write(
    JSON.stringify({ protocol: 1, type: "ready", data: { api_version: 2, schema_version: 2 } }) + "\\n",
  );
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const req = JSON.parse(trimmed);
    if (req.op === "subscribe") {
      process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, data: {} }) + "\\n");
      return;
    }
    if (req.op === "get") {
      const kind = req.query && req.query.kind;
      let data = {};
      if (kind === "version") data = makeVersion();
      else if (kind === "help") data = makeHelp();
      else if (kind === "identity") data = makeIdentity(actor);
      else if (kind === "status") data = makeStatus(actor);
      process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, data }) + "\\n");
    }
  });
  return;
}

if (cmd0 === "agent" && cmd1 === "identity") {
  emit({ ok: true, data: makeIdentity(actor), operation_id: null, warnings: [] });
}

if (cmd0 === "status") {
  emit({ ok: true, data: makeStatus(actor), operation_id: null, warnings: [] });
}

emit({ ok: false, error: { code: "invalid", message: "Unsupported synthetic command: " + parsed.positional.join(" "), retryable: false } }, 2);
`;
}

function readTerminalWs(
  wsUrl: string,
  options: { waitForExit: boolean; previewSubstring?: string; timeoutMs?: number },
): Promise<{ output: string; exitCode: number | null }> {
  const timeoutMs = options.timeoutMs ?? 8000;
  return new Promise((resolve, reject) => {
    let output = "";
    let exitCode: number | null = null;
    let settled = false;
    const ws = new WebSocket(wsUrl);

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Ignore close error
      }
      if (err) reject(err);
      else resolve({ output, exitCode });
    };

    const timer = setTimeout(() => {
      finish(new Error(`Timed out waiting for terminal websocket output. Collected: ${output}`));
    }, timeoutMs);

    ws.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        data?: string;
        code?: number;
      };
      if (msg.type === "output" && msg.data) {
        output += msg.data;
        if (!options.waitForExit && options.previewSubstring && output.includes(options.previewSubstring)) {
          finish();
        }
      } else if (msg.type === "exit") {
        exitCode = msg.code ?? 0;
        if (options.waitForExit) {
          finish();
        }
      }
    });
  });
}

function extractStatusJson(terminalOutput: string): {
  ok: boolean;
  data: { agent: { id: string; name: string; founder: boolean; mode: string } };
} {
  const clean = terminalOutput
    // Strip ANSI escape sequences emitted by PTY/status banners
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\r/g, "");
  const lines = clean
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("{") && line.endsWith("}"));
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as {
        ok?: boolean;
        data?: { agent?: { id: string; name: string; founder: boolean; mode: string } };
      };
      if (parsed.ok === true && parsed.data?.agent?.id) {
        return parsed as {
          ok: boolean;
          data: { agent: { id: string; name: string; founder: boolean; mode: string } };
        };
      }
    } catch {
      // Keep scanning lines
    }
  }
  throw new Error(`Could not find status JSON envelope in terminal output:\n${clean}`);
}

describe("Protected web terminal CLI configuration binding", () => {
  let tmpRoot = "";
  let storeRoot = "";
  let syntheticCli = "";
  let configDefault = "";
  let configConnected = "";
  let logPath = "";
  let server: FoundationLocalServer;
  let baseUrl = "";
  let wsBaseUrl = "";
  let savedWorkerConfigEnv: string | undefined;

  const defaultActor: SyntheticActorConfig = {
    instance_id: "inst_synth_terminal_test",
    agent_id: "agent_11111111111111111111111111111111",
    device_id: "device_default_1",
    generation: 1,
    name: "SynthDefaultActor",
    founder: false,
    mode: "manual",
    revision: 2,
  };

  const connectedActor: SyntheticActorConfig = {
    instance_id: "inst_synth_terminal_test",
    agent_id: "agent_22222222222222222222222222222222",
    device_id: "device_connected_1",
    generation: 1,
    name: "SynthConnectedActor",
    founder: true,
    mode: "manual",
    revision: 5,
  };

  function readInvocations(): LoggedInvocation[] {
    if (!fs.existsSync(logPath)) return [];
    const content = fs.readFileSync(logPath, "utf8").trim();
    if (!content) return [];
    return content.split("\n").map((line) => JSON.parse(line) as LoggedInvocation);
  }

  function clearInvocations(): void {
    fs.writeFileSync(logPath, "", "utf8");
  }

  async function postJson<T>(
    route: string,
    body: unknown,
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as T };
  }

  beforeAll(async () => {
    savedWorkerConfigEnv = process.env.FDN_WORKER_CONFIG;
    delete process.env.FDN_WORKER_CONFIG;

    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-web-terminal-cfg-"));
    storeRoot = path.join(tmpRoot, "store");
    configDefault = path.join(tmpRoot, "default-actor.json");
    configConnected = path.join(tmpRoot, "connected-actor.json");
    logPath = path.join(tmpRoot, "invocations.jsonl");
    syntheticCli = path.join(tmpRoot, "synthetic-agent-cli");

    fs.writeFileSync(configDefault, JSON.stringify(defaultActor, null, 2), { mode: 0o600 });
    fs.writeFileSync(configConnected, JSON.stringify(connectedActor, null, 2), { mode: 0o600 });
    fs.writeFileSync(logPath, "", { mode: 0o600 });
    fs.writeFileSync(
      syntheticCli,
      buildSyntheticCliScript(process.execPath, configDefault, logPath),
      { mode: 0o755 },
    );

    server = new FoundationLocalServer({ port: 0, storeRoot });
    const bound = await server.start();
    baseUrl = bound.url;
    wsBaseUrl = bound.url.replace(/^http:/, "ws:");
  });

  afterAll(async () => {
    await server.stop();
    if (savedWorkerConfigEnv === undefined) {
      delete process.env.FDN_WORKER_CONFIG;
    } else {
      process.env.FDN_WORKER_CONFIG = savedWorkerConfigEnv;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("opens preview terminal without leaking paths or spawning processes while disconnected", async () => {
    clearInvocations();
    const opened = await postJson<{
      ok: boolean;
      session: { id: string; title: string; active: boolean; preview: boolean };
    }>("/api/terminal/open", {
      title: "Disconnected Check",
      args: ["status"],
    });
    expect(opened.status).toBe(200);
    expect(opened.data.ok).toBe(true);
    expect(opened.data.session.preview).toBe(true);

    const { output } = await readTerminalWs(
      `${wsBaseUrl}/ws/terminal/${encodeURIComponent(opened.data.session.id)}`,
      { waitForExit: false, previewSubstring: "Preview mode does not open live SSH" },
    );
    expect(output).toContain("[Foundation Protected Terminal · Preview Mode]");
    expect(output).toContain("Command: agent-cli status");
    expect(output).not.toContain(syntheticCli);
    expect(output).not.toContain(configDefault);
    expect(output).not.toContain(configConnected);
    expect(readInvocations()).toHaveLength(0);

    await postJson("/api/terminal/close", { id: opened.data.session.id });

    // Conflicting overrides in disconnected mode fail closed
    const badArgOverride = await postJson<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      { title: "Bad Override", args: ["--config", configConnected, "status"] },
    );
    expect(badArgOverride.status).toBe(400);
    expect(badArgOverride.data.ok).toBe(false);
    expect(badArgOverride.data.error.code).toBe("invalid");

    const badLiveForce = await postJson<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      { title: "Force Live", args: ["status"], preview: false },
    );
    expect(badLiveForce.status).toBe(400);
    expect(badLiveForce.data.error.code).toBe("invalid");
    expect(readInvocations()).toHaveLength(0);
  });

  it("binds terminal status to the connected synthetic actor even when the CLI default differs", async () => {
    const conn = await postJson<{
      ok: boolean;
      snapshot: { connected: boolean; actor: { id: string; name: string } };
    }>("/api/connect", {
      preview: false,
      settings: { executable: syntheticCli, configuration: configConnected },
    });
    expect(conn.status).toBe(200);
    expect(conn.data.snapshot.connected).toBe(true);
    expect(conn.data.snapshot.actor.id).toBe(connectedActor.agent_id);
    expect(conn.data.snapshot.actor.name).toBe(connectedActor.name);

    const prevWorkerConfig = process.env.FDN_WORKER_CONFIG;
    process.env.FDN_WORKER_CONFIG = configDefault;
    try {
      clearInvocations();
      const opened = await postJson<{
        ok: boolean;
        session: { id: string; preview: boolean };
      }>("/api/terminal/open", {
        title: "Connected Actor Status",
        args: ["status"],
      });
      expect(opened.status).toBe(200);
      expect(opened.data.session.preview).toBe(false);

      const { output, exitCode } = await readTerminalWs(
        `${wsBaseUrl}/ws/terminal/${encodeURIComponent(opened.data.session.id)}`,
        { waitForExit: true },
      );
      expect(exitCode).toBe(0);
      const statusPayload = extractStatusJson(output);
      expect(statusPayload.data.agent.id).toBe(connectedActor.agent_id);
      expect(statusPayload.data.agent.name).toBe(connectedActor.name);
      expect(statusPayload.data.agent.name).not.toBe(defaultActor.name);

      const invocations = readInvocations();
      expect(invocations).toHaveLength(1);
      expect(invocations[0].argv).toEqual(["--config", configConnected, "status"]);
      expect(invocations[0].resolvedConfig).toBe(configConnected);
      expect(invocations[0].workerConfigEnv).toBe(configConnected);

      await postJson("/api/terminal/close", { id: opened.data.session.id });

      // Passing the exact matching --config before the command normalizes cleanly without duplicating flags
      clearInvocations();
      const matchingOpen = await postJson<{ ok: boolean; session: { id: string; preview: boolean } }>(
        "/api/terminal/open",
        {
          title: "Matching Explicit Config",
          args: ["--config", configConnected, "status"],
        },
      );
      expect(matchingOpen.status).toBe(200);
      const matchingWs = await readTerminalWs(
        `${wsBaseUrl}/ws/terminal/${encodeURIComponent(matchingOpen.data.session.id)}`,
        { waitForExit: true },
      );
      expect(matchingWs.exitCode).toBe(0);
      expect(extractStatusJson(matchingWs.output).data.agent.id).toBe(connectedActor.agent_id);
      expect(readInvocations()).toEqual([
        {
          argv: ["--config", configConnected, "status"],
          resolvedConfig: configConnected,
          workerConfigEnv: configConnected,
        },
      ]);
      await postJson("/api/terminal/close", { id: matchingOpen.data.session.id });
    } finally {
      if (prevWorkerConfig === undefined) delete process.env.FDN_WORKER_CONFIG;
      else process.env.FDN_WORKER_CONFIG = prevWorkerConfig;
    }
  });

  it("rejects conflicting overrides without fallback or spawning a terminal", async () => {
    clearInvocations();
    const conflictingRequests: unknown[] = [
      { title: "Conflicting --config", args: ["--config", configDefault, "status"] },
      { title: "Conflicting --config=", args: [`--config=${configDefault}`, "status"] },
      { title: "Conflicting -config", args: ["-config", configDefault, "status"] },
      { title: "Conflicting -config=", args: [`-config=${configDefault}`, "status"] },
      { title: "Misplaced --config after command", args: ["status", "--config", configConnected] },
      {
        title: "Duplicate with conflict",
        args: ["--config", configConnected, "--config", configDefault, "status"],
      },
      { title: "Missing --config value", args: ["--config"] },
      { title: "Empty --config=", args: ["--config=", "status"] },
      { title: "Relative --config", args: ["--config", "relative/agent.json", "status"] },
      { title: "Body configuration override", args: ["status"], configuration: configDefault },
      { title: "Body empty configuration clear", args: ["status"], configuration: "" },
      { title: "Body config override", args: ["status"], config: configDefault },
      { title: "Body executable override", args: ["status"], executable: "/bin/sh" },
      {
        title: "Body settings override",
        args: ["status"],
        settings: { executable: syntheticCli, configuration: configDefault },
      },
      { title: "Body env override", args: ["status"], env: { FDN_WORKER_CONFIG: configDefault } },
      { title: "Body preview override", args: ["status"], preview: true },
    ];

    for (const payload of conflictingRequests) {
      const res = await postJson<{ ok: boolean; error?: { code: string; message: string } }>(
        "/api/terminal/open",
        payload,
      );
      expect(res.status, JSON.stringify(payload)).toBe(400);
      expect(res.data.ok, JSON.stringify(payload)).toBe(false);
      expect(res.data.error?.code, JSON.stringify(payload)).toBe("invalid");
    }

    expect(readInvocations()).toHaveLength(0);
  });

  it("rejects invalid explicit configurations on connect and at terminal launch without fallback", async () => {
    const missingConfig = path.join(tmpRoot, "does-not-exist.json");
    expect(isValidConfigurationPath(configConnected)).toBe(true);
    expect(isValidConfigurationPath(missingConfig)).toBe(false);
    expect(isValidConfigurationPath(tmpRoot)).toBe(false);
    expect(isValidConfigurationPath("relative/agent.json")).toBe(false);

    // Invalid explicit configurations rejected on connect without falling back to default actor
    const invalidConnectConfigs = [
      "relative/agent.json",
      "   ",
      missingConfig,
      tmpRoot,
    ];
    for (const badConfig of invalidConnectConfigs) {
      clearInvocations();
      const res = await postJson<{ ok: boolean; error?: { code: string } }>("/api/connect", {
        preview: false,
        settings: { executable: syntheticCli, configuration: badConfig },
      });
      expect(res.status, `connect(${badConfig})`).toBe(400);
      expect(res.data.ok, `connect(${badConfig})`).toBe(false);
      expect(res.data.error?.code, `connect(${badConfig})`).toBe("invalid");
      expect(readInvocations()).toHaveLength(0);
    }

    // Explicit configuration deleted after connecting fails closed at terminal launch without fallback
    const ephemeralConfig = path.join(tmpRoot, "ephemeral-actor.json");
    fs.writeFileSync(ephemeralConfig, JSON.stringify(connectedActor, null, 2), { mode: 0o600 });
    const conn = await postJson<{ ok: boolean; snapshot: { connected: boolean } }>("/api/connect", {
      preview: false,
      settings: { executable: syntheticCli, configuration: ephemeralConfig },
    });
    expect(conn.status).toBe(200);
    expect(conn.data.snapshot.connected).toBe(true);

    fs.unlinkSync(ephemeralConfig);
    clearInvocations();
    const afterDelete = await postJson<{ ok: boolean; error?: { code: string; message: string } }>(
      "/api/terminal/open",
      { title: "After Config Removed", args: ["status"] },
    );
    expect(afterDelete.status).toBe(400);
    expect(afterDelete.data.ok).toBe(false);
    expect(afterDelete.data.error?.code).toBe("invalid");
    expect(readInvocations()).toHaveLength(0);

    // Direct helper check for directory / relative / missing explicit configs on live connection state
    for (const badConfig of [tmpRoot, missingConfig, "relative/config.json"]) {
      expect(() =>
        resolveTerminalLaunch(
          { title: "Direct Check", args: ["status"] },
          {
            connected: true,
            preview: false,
            activeSettings: { executable: syntheticCli, configuration: badConfig },
          },
        ),
      ).toThrow();
    }

    // Unreadable explicit config fails closed for non-root users
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const unreadableConfig = path.join(tmpRoot, "unreadable-actor.json");
      fs.writeFileSync(unreadableConfig, JSON.stringify(connectedActor, null, 2), { mode: 0o000 });
      try {
        expect(isValidConfigurationPath(unreadableConfig)).toBe(false);
        clearInvocations();
        const unreadableConnect = await postJson<{ ok: boolean; error?: { code: string } }>(
          "/api/connect",
          {
            preview: false,
            settings: { executable: syntheticCli, configuration: unreadableConfig },
          },
        );
        expect(unreadableConnect.status).toBe(400);
        expect(unreadableConnect.data.error?.code).toBe("invalid");
        expect(readInvocations()).toHaveLength(0);
      } finally {
        fs.chmodSync(unreadableConfig, 0o600);
        fs.unlinkSync(unreadableConfig);
      }
    }
  });

  it("supports CLI default configuration mode without injecting --config and rejects explicit overrides", async () => {
    const conn = await postJson<{
      ok: boolean;
      snapshot: { connected: boolean; actor: { id: string; name: string } };
    }>("/api/connect", {
      preview: false,
      settings: { executable: syntheticCli, configuration: "" },
    });
    expect(conn.status).toBe(200);
    expect(conn.data.snapshot.connected).toBe(true);
    expect(conn.data.snapshot.actor.id).toBe(defaultActor.agent_id);
    expect(conn.data.snapshot.actor.name).toBe(defaultActor.name);

    clearInvocations();
    const opened = await postJson<{ ok: boolean; session: { id: string; preview: boolean } }>(
      "/api/terminal/open",
      { title: "Default Config Status", args: ["status"] },
    );
    expect(opened.status).toBe(200);
    expect(opened.data.session.preview).toBe(false);

    const { output, exitCode } = await readTerminalWs(
      `${wsBaseUrl}/ws/terminal/${encodeURIComponent(opened.data.session.id)}`,
      { waitForExit: true },
    );
    expect(exitCode).toBe(0);
    const statusPayload = extractStatusJson(output);
    expect(statusPayload.data.agent.id).toBe(defaultActor.agent_id);
    expect(statusPayload.data.agent.name).toBe(defaultActor.name);

    const invocations = readInvocations();
    expect(invocations).toHaveLength(1);
    expect(invocations[0].argv).toEqual(["status"]);
    expect(invocations[0].resolvedConfig).toBe(configDefault);

    await postJson("/api/terminal/close", { id: opened.data.session.id });

    // In default mode, passing any explicit --config override conflicts and fails closed
    clearInvocations();
    const overrideConnected = await postJson<{ ok: boolean; error?: { code: string } }>(
      "/api/terminal/open",
      { title: "Override in Default Mode", args: ["--config", configConnected, "status"] },
    );
    expect(overrideConnected.status).toBe(400);
    expect(overrideConnected.data.error?.code).toBe("invalid");

    const overrideSameFile = await postJson<{ ok: boolean; error?: { code: string } }>(
      "/api/terminal/open",
      { title: "Explicit Override in Default Mode", args: ["--config", configDefault, "status"] },
    );
    expect(overrideSameFile.status).toBe(400);
    expect(overrideSameFile.data.error?.code).toBe("invalid");

    const overrideBody = await postJson<{ ok: boolean; error?: { code: string } }>(
      "/api/terminal/open",
      { title: "Body Override in Default Mode", args: ["status"], configuration: configConnected },
    );
    expect(overrideBody.status).toBe(400);
    expect(overrideBody.data.error?.code).toBe("invalid");
    expect(readInvocations()).toHaveLength(0);
  });

  it("returns to sanitized preview terminals after disconnect and in explicit Preview mode", async () => {
    // First connect with explicit config, then disconnect
    const conn = await postJson<{ ok: boolean }>("/api/connect", {
      preview: false,
      settings: { executable: syntheticCli, configuration: configConnected },
    });
    expect(conn.status).toBe(200);

    const disc = await postJson<{ ok: boolean; snapshot: { connected: boolean; preview: boolean } }>(
      "/api/disconnect",
      {},
    );
    expect(disc.status).toBe(200);
    expect(disc.data.snapshot.connected).toBe(false);
    expect(disc.data.snapshot.preview).toBe(false);

    clearInvocations();
    const afterDisc = await postJson<{ ok: boolean; session: { id: string; preview: boolean } }>(
      "/api/terminal/open",
      { title: "Post-Disconnect Preview", args: ["status"] },
    );
    expect(afterDisc.status).toBe(200);
    expect(afterDisc.data.session.preview).toBe(true);
    const discWs = await readTerminalWs(
      `${wsBaseUrl}/ws/terminal/${encodeURIComponent(afterDisc.data.session.id)}`,
      { waitForExit: false, previewSubstring: "Preview mode does not open live SSH" },
    );
    expect(discWs.output).toContain("Command: agent-cli status");
    expect(discWs.output).not.toContain(syntheticCli);
    expect(discWs.output).not.toContain(configConnected);
    expect(readInvocations()).toHaveLength(0);
    await postJson("/api/terminal/close", { id: afterDisc.data.session.id });

    // Explicit Preview mode also uses sanitized preview terminal and rejects overrides
    const previewConn = await postJson<{
      ok: boolean;
      snapshot: { connected: boolean; preview: boolean };
    }>("/api/connect", { preview: true });
    expect(previewConn.status).toBe(200);
    expect(previewConn.data.snapshot.connected).toBe(true);
    expect(previewConn.data.snapshot.preview).toBe(true);

    clearInvocations();
    const previewTerm = await postJson<{ ok: boolean; session: { id: string; preview: boolean } }>(
      "/api/terminal/open",
      { title: "Preview Share", args: ["share", "open", "agent_preview", "--mode", "tmux"] },
    );
    expect(previewTerm.status).toBe(200);
    expect(previewTerm.data.session.preview).toBe(true);
    const previewWs = await readTerminalWs(
      `${wsBaseUrl}/ws/terminal/${encodeURIComponent(previewTerm.data.session.id)}`,
      { waitForExit: false, previewSubstring: "Preview mode does not open live SSH" },
    );
    expect(previewWs.output).toContain("Command: agent-cli share open agent_preview --mode tmux");
    expect(previewWs.output).not.toContain(syntheticCli);
    expect(previewWs.output).not.toContain(configConnected);
    expect(readInvocations()).toHaveLength(0);
    await postJson("/api/terminal/close", { id: previewTerm.data.session.id });

    const previewOverride = await postJson<{ ok: boolean; error?: { code: string } }>(
      "/api/terminal/open",
      { title: "Preview Override", args: ["--config", configConnected, "status"] },
    );
    expect(previewOverride.status).toBe(400);
    expect(previewOverride.data.error?.code).toBe("invalid");
    expect(readInvocations()).toHaveLength(0);
  });
});
