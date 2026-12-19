// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import { PREVIEW_IDS } from "../shared/previewData";

describe("PreviewCLI & Localhost REST API", () => {
  let server: FoundationLocalServer;
  let baseUrl = "";

  beforeAll(async () => {
    server = new FoundationLocalServer({ port: 0, initialPreview: true });
    const bound = await server.start();
    baseUrl = bound.url;
  });

  afterAll(async () => {
    await server.stop();
  });

  async function post<T>(path: string, body: unknown): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as T };
  }

  it("loads preview dataset including 60 discussions per task and 144 messages", async () => {
    const tasks = await post<{ ok: boolean; response: { data: { items: unknown[] } } }>(
      "/api/query",
      { kind: "tasks", limit: 200 },
    );
    expect(tasks.status).toBe(200);
    expect(tasks.data.response.data.items.length).toBeGreaterThanOrEqual(3);

    const disc = await post<{ ok: boolean; response: { data: { total: number; items: unknown[] } } }>(
      "/api/query",
      { kind: "discussion", id: PREVIEW_IDS.taskOnboarding, limit: 50 },
    );
    expect(disc.status).toBe(200);
    expect(disc.data.response.data.total).toBe(60);
    expect(disc.data.response.data.items.length).toBe(50);

    const rooms = await post<{ ok: boolean; response: { data: { items: unknown[] } } }>(
      "/api/query",
      { kind: "rooms" },
    );
    expect(rooms.data.response.data.items.length).toBe(4);
  });

  it("records durable proposals and enforces operation ID idempotency", async () => {
    const opId = "ui_test_idempotent_01";
    const mutation = {
      kind: "taskCreate",
      body: {
        title: "Verify Ubuntu Electron packaging",
        project_id: PREVIEW_IDS.project,
        assignee_id: PREVIEW_IDS.atlas,
        status: "todo",
      },
    };

    const first = await post<{ ok: boolean; proposal: { id: string; state: string } }>(
      "/api/mutate",
      { mutation, operationId: opId },
    );
    expect(first.status).toBe(200);
    expect(first.data.proposal.id).toBe(opId);
    expect(first.data.proposal.state).toBe("accepted");

    // Replaying exact same operationId + mutation succeeds cleanly
    const replay = await post<{ ok: boolean; response: { warnings: string[] } }>("/api/mutate", {
      mutation,
      operationId: opId,
    });
    expect(replay.status).toBe(200);
    expect(replay.data.response.warnings.some((w) => w.includes("Replayed"))).toBe(true);

    // Reusing same operationId for a different mutation conflicts (400/conflict)
    const conflict = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: { kind: "taskCreate", body: { title: "Different task" } },
      operationId: opId,
    });
    expect(conflict.data.ok).toBe(false);
    expect(conflict.data.error.code).toBe("conflict");
  });

  it("updates stored preview inventory on inventoryRefresh so follow-up inventory reflects the new snapshot", async () => {
    const initial = await post<{
      ok: boolean;
      response: { data: { id: string; collected_at: number; observations: unknown[] } };
    }>("/api/query", { kind: "inventory" });
    expect(initial.status).toBe(200);
    expect(initial.data.response.data.id).toMatch(/^inventory_/);
    expect(initial.data.response.data.observations.length).toBeGreaterThan(0);

    const refreshed = await post<{
      ok: boolean;
      response: { data: { id: string; collected_at: number } };
    }>("/api/query", { kind: "inventoryRefresh" });
    expect(refreshed.status).toBe(200);
    expect(refreshed.data.response.data.id).not.toBe(initial.data.response.data.id);
    expect(refreshed.data.response.data.collected_at).toBeGreaterThan(initial.data.response.data.collected_at);

    const after = await post<{
      ok: boolean;
      response: { data: { id: string; collected_at: number } };
    }>("/api/query", { kind: "inventory" });
    expect(after.status).toBe(200);
    expect(after.data.response.data.id).toBe(refreshed.data.response.data.id);
    expect(after.data.response.data.collected_at).toBe(refreshed.data.response.data.collected_at);
  });
});

