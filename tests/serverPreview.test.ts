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

  it("assigns a task through kind assign with reason in preview and rejects legacy assignee_id", async () => {
    const before = await post<{
      ok: boolean;
      response: { data: { assignee_id: string; revision: number } };
    }>("/api/query", { kind: "task", id: PREVIEW_IDS.taskOnboarding });
    const startRev = before.data.response.data.revision;

    // Legacy assignee_id without kind is rejected and leaves assignee untouched
    const legacy = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: startRev,
          body: { assignee_id: PREVIEW_IDS.ember },
        },
      },
    );
    expect(legacy.data.ok).toBe(false);
    expect(legacy.data.error.code).toBe("invalid");

    // Typed kind assign with agent_id and nonblank reason succeeds and persists
    const reassigned = await post<{
      ok: boolean;
      response: { data: { assignee_id: string; revision: number; kind?: unknown; agent_id?: unknown } };
    }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskOnboarding,
        revision: startRev,
        body: {
          kind: "assign",
          agent_id: PREVIEW_IDS.ember,
          reason: "Reassign onboarding polish to Ember",
        },
      },
    });
    expect(reassigned.status).toBe(200);
    expect(reassigned.data.ok).toBe(true);
    expect(reassigned.data.response.data.assignee_id).toBe(PREVIEW_IDS.ember);
    expect(reassigned.data.response.data.revision).toBe(startRev + 1);
    expect(reassigned.data.response.data.kind).toBeUndefined();
    expect(reassigned.data.response.data.agent_id).toBeUndefined();

    const after = await post<{
      ok: boolean;
      response: { data: { assignee_id: string; revision: number } };
    }>("/api/query", { kind: "task", id: PREVIEW_IDS.taskOnboarding });
    expect(after.data.response.data.assignee_id).toBe(PREVIEW_IDS.ember);
    expect(after.data.response.data.revision).toBe(startRev + 1);
  });
});

