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

  it("records durable proposals and enforces strict taskCreate schema and operation ID idempotency", async () => {
    const beforeTasks = await post<{ ok: boolean; response: { data: { items: Array<{ id: string; title: string }> } } }>(
      "/api/query",
      { kind: "tasks", limit: 200 },
    );
    const initialCount = beforeTasks.data.response.data.items.length;

    // Unsupported fields (assignee_id / status) are rejected like live agent-cli DisallowUnknownFields
    const invalidCreate = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskCreate",
          body: {
            title: "Should fail strict decoding",
            project_id: PREVIEW_IDS.project,
            assignee_id: PREVIEW_IDS.atlas,
            status: "todo",
          },
        },
        operationId: "ui_test_invalid_fields_01",
      },
    );
    expect(invalidCreate.status).toBe(400);
    expect(invalidCreate.data.ok).toBe(false);
    expect(invalidCreate.data.error.code).toBe("invalid");
    expect(invalidCreate.data.error.message).toContain("unknown fields");

    const opId = "ui_test_idempotent_01";
    const mutation = {
      kind: "taskCreate",
      body: {
        title: "Verify Ubuntu Electron packaging",
        project_id: PREVIEW_IDS.project,
        description: "Build and check deb and AppImage packages.",
        acceptance_criteria: "Both artifacts build and match checksums.",
        priority: 1,
      },
    };

    const first = await post<{
      ok: boolean;
      proposal: { id: string; state: string };
      response: { data: { id: string; status: string; assignee_id: string; priority: number; project_id: string; description: string; acceptance_criteria: string } };
    }>("/api/mutate", { mutation, operationId: opId });
    expect(first.status).toBe(200);
    expect(first.data.proposal.id).toBe(opId);
    expect(first.data.proposal.state).toBe("accepted");
    expect(first.data.response.data.project_id).toBe(PREVIEW_IDS.project);
    expect(first.data.response.data.status).toBe("draft");
    expect(first.data.response.data.assignee_id).toBe("");
    expect(first.data.response.data.priority).toBe(1);
    expect(first.data.response.data.description).toBe("Build and check deb and AppImage packages.");
    expect(first.data.response.data.acceptance_criteria).toBe("Both artifacts build and match checksums.");

    // Replaying exact same operationId + mutation succeeds cleanly without creating an extra task
    const replay = await post<{
      ok: boolean;
      response: { data: { id: string }; warnings: string[] };
    }>("/api/mutate", {
      mutation,
      operationId: opId,
    });
    expect(replay.status).toBe(200);
    expect(replay.data.response.data.id).toBe(first.data.response.data.id);
    expect(replay.data.response.warnings.some((w) => w.includes("Replayed"))).toBe(true);

    const afterTasks = await post<{ ok: boolean; response: { data: { items: Array<{ id: string }> } } }>(
      "/api/query",
      { kind: "tasks", limit: 200 },
    );
    expect(afterTasks.data.response.data.items.length).toBe(initialCount + 1);

    // Reusing same operationId for a different mutation conflicts (400/conflict)
    const conflict = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "taskCreate",
        body: { project_id: PREVIEW_IDS.project, title: "Different task" },
      },
      operationId: opId,
    });
    expect(conflict.data.ok).toBe(false);
    expect(conflict.data.error.code).toBe("conflict");
  });

  it("enforces strict CLI decoding and idempotent retry over LocalCLIAdapter", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-strict-cli-test-"));
    const stateFile = path.join(tmpDir, "state.json");
    const fakeCli = path.join(tmpDir, "strict-agent-cli");
    const storeRoot = path.join(tmpDir, "store");
    const script = `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = ${JSON.stringify(stateFile)};
function loadState() {
  if (!fs.existsSync(statePath)) return { ops: {}, tasks: [] };
  return JSON.parse(fs.readFileSync(statePath, "utf8"));
}
function saveState(s) { fs.writeFileSync(statePath, JSON.stringify(s), "utf8"); }
const ALLOWED = new Set([
  "operation_id","expected_revision","source","attachment_ids","input_file_ids",
  "publication_version_ids","recurrence","project_id","title","description",
  "acceptance_criteria","provider","model","parent_id","related_task_id",
  "repetitive","priority","importance"
]);
const args = process.argv.slice(2);
let opId = "";
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--json" || a === "--non-interactive") continue;
  if (a === "--timeout" || a === "--config" || a === "--expected-rev") { i++; continue; }
  if (a === "--operation-id") { opId = args[++i]; continue; }
  rest.push(a);
}
function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
  process.exit(code);
}
if (rest[0] === "--version") {
  out({ ok: true, data: { version: "0.3.85", api_version: 2, schema_version: 2 }, operation_id: null, warnings: [] });
}
if (rest[0] === "help") {
  out({ ok: true, data: { commands: ["task create", "task list", "task show", "status", "agent identity"] }, operation_id: null, warnings: [] });
}
if (rest[0] === "agent" && rest[1] === "identity") {
  out({ ok: true, data: { instance_id: "inst_1", agent_id: "agent_11111111111111111111111111111111", device_id: "dev_1", generation: 1 }, operation_id: null, warnings: [] });
}
if (rest[0] === "status") {
  out({ ok: true, data: { agent: { id: "agent_11111111111111111111111111111111", name: "Founder", mode: "manual", revision: 1, founder: true, active: true } }, operation_id: null, warnings: [] });
}
if (rest[0] === "observe") {
  process.stdout.write(JSON.stringify({ protocol: 1, type: "ready", data: { api_version: 2, schema_version: 2 } }) + "\\n");
  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const req = JSON.parse(line);
        const s = loadState();
        let data = {};
        if (req.op === "get") {
          const q = req.query || {};
          if (q.kind === "version") data = { version: "0.3.85", api_version: 2, schema_version: 2 };
          else if (q.kind === "help") data = { commands: ["task create", "task list", "task show", "status", "agent identity"] };
          else if (q.kind === "identity") data = { instance_id: "inst_1", agent_id: "agent_11111111111111111111111111111111", device_id: "dev_1", generation: 1 };
          else if (q.kind === "status") data = { agent: { id: "agent_11111111111111111111111111111111", name: "Founder", mode: "manual", revision: 1, founder: true, active: true } };
          else if (q.kind === "tasks") data = { items: s.tasks };
          else if (q.kind === "task") data = s.tasks.find((t) => t.id === q.id) || null;
        }
        process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, data }) + "\\n");
      }
      nl = buf.indexOf("\\n");
    }
  });
  return;
}
if (rest[0] === "task" && rest[1] === "create") {
  let raw = "";
  process.stdin.on("data", (c) => (raw += c.toString("utf8")));
  process.stdin.on("end", () => {
    const body = JSON.parse(raw || "{}");
    for (const k of Object.keys(body)) {
      if (!ALLOWED.has(k)) {
        out({ ok: false, error: { code: "invalid", message: "invalid JSON or unknown fields", retryable: false }, operation_id: opId, warnings: [] }, 2);
      }
    }
    const s = loadState();
    const fp = JSON.stringify(body);
    if (s.ops[opId]) {
      if (s.ops[opId].fp !== fp) {
        out({ ok: false, error: { code: "conflict", message: "operation_id was already used for a different request", retryable: false }, operation_id: opId, warnings: [] }, 5);
      }
      out({ ok: true, data: s.ops[opId].task, operation_id: opId, warnings: [] });
    }
    const task = {
      id: "task_" + String(s.tasks.length + 1).padStart(32, "0"),
      project_id: body.project_id,
      title: body.title,
      description: body.description || "",
      acceptance_criteria: body.acceptance_criteria || "",
      priority: body.priority || 2,
      importance: body.importance || 2,
      status: "draft",
      assignee_id: "",
      revision: 1,
      spec_generation: 1,
      result_generation: 0
    };
    s.tasks.push(task);
    s.ops[opId] = { fp, task };
    saveState(s);
    out({ ok: true, data: task, operation_id: opId, warnings: [] });
  });
  return;
}
if (rest[0] === "task" && rest[1] === "list") {
  out({ ok: true, data: { items: loadState().tasks }, operation_id: null, warnings: [] });
}
out({ ok: false, error: { code: "invalid", message: "unhandled command " + rest.join(" "), retryable: false }, operation_id: null, warnings: [] }, 2);
`;
    fs.writeFileSync(fakeCli, script, { mode: 0o755 });
    const liveServer = new FoundationLocalServer({ port: 0, storeRoot });
    try {
      const bound = await liveServer.start();
      const postLive = async <T>(p: string, b: unknown) => {
        const r = await fetch(`${bound.url}${p}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(b),
        });
        return { status: r.status, data: (await r.json()) as T };
      };
      const conn = await postLive<{ ok: boolean }>("/api/connect", {
        preview: false,
        settings: { executable: fakeCli, configuration: "" },
      });
      expect(conn.status).toBe(200);
      expect(conn.data.ok).toBe(true);

      const opId = "ui_strict_cli_create_1";
      const validMutation = {
        kind: "taskCreate",
        body: {
          project_id: "project_44444444444444444444444444444444",
          title: "Strict CLI decoded task",
          description: "Body text",
          acceptance_criteria: "Strict decoding passes",
          priority: 2,
        },
      };
      const created = await postLive<{
        ok: boolean;
        response: { data: { id: string; status: string; assignee_id: string } };
      }>("/api/mutate", { mutation: validMutation, operationId: opId });
      expect(created.status).toBe(200);
      expect(created.data.ok).toBe(true);
      expect(created.data.response.data.status).toBe("draft");
      expect(created.data.response.data.assignee_id).toBe("");

      // Retry with same operationId creates no extra task
      const retried = await postLive<{
        ok: boolean;
        response: { data: { id: string } };
      }>("/api/mutate", { mutation: validMutation, operationId: opId });
      expect(retried.status).toBe(200);
      expect(retried.data.response.data.id).toBe(created.data.response.data.id);

      const listed = await postLive<{
        ok: boolean;
        response: { data: { items: Array<{ id: string; title: string }> } };
      }>("/api/query", { kind: "tasks", limit: 200 });
      expect(listed.data.response.data.items).toHaveLength(1);
      expect(listed.data.response.data.items[0].title).toBe("Strict CLI decoded task");

      // Legacy unknown fields fail strict CLI decoding
      const rejected = await postLive<{ ok: boolean; error: { code: string; message: string } }>(
        "/api/mutate",
        {
          mutation: {
            kind: "taskCreate",
            body: {
              project_id: "project_44444444444444444444444444444444",
              title: "Legacy bad payload",
              assignee_id: "agent_22222222222222222222222222222222",
              status: "todo",
            },
          },
          operationId: "ui_strict_cli_bad_1",
        },
      );
      expect(rejected.status).toBe(400);
      expect(rejected.data.error.code).toBe("invalid");
      expect(rejected.data.error.message).toContain("unknown fields");
    } finally {
      await liveServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps an uncertain taskCreate proposal unresolved across write-policy and auth denials until replayed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-uncertain-policy-test-"));
    const stateFile = path.join(tmpDir, "state.json");
    const fakeCli = path.join(tmpDir, "policy-agent-cli");
    const storeRoot = path.join(tmpDir, "store");
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ mode: "manual", createCalls: 0, failNextCreateDenied: false, ops: {}, tasks: [] }),
      "utf8",
    );
    const script = `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = ${JSON.stringify(stateFile)};
function loadState() { return JSON.parse(fs.readFileSync(statePath, "utf8")); }
function saveState(s) { fs.writeFileSync(statePath, JSON.stringify(s), "utf8"); }
const args = process.argv.slice(2);
let opId = "";
const rest = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--json" || a === "--non-interactive") continue;
  if (a === "--timeout" || a === "--config" || a === "--expected-rev") { i++; continue; }
  if (a === "--operation-id") { opId = args[++i]; continue; }
  rest.push(a);
}
function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
  process.exit(code);
}
if (rest[0] === "--version") {
  out({ ok: true, data: { version: "0.3.85", api_version: 2, schema_version: 2 }, operation_id: null, warnings: [] });
}
if (rest[0] === "help") {
  out({ ok: true, data: { commands: ["task create", "task list", "status", "agent identity"] }, operation_id: null, warnings: [] });
}
if (rest[0] === "agent" && rest[1] === "identity") {
  out({ ok: true, data: { instance_id: "inst_1", agent_id: "agent_11111111111111111111111111111111", device_id: "dev_1", generation: 1 }, operation_id: null, warnings: [] });
}
if (rest[0] === "status") {
  const s = loadState();
  out({ ok: true, data: { agent: { id: "agent_11111111111111111111111111111111", name: "Founder", mode: s.mode, revision: 1, founder: true, active: true } }, operation_id: null, warnings: [] });
}
if (rest[0] === "observe") {
  process.stdout.write(JSON.stringify({ protocol: 1, type: "ready", data: { api_version: 2, schema_version: 2 } }) + "\\n");
  let buf = "";
  process.stdin.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const req = JSON.parse(line);
        const s = loadState();
        let data = {};
        if (req.op === "get") {
          const q = req.query || {};
          if (q.kind === "version") data = { version: "0.3.85", api_version: 2, schema_version: 2 };
          else if (q.kind === "help") data = { commands: ["task create", "task list", "status", "agent identity"] };
          else if (q.kind === "identity") data = { instance_id: "inst_1", agent_id: "agent_11111111111111111111111111111111", device_id: "dev_1", generation: 1 };
          else if (q.kind === "status") data = { agent: { id: "agent_11111111111111111111111111111111", name: "Founder", mode: s.mode, revision: 1, founder: true, active: true } };
          else if (q.kind === "tasks") data = { items: s.tasks };
        }
        process.stdout.write(JSON.stringify({ protocol: 1, type: "result", id: req.id, data }) + "\\n");
      }
      nl = buf.indexOf("\\n");
    }
  });
  return;
}
if (rest[0] === "task" && rest[1] === "create") {
  let raw = "";
  process.stdin.on("data", (c) => (raw += c.toString("utf8")));
  process.stdin.on("end", () => {
    const body = JSON.parse(raw || "{}");
    const s = loadState();
    s.createCalls += 1;
    if (s.failNextCreateDenied) {
      s.failNextCreateDenied = false;
      saveState(s);
      out({ ok: false, error: { code: "permission-denied", message: "actor auth temporarily denied", retryable: false }, operation_id: opId, warnings: [] }, 4);
    }
    const fp = JSON.stringify(body);
    let task;
    if (s.ops[opId]) {
      task = s.ops[opId].task;
    } else {
      task = {
        id: "task_" + String(s.tasks.length + 1).padStart(32, "0"),
        project_id: body.project_id,
        title: body.title,
        description: body.description || "",
        acceptance_criteria: body.acceptance_criteria || "",
        priority: body.priority || 2,
        status: "draft",
        assignee_id: "",
        revision: 1,
      };
      s.tasks.push(task);
      s.ops[opId] = { fp, task };
    }
    saveState(s);
    if (s.createCalls === 1) {
      out({ ok: false, error: { code: "unavailable", message: "timed out after server commit", retryable: true }, operation_id: opId, warnings: [] }, 7);
    }
    out({ ok: true, data: task, operation_id: opId, warnings: [] });
  });
  return;
}
out({ ok: false, error: { code: "invalid", message: "unhandled " + rest.join(" "), retryable: false }, operation_id: null, warnings: [] }, 2);
`;
    fs.writeFileSync(fakeCli, script, { mode: 0o755 });
    const liveServer = new FoundationLocalServer({ port: 0, storeRoot });
    try {
      const bound = await liveServer.start();
      const postLive = async <T>(p: string, b: unknown) => {
        const r = await fetch(`${bound.url}${p}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(b),
        });
        return { status: r.status, data: (await r.json()) as T };
      };
      const getLive = async <T>(p: string) => {
        const r = await fetch(`${bound.url}${p}`);
        return { status: r.status, data: (await r.json()) as T };
      };

      const conn = await postLive<{ ok: boolean }>("/api/connect", {
        preview: false,
        settings: { executable: fakeCli, configuration: "" },
      });
      expect(conn.status).toBe(200);

      const opId = "ui_uncertain_policy_01";
      const mutation = {
        kind: "taskCreate",
        body: {
          project_id: "project_44444444444444444444444444444444",
          title: "Uncertain commit then policy denial",
          description: "Preserve proposal state across denials.",
          acceptance_criteria: "Single task after replay.",
          priority: 2,
        },
      };

      // 1. Committed on server, response timed out -> uncertain
      const attempt1 = await postLive<{
        ok: boolean;
        error: { code: string };
        proposal: { id: string; state: string };
        snapshot: { unresolvedCount: number };
      }>("/api/mutate", { mutation, operationId: opId });
      expect(attempt1.status).toBe(400);
      expect(attempt1.data.error.code).toBe("unavailable");
      expect(attempt1.data.proposal.state).toBe("uncertain");
      expect(attempt1.data.snapshot.unresolvedCount).toBe(1);

      // 2. Switch actor to AI mode -> write policy denies retry without losing uncertain proposal
      const st1 = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>;
      st1.mode = "ai";
      fs.writeFileSync(stateFile, JSON.stringify(st1), "utf8");

      const attempt2 = await postLive<{
        ok: boolean;
        error: { code: string };
        proposal?: { id: string; state: string };
        snapshot?: { unresolvedCount: number; actor?: { mode: string } };
      }>("/api/mutate", { mutation, operationId: opId });
      expect(attempt2.status).toBe(403);
      expect(attempt2.data.error.code).toBe("permission-denied");
      expect(attempt2.data.proposal?.id).toBe(opId);
      expect(attempt2.data.proposal?.state).toBe("uncertain");
      expect(attempt2.data.snapshot?.unresolvedCount).toBe(1);
      expect(attempt2.data.snapshot?.actor?.mode).toBe("ai");

      // 3. Switch back to manual mode, simulate CLI permission-denied -> proposal remains uncertain
      const st2 = JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>;
      st2.mode = "manual";
      st2.failNextCreateDenied = true;
      fs.writeFileSync(stateFile, JSON.stringify(st2), "utf8");

      const attempt3 = await postLive<{
        ok: boolean;
        error: { code: string };
        proposal: { id: string; state: string };
        snapshot: { unresolvedCount: number };
      }>("/api/mutate", { mutation, operationId: opId });
      expect(attempt3.status).toBe(400);
      expect(attempt3.data.error.code).toBe("permission-denied");
      expect(attempt3.data.proposal.id).toBe(opId);
      expect(attempt3.data.proposal.state).toBe("uncertain");
      expect(attempt3.data.snapshot.unresolvedCount).toBe(1);

      const propsBeforeReplay = await getLive<{
        ok: boolean;
        items: Array<{ id: string; state: string }>;
      }>("/api/proposals");
      expect(propsBeforeReplay.data.items.find((p) => p.id === opId)?.state).toBe("uncertain");

      // 4. Final replay with same operationId succeeds with zero duplicates
      const attempt4 = await postLive<{
        ok: boolean;
        proposal: { id: string; state: string };
        response: { data: { id: string; title: string } };
        snapshot: { unresolvedCount: number };
      }>("/api/mutate", { mutation, operationId: opId });
      expect(attempt4.status).toBe(200);
      expect(attempt4.data.proposal.state).toBe("accepted");
      expect(attempt4.data.snapshot.unresolvedCount).toBe(0);
      expect(attempt4.data.response.data.title).toBe("Uncertain commit then policy denial");

      const listed = await postLive<{
        ok: boolean;
        response: { data: { items: Array<{ id: string }> } };
      }>("/api/query", { kind: "tasks", limit: 200 });
      expect(listed.data.response.data.items).toHaveLength(1);
    } finally {
      await liveServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