describe("FoundationLocalServer inventory prerequisite and failure responses", () => {
  let tmpDir = "";
  let server: FoundationLocalServer;
  let baseUrl = "";
  let stateFile = "";
  let failFlagFile = "";

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-inv-bridge-"));
    stateFile = path.join(tmpDir, "inventory.json");
    failFlagFile = path.join(tmpDir, "fail-refresh");
    const fakeCli = path.join(tmpDir, "fake-agent-cli.mjs");
    fs.writeFileSync(
      fakeCli,
      `#!${process.execPath}
import fs from "node:fs";
import readline from "node:readline";
const rawArgs = process.argv.slice(2);
const positional = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (["--config", "--timeout", "--operation-id", "--expected-rev"].includes(a)) {
    i++;
    continue;
  }
  if (a.startsWith("--")) continue;
  positional.push(a);
}
const key = positional.join(" ");
const stateFile = ${JSON.stringify(stateFile)};
const failFlagFile = ${JSON.stringify(failFlagFile)};
function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
  process.exit(code);
}
function handleKind(kind) {
  if (kind === "version") return { data: { api_version: 2, schema_version: 2, version: "0.3.85-test" } };
  if (kind === "help") return { data: { commands: ["inventory", "workspace", "status"] } };
  if (kind === "identity") return { data: { instance_id: "inst_1", agent_id: "agent_1", device_id: "dev_1", generation: 1 } };
  if (kind === "status") return { data: { agent: { id: "agent_1", name: "Sim", mode: "manual", revision: 1, founder: true, active: true } } };
  if (kind === "inventory") {
    if (!fs.existsSync(stateFile)) {
      return { error: { code: "prerequisite", message: "collect local capabilities before the initial AI review", retryable: false } };
    }
    return { data: JSON.parse(fs.readFileSync(stateFile, "utf8")) };
  }
  if (kind === "inventoryRefresh") {
    if (fs.existsSync(failFlagFile)) {
      return { error: { code: "internal", message: "simulated collection failure", retryable: false } };
    }
    const prev = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : null;
    const rev = (prev?.rev ?? 0) + 1;
    const next = { id: "inventory_rev_" + rev, rev, collected_at: 1797693000 + rev * 10, os: "linux", arch: "amd64", cpus: 8, observations: [] };
    fs.writeFileSync(stateFile, JSON.stringify(next), "utf8");
    return { data: next };
  }
  return { error: { code: "invalid", message: "unsupported in fixture: " + kind, retryable: false } };
}
if (key === "observe") {
  process.stdout.write(JSON.stringify({ protocol: 1, type: "ready", data: { api_version: 2, schema_version: 2 } }) + "\\n");
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const req = JSON.parse(line);
    if (req.op === "subscribe") {
      process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, data: { subscribed: true } }) + "\\n");
      return;
    }
    const res = handleKind(req.query?.kind ?? "");
    process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, ...res }) + "\\n");
  });
} else {
  const kind = process.argv.includes("--version")
    ? "version"
    : key === "help"
      ? "help"
      : key === "agent identity"
        ? "identity"
        : key === "status"
          ? "status"
          : key === "inventory show"
            ? "inventory"
            : key === "inventory refresh"
              ? "inventoryRefresh"
              : key;
  const res = handleKind(kind);
  if (res.error) out({ ok: false, error: res.error, warnings: [] }, res.error.code === "prerequisite" ? 6 : 1);
  out({ ok: true, data: res.data, warnings: [] });
}
`,
      { mode: 0o755 },
    );

    server = new FoundationLocalServer({ port: 0, storeRoot: path.join(tmpDir, "store") });
    const bound = await server.start();
    baseUrl = bound.url;
    await server.connect({ preview: false, settings: { executable: fakeCli, configuration: "" } });
  });

  afterAll(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function query<T>(body: unknown): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as T };
  }

  it("maps prerequisite to HTTP 412, persists refreshed inventory, and surfaces refresh errors without erasing saved data", async () => {
    const missing = await query<{ ok: boolean; error: { code: string; message: string } }>({
      kind: "inventory",
    });
    expect(missing.status).toBe(412);
    expect(missing.data.ok).toBe(false);
    expect(missing.data.error.code).toBe("prerequisite");

    const refreshed = await query<{ ok: boolean; response: { data: { id: string } } }>({
      kind: "inventoryRefresh",
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.data.response.data.id).toBe("inventory_rev_1");

    const shown = await query<{ ok: boolean; response: { data: { id: string } } }>({
      kind: "inventory",
    });
    expect(shown.status).toBe(200);
    expect(shown.data.response.data.id).toBe("inventory_rev_1");

    fs.writeFileSync(failFlagFile, "1", "utf8");
    const failed = await query<{ ok: boolean; error: { code: string; message: string } }>({
      kind: "inventoryRefresh",
    });
    expect(failed.status).toBe(500);
    expect(failed.data.ok).toBe(false);
    expect(failed.data.error.message).toContain("simulated collection failure");

    const stillSaved = await query<{ ok: boolean; response: { data: { id: string } } }>({
      kind: "inventory",
    });
    expect(stillSaved.status).toBe(200);
    expect(stillSaved.data.response.data.id).toBe("inventory_rev_1");
  });
});