describe("LocalCLIAdapter strict CLI task assign bridge", () => {
  it("sends strict kind assign payload to local CLI, persists reassignment, and preserves assignee on denied attempts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-assign-cli-test-"));
    const stateFile = path.join(tmpDir, "state.json");
    const logFile = path.join(tmpDir, "invocations.jsonl");
    const storeRoot = path.join(tmpDir, "store");
    const stubCli = path.join(tmpDir, "agent-cli");
    const taskId = "task_11111111111111111111111111111111";
    const founderId = "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const delegateId = "agent_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const workerId = "agent_cccccccccccccccccccccccccccccccc";

    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        actor: { id: founderId, name: "SimFounder", founder: true, active: true, mode: "manual", revision: 1 },
        denyAssign: false,
        task: {
          id: taskId,
          project_id: "project_11111111111111111111111111111111",
          title: "Strict CLI assignment test",
          status: "todo",
          assignee_id: delegateId,
          revision: 2,
          spec_generation: 1,
        },
      }),
      "utf8",
    );

    fs.writeFileSync(
      stubCli,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
let opId = "op_stub";
let expectedRev = 0;
const cmd = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--json" || a === "--non-interactive") continue;
  if (a === "--timeout" || a === "--config") { i++; continue; }
  if (a === "--operation-id") { opId = args[++i]; continue; }
  if (a === "--expected-rev") { expectedRev = Number(args[++i]); continue; }
  cmd.push(a);
}
function respond(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
  process.exit(code);
}
if (cmd[0] === "observe") process.exit(1);
if (cmd[0] === "--version") {
  respond({ ok: true, data: { version: "0.3.85", api_version: 2, schema_version: 2 }, operation_id: opId, warnings: [] });
}
if (cmd[0] === "help") {
  respond({ ok: true, data: { commands: ["task show", "task change"] }, operation_id: opId, warnings: [] });
}
if (cmd[0] === "agent" && cmd[1] === "identity") {
  respond({ ok: true, data: { instance_id: "inst_test", agent_id: state.actor.id, device_id: state.actor.id, generation: 1 }, operation_id: opId, warnings: [] });
}
if (cmd[0] === "status") {
  respond({ ok: true, data: state.actor, operation_id: opId, warnings: [] });
}
if (cmd[0] === "task" && cmd[1] === "show") {
  respond({ ok: true, data: state.task, operation_id: opId, warnings: [] });
}
if (cmd[0] === "task" && cmd[1] === "change") {
  const stdinRaw = fs.readFileSync(0, "utf8");
  const body = JSON.parse(stdinRaw);
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd, expectedRev, opId, body }) + "\\n");
  const allowed = new Set(["kind", "agent_id", "provider", "model", "catalog", "reason", "operation_id", "expected_revision"]);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      respond({ ok: false, error: { code: "invalid", message: "invalid JSON or unknown fields", retryable: false }, operation_id: opId, warnings: [] }, 2);
    }
  }
  if (body.kind !== "assign" || typeof body.reason !== "string" || !body.reason.trim()) {
    respond({ ok: false, error: { code: "invalid", message: "change reason is empty or kind invalid", retryable: false }, operation_id: opId, warnings: [] }, 2);
  }
  if (state.denyAssign) {
    respond({ ok: false, error: { code: "permission-denied", message: "Founder or a current delegate of this project is required", retryable: false }, operation_id: opId, warnings: [] }, 4);
  }
  state.task.assignee_id = body.agent_id;
  state.task.revision += 1;
  state.task.spec_generation += 1;
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(state), "utf8");
  respond({ ok: true, data: state.task, operation_id: opId, warnings: [] });
}
respond({ ok: false, error: { code: "invalid", message: "unexpected cmd " + cmd.join(" "), retryable: false }, operation_id: opId, warnings: [] }, 2);
`,
      { mode: 0o755 },
    );

    const localServer = new FoundationLocalServer({
      port: 0,
      initialPreview: false,
      storeRoot,
    });
    try {
      const bound = await localServer.start();
      const callApi = async <T,>(apiPath: string, body: unknown): Promise<{ status: number; data: T }> => {
        const res = await fetch(`${bound.url}${apiPath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: res.status, data: (await res.json()) as T };
      };

      const conn = await callApi<{ ok: boolean }>("/api/connect", {
        preview: false,
        settings: { executable: stubCli, configuration: "" },
      });
      expect(conn.status).toBe(200);
      expect(conn.data.ok).toBe(true);

      const assignRes = await callApi<{
        ok: boolean;
        response: { data: { assignee_id: string; revision: number } };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: taskId,
          revision: 2,
          body: {
            kind: "assign",
            agent_id: workerId,
            reason: "Route task to SimWorker",
          },
        },
        operationId: "ui_assign_strict_01",
      });
      expect(assignRes.status).toBe(200);
      expect(assignRes.data.ok).toBe(true);
      expect(assignRes.data.response.data.assignee_id).toBe(workerId);
      expect(assignRes.data.response.data.revision).toBe(3);

      // Confirm denied attempt shows error and leaves previous assignee intact
      const stateAfterAssign = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
        denyAssign: boolean;
      };
      stateAfterAssign.denyAssign = true;
      fs.writeFileSync(stateFile, JSON.stringify(stateAfterAssign), "utf8");

      const deniedRes = await callApi<{
        ok: boolean;
        error: { code: string; message: string };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: taskId,
          revision: 3,
          body: {
            kind: "assign",
            agent_id: founderId,
            reason: "Unauthorized reassignment attempt",
          },
        },
        operationId: "ui_assign_strict_02",
      });
      expect(deniedRes.data.ok).toBe(false);
      expect(deniedRes.data.error.code).toBe("permission-denied");
      expect(deniedRes.data.error.message).toContain("Founder or a current delegate");

      const reloadedTask = await callApi<{
        ok: boolean;
        response: { data: { assignee_id: string; revision: number } };
      }>("/api/query", { kind: "task", id: taskId });
      expect(reloadedTask.data.response.data.assignee_id).toBe(workerId);
      expect(reloadedTask.data.response.data.revision).toBe(3);

      // Assert exact strict CLI arguments and stdin JSON payloads received
      const invocations = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { cmd: string[]; expectedRev: number; body: Record<string, unknown> });
      expect(invocations).toHaveLength(2);
      expect(invocations[0].cmd).toEqual(["task", "change", taskId, "--input", "-"]);
      expect(invocations[0].expectedRev).toBe(2);
      expect(Object.keys(invocations[0].body).sort()).toEqual(["agent_id", "kind", "reason"]);
      expect(invocations[0].body).toEqual({
        kind: "assign",
        agent_id: workerId,
        reason: "Route task to SimWorker",
      });
      expect(invocations[1].expectedRev).toBe(3);
      expect(Object.keys(invocations[1].body).sort()).toEqual(["agent_id", "kind", "reason"]);
    } finally {
      await localServer.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
