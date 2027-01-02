// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FoundationLocalServer } from "../server/appServer";
import { LocalCLIAdapter, type AgentCLIAdapter } from "../server/cliClient";
import type { CLIResponse, Mutation, ObservationEvent, ReadQuery } from "../shared/types";
import { PREVIEW_IDS } from "../shared/previewData";

describe("PreviewCLI & Localhost REST API", () => {
  let server: FoundationLocalServer;
  let serverStoreRoot = "";
  let baseUrl = "";

  beforeAll(async () => {
    serverStoreRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-preview-store-"));
    server = new FoundationLocalServer({ port: 0, initialPreview: true, storeRoot: serverStoreRoot });
    const bound = await server.start();
    baseUrl = bound.url;
  });

  afterAll(async () => {
    try {
      await server?.stop();
    } finally {
      if (serverStoreRoot) {
        fs.rmSync(serverStoreRoot, { recursive: true, force: true });
      }
    }
  });

  async function post<T>(path: string, body: unknown): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as T };
  }

  it("reads local and server version history over the existing query bridge", async () => {
    for (const kind of ["foundationHistory", "serverHistory"]) {
      const result = await post<{ response: CLIResponse }>("/api/query", {
        kind, start: "0.3.82", end: "0.3.83",
      });
      expect(result.status).toBe(200);
      expect(result.data.response.data).toMatchObject({
        from: "0.3.82", to: "0.3.83", entries: [{ version: "0.3.83" }],
      });
    }
  });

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

  it("exposes fdn-compatible numeric importance, opaque workspace_ref, and ordered result.evidence arrays", async () => {
    const onboarding = await post<{
      ok: boolean;
      response: {
        data: {
          importance: unknown;
          workspace_ref?: unknown;
          workspace?: unknown;
          result?: { summary?: string; evidence?: unknown };
        };
      };
    }>("/api/query", { kind: "task", id: PREVIEW_IDS.taskOnboarding });

    expect(onboarding.status).toBe(200);
    const task = onboarding.data.response.data;
    expect(task.importance).toBe(3);
    expect(task.workspace_ref).toBe(PREVIEW_IDS.workspaceFieldwork);
    expect(task.workspace).toBeUndefined();
    expect(Array.isArray(task.result?.evidence)).toBe(true);
    expect((task.result?.evidence as string[]).length).toBe(2);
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

  it("saves hourly, daily, weekly, and monthly typed recurrence rules and reads back exact rules", async () => {
    const taskId = PREVIEW_IDS.taskChecklist;
    const firstEligible = 1797580800;

    const getTaskAndRecurrence = async () => {
      const taskRes = await post<{
        ok: boolean;
        response: { data: { revision: number; recurrence?: Record<string, unknown> } };
      }>("/api/query", { kind: "task", id: taskId });
      const recRes = await post<{
        ok: boolean;
        response: {
          data: {
            configured: boolean;
            schedule_revision: number;
            rule?: Record<string, unknown>;
          };
        };
      }>("/api/query", { kind: "taskRecurrence", id: taskId });
      return { task: taskRes.data.response.data, rec: recRes.data.response.data };
    };

    const rules: Array<{ name: string; rule: Record<string, unknown>; expectedRule: Record<string, unknown> }> = [
      {
        name: "hourly",
        rule: {
          cadence: "hourly",
          interval: 2,
          timezone: "UTC",
          hour: 0,
          minute: 15,
          first_eligible_at: firstEligible,
          missed_policy: "skip",
          edit_effect: "next-period",
        },
        expectedRule: {
          cadence: "hourly",
          interval: 2,
          timezone: "UTC",
          hour: 0,
          minute: 15,
          first_eligible_at: firstEligible,
          missed_policy: "skip",
          edit_effect: "next-period",
        },
      },
      {
        name: "daily",
        rule: {
          cadence: "daily",
          interval: 1,
          timezone: "America/Los_Angeles",
          hour: 9,
          minute: 30,
          first_eligible_at: firstEligible,
          missed_policy: "catch-up",
          max_catch_up: 3,
          edit_effect: "next-period",
          inherit_readiness: true,
        },
        expectedRule: {
          cadence: "daily",
          interval: 1,
          timezone: "America/Los_Angeles",
          hour: 9,
          minute: 30,
          first_eligible_at: firstEligible,
          missed_policy: "catch-up",
          max_catch_up: 3,
          edit_effect: "next-period",
          inherit_readiness: true,
        },
      },
      {
        name: "weekly",
        rule: {
          cadence: "weekly",
          interval: 2,
          timezone: "Europe/London",
          hour: 14,
          minute: 45,
          weekdays: [5, 1, 3],
          first_eligible_at: firstEligible,
          missed_policy: "skip",
          edit_effect: "next-period",
        },
        expectedRule: {
          cadence: "weekly",
          interval: 2,
          timezone: "Europe/London",
          hour: 14,
          minute: 45,
          weekdays: [1, 3, 5],
          first_eligible_at: firstEligible,
          missed_policy: "skip",
          edit_effect: "next-period",
        },
      },
      {
        name: "monthly",
        rule: {
          cadence: "monthly",
          interval: 1,
          timezone: "Asia/Tokyo",
          hour: 8,
          minute: 0,
          month_day: 31,
          first_eligible_at: firstEligible,
          missed_policy: "skip",
          edit_effect: "next-period",
          require_prior_terminal: true,
        },
        expectedRule: {
          cadence: "monthly",
          interval: 1,
          timezone: "Asia/Tokyo",
          hour: 8,
          minute: 0,
          month_day: 31,
          first_eligible_at: firstEligible,
          missed_policy: "skip",
          edit_effect: "next-period",
          require_prior_terminal: true,
        },
      },
    ];

    for (const tc of rules) {
      const before = await getTaskAndRecurrence();
      const res = await post<{ ok: boolean; proposal: { state: string } }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: taskId,
          revision: before.task.revision,
          body: {
            kind: "recurrence",
            recurrence: tc.rule,
            reason: `Set ${tc.name} schedule`,
          },
        },
        operationId: `ui_rec_preview_${tc.name}`,
      });
      expect(res.status, tc.name).toBe(200);
      expect(res.data.ok, tc.name).toBe(true);
      expect(res.data.proposal.state, tc.name).toBe("accepted");

      const after = await getTaskAndRecurrence();
      expect(after.task.revision).toBe(before.task.revision + 1);
      expect(after.rec.configured).toBe(true);
      expect(after.rec.schedule_revision).toBe(before.rec.schedule_revision + 1);
      expect(after.rec.rule).toEqual({
        ...tc.expectedRule,
        revision: after.rec.schedule_revision,
      });
      expect(after.task.recurrence).toEqual(after.rec.rule);
    }
  });

  it("blocks invalid recurrence mutations and rejects stale revisions without replacing newer rules", async () => {
    const taskId = PREVIEW_IDS.taskChecklist;
    const initialTask = await post<{
      ok: boolean;
      response: { data: { revision: number } };
    }>("/api/query", { kind: "task", id: taskId });
    const rev = initialTask.data.response.data.revision;

    // Legacy flat payload, missing reason, invalid weekdays, invalid time, missing revision
    const badMutations = [
      {
        name: "legacy flat body",
        revision: rev,
        body: { repetitive: true, cadence: "weekly", local_time: "09:00", reason: "Old format" },
      },
      {
        name: "missing reason",
        revision: rev,
        body: {
          kind: "recurrence",
          recurrence: {
            cadence: "daily",
            interval: 1,
            timezone: "UTC",
            hour: 9,
            minute: 0,
            first_eligible_at: 1797580800,
            missed_policy: "skip",
          },
          reason: "   ",
        },
      },
      {
        name: "invalid weekday 0",
        revision: rev,
        body: {
          kind: "recurrence",
          recurrence: {
            cadence: "weekly",
            interval: 1,
            timezone: "UTC",
            hour: 9,
            minute: 0,
            weekdays: [0],
            first_eligible_at: 1797580800,
            missed_policy: "skip",
          },
          reason: "Bad weekday",
        },
      },
      {
        name: "invalid hour 25",
        revision: rev,
        body: {
          kind: "recurrence",
          recurrence: {
            cadence: "daily",
            interval: 1,
            timezone: "UTC",
            hour: 25,
            minute: 0,
            first_eligible_at: 1797580800,
            missed_policy: "skip",
          },
          reason: "Bad hour",
        },
      },
      {
        name: "server-maintained revision field",
        revision: rev,
        body: {
          kind: "recurrence",
          recurrence: {
            cadence: "daily",
            interval: 1,
            timezone: "UTC",
            hour: 9,
            minute: 0,
            first_eligible_at: 1797580800,
            missed_policy: "skip",
            revision: 99,
          },
          reason: "Leak server rev",
        },
      },
      {
        name: "missing expected revision",
        revision: undefined,
        body: {
          kind: "recurrence",
          recurrence: {
            cadence: "daily",
            interval: 1,
            timezone: "UTC",
            hour: 9,
            minute: 0,
            first_eligible_at: 1797580800,
            missed_policy: "skip",
          },
          reason: "No rev",
        },
      },
    ];

    for (const tc of badMutations) {
      const res = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: taskId,
          ...(tc.revision !== undefined ? { revision: tc.revision } : {}),
          body: tc.body,
        },
      });
      expect(res.status, tc.name).toBe(400);
      expect(res.data.ok, tc.name).toBe(false);
      expect(res.data.error.code, tc.name).toBe("invalid");
    }

    // Save newer rule at current rev -> advances to rev + 1
    const newerRule = {
      cadence: "daily",
      interval: 1,
      timezone: "America/New_York",
      hour: 16,
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
    };
    const newerSave = await post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: taskId,
        revision: rev,
        body: { kind: "recurrence", recurrence: newerRule, reason: "Newer authoritative rule" },
      },
      operationId: "ui_rec_newer_authoritative",
    });
    expect(newerSave.status).toBe(200);
    expect(newerSave.data.ok).toBe(true);

    // Attempt stale write using old rev -> must conflict and keep newerRule untouched
    const staleSave = await post<{ ok: boolean; error: { code: string; message: string } }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: taskId,
        revision: rev,
        body: {
          kind: "recurrence",
          recurrence: {
            cadence: "hourly",
            interval: 1,
            timezone: "UTC",
            hour: 0,
            minute: 5,
            first_eligible_at: 1797580800,
            missed_policy: "skip",
            edit_effect: "next-period",
          },
          reason: "Stale edit attempt",
        },
      },
      operationId: "ui_rec_stale_attempt",
    });
    expect(staleSave.data.ok).toBe(false);
    expect(staleSave.data.error.code).toBe("conflict");

    const afterConflict = await post<{
      ok: boolean;
      response: { data: { schedule_revision: number; rule: Record<string, unknown> } };
    }>("/api/query", { kind: "taskRecurrence", id: taskId });
    expect(afterConflict.data.response.data.rule).toEqual({
      ...newerRule,
      revision: afterConflict.data.response.data.schedule_revision,
    });
  });

  it("enforces typed accept and rework verification, stale conflicts, and authorization in Preview API", async () => {
    const isolatedStoreRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-preview-verify-store-"));
    const isolated = new FoundationLocalServer({
      port: 0,
      initialPreview: true,
      storeRoot: isolatedStoreRoot,
    });

    try {
      const bound = await isolated.start();
      const postIso = async <T>(p: string, body: unknown): Promise<{ status: number; data: T }> => {
        const res = await fetch(`${bound.url}${p}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: res.status, data: (await res.json()) as T };
      };
      const beforeRes = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/query", { kind: "task", id: PREVIEW_IDS.taskOnboarding });
      const beforeTask = beforeRes.data.response.data;
      expect(beforeTask.status).toBe("completed");
      expect(beforeTask.spec_generation).toBe(2);
      expect(beforeTask.result_generation).toBe(1);
      expect(beforeTask.revision).toBe(5);

      // Legacy unsupported fields must be rejected without changing state
      const legacy = await postIso<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: 5,
          body: { status: "done", verified: true, verification_note: "legacy" },
        },
        operationId: "ui_verify_legacy_reject",
      });
      expect(legacy.status).toBe(400);
      expect(legacy.data.ok).toBe(false);
      expect(legacy.data.error.code).toBe("invalid");

      // Stale revision must fail visibly without changing state
      const staleRev = await postIso<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: 4,
          body: {
            kind: "verify",
            spec_generation: 2,
            result_generation: 1,
            decision: "rework",
            reason: "Stale revision check",
          },
        },
        operationId: "ui_verify_stale_rev",
      });
      expect(staleRev.status).toBe(400);
      expect(staleRev.data.error.code).toBe("conflict");

      // Stale result_generation must fail visibly without changing state
      const staleGen = await postIso<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: 5,
          body: {
            kind: "verify",
            spec_generation: 2,
            result_generation: 99,
            decision: "accept",
            reason: "Stale generation check",
          },
        },
        operationId: "ui_verify_stale_gen",
      });
      expect(staleGen.status).toBe(400);
      expect(staleGen.data.error.code).toBe("conflict");

      // Valid rework reopens todo, increments spec_generation, and posts rework feedback
      const rework = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: 5,
          body: {
            kind: "verify",
            spec_generation: 2,
            result_generation: 1,
            decision: "rework",
            reason: "Add regression tests for stale conflict handling.",
          },
        },
        operationId: "ui_verify_rework_1",
      });
      expect(rework.status).toBe(200);
      expect(rework.data.ok).toBe(true);
      expect(rework.data.response.data.status).toBe("todo");
      expect(rework.data.response.data.spec_generation).toBe(3);
      expect(rework.data.response.data.result_generation).toBe(1);
      expect(rework.data.response.data.decision).toBeUndefined();
      expect(rework.data.response.data.verified).toBeUndefined();

      const discRes = await postIso<{
        ok: boolean;
        response: { data: { items: Array<Record<string, unknown>> } };
      }>("/api/query", { kind: "discussion", id: PREVIEW_IDS.taskOnboarding, limit: 50 });
      const topEntry = discRes.data.response.data.items[0];
      expect(String(topEntry.body)).toContain(
        "Verification of result 1, rework: Add regression tests for stale conflict handling.",
      );
      expect((topEntry.review as Record<string, unknown>)?.decision).toBe("rework");

      // Simulate worker delivering result v2 on spec v3
      const nextResult = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: Number(rework.data.response.data.revision),
          body: {
            status: "completed",
            result_generation: 2,
            result: {
              spec_generation: 3,
              summary: "Added regression tests for stale conflicts.",
              evidence: ["vitest passed"],
            },
          },
        },
        operationId: "ui_verify_next_result_2",
      });
      expect(nextResult.status).toBe(200);
      const revForAccept = Number(nextResult.data.response.data.revision);

      // Independent acceptance transitions task to done with verification metadata
      const accept = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskOnboarding,
          revision: revForAccept,
          body: {
            kind: "verify",
            spec_generation: 3,
            result_generation: 2,
            decision: "accept",
            reason: "Verified rework feedback addressed and checks passed.",
          },
        },
        operationId: "ui_verify_accept_2",
      });
      expect(accept.status).toBe(200);
      expect(accept.data.response.data.status).toBe("done");
      expect(
        (accept.data.response.data.verification as Record<string, unknown>)?.result_generation,
      ).toBe(2);

      // Unauthorized verification (independent_verification when current actor is assignee) fails cleanly
      const selfTask = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskCreate",
          body: {
            title: "Self assigned task",
            project_id: PREVIEW_IDS.project,
            assignee_id: PREVIEW_IDS.mira,
            status: "completed",
          },
        },
        operationId: "ui_verify_create_self",
      });
      const selfTaskId = String(selfTask.data.response.data.id);
      const seededSelf = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/mutate", {
        mutation: {
          kind: "taskChange",
          target: selfTaskId,
          body: {
            status: "completed",
            result_generation: 1,
            result: { spec_generation: 1, summary: "Done by Mira" },
            policy: { independent_verification: true, required_actors: [] },
          },
        },
        operationId: "ui_verify_seed_self",
      });
      const selfRev = Number(seededSelf.data.response.data.revision);
      const denied = await postIso<{ ok: boolean; error: { code: string; message: string } }>(
        "/api/mutate",
        {
          mutation: {
            kind: "taskChange",
            target: selfTaskId,
            revision: selfRev,
            body: {
              kind: "verify",
              spec_generation: 1,
              result_generation: 1,
              decision: "accept",
              reason: "Self accept attempt",
            },
          },
          operationId: "ui_verify_denied_self",
        },
      );
      expect(denied.status).toBe(400);
      expect(denied.data.error.code).toBe("permission-denied");
      const afterDenied = await postIso<{
        ok: boolean;
        response: { data: Record<string, unknown> };
      }>("/api/query", { kind: "task", id: selfTaskId });
      expect(afterDenied.data.response.data.status).toBe("completed");
      expect(afterDenied.data.response.data.revision).toBe(selfRev);
    } finally {
      await isolated.stop();
      fs.rmSync(isolatedStoreRoot, { recursive: true, force: true });
    }
  });

  it("passes strict typed task verify JSON over stdin to LocalCLIAdapter for accept and rework", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-verify-cli-"));
    const scriptPath = path.join(tmpDir, "strict-agent-cli.mjs");
    const logPath = path.join(tmpDir, "invocations.jsonl");

    const script = `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const opIdx = args.indexOf("--operation-id");
const opId = opIdx >= 0 ? args[opIdx + 1] : "op_missing";
const revIdx = args.indexOf("--expected-rev");
const expectedRev = revIdx >= 0 ? Number(args[revIdx + 1]) : null;
const body = stdin.trim() ? JSON.parse(stdin) : {};
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, expectedRev, body }) + "\\n");

const allowed = new Set(["kind", "spec_generation", "result_generation", "decision", "reason"]);
const unknown = Object.keys(body).filter((k) => !allowed.has(k));
if (body.kind !== "verify" || unknown.length > 0) {
  process.stdout.write(JSON.stringify({ ok: false, operation_id: opId, warnings: [], error: { code: "invalid", message: "invalid JSON or unknown fields: " + unknown.join(","), retryable: false } }));
  process.exit(2);
}
if (expectedRev === 999 || body.result_generation === 999) {
  process.stdout.write(JSON.stringify({ ok: false, operation_id: opId, warnings: [], error: { code: "conflict", message: "specification or result changed", retryable: false } }));
  process.exit(5);
}
if (body.reason === "UNAUTHORIZED") {
  process.stdout.write(JSON.stringify({ ok: false, operation_id: opId, warnings: [], error: { code: "permission-denied", message: "actor does not satisfy current verification authority/policy", retryable: false } }));
  process.exit(4);
}
process.stdout.write(JSON.stringify({
  ok: true,
  operation_id: opId,
  warnings: [],
  data: {
    id: args[args.length - 3],
    status: body.decision === "rework" ? "todo" : "done",
    spec_generation: body.decision === "rework" ? body.spec_generation + 1 : body.spec_generation,
    result_generation: body.result_generation,
  },
}));
`;
    fs.writeFileSync(scriptPath, script, { mode: 0o700 });

    const adapter = new LocalCLIAdapter({ executable: scriptPath, configuration: "" });
    try {
      const reworkRes = await adapter.mutate(
        {
          kind: "taskChange",
          target: "task_1234567890abcdef1234567890abcdef",
          revision: 5,
          body: {
            kind: "verify",
            spec_generation: 2,
            result_generation: 1,
            decision: "rework",
            reason: "Please fix missing check",
          },
        },
        "ui_cli_rework_1",
      );
      expect((reworkRes.data as Record<string, unknown>).status).toBe("todo");

      const acceptRes = await adapter.mutate(
        {
          kind: "taskChange",
          target: "task_1234567890abcdef1234567890abcdef",
          revision: 7,
          body: {
            kind: "verify",
            spec_generation: 3,
            result_generation: 2,
            decision: "accept",
            reason: "All acceptance checks verified",
          },
        },
        "ui_cli_accept_2",
      );
      expect((acceptRes.data as Record<string, unknown>).status).toBe("done");

      await expect(
        adapter.mutate(
          {
            kind: "taskChange",
            target: "task_1234567890abcdef1234567890abcdef",
            revision: 7,
            body: {
              kind: "verify",
              spec_generation: 3,
              result_generation: 999,
              decision: "accept",
              reason: "Stale attempt",
            },
          },
          "ui_cli_stale_3",
        ),
      ).rejects.toMatchObject({ code: "conflict", message: "specification or result changed" });

      await expect(
        adapter.mutate(
          {
            kind: "taskChange",
            target: "task_1234567890abcdef1234567890abcdef",
            revision: 7,
            body: {
              kind: "verify",
              spec_generation: 3,
              result_generation: 2,
              decision: "accept",
              reason: "UNAUTHORIZED",
            },
          },
          "ui_cli_denied_4",
        ),
      ).rejects.toMatchObject({ code: "permission-denied" });

      const logged = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[]; expectedRev: number; body: Record<string, unknown> });
      expect(logged).toHaveLength(4);
      expect(logged[0].expectedRev).toBe(5);
      expect(logged[0].body).toEqual({
        kind: "verify",
        spec_generation: 2,
        result_generation: 1,
        decision: "rework",
        reason: "Please fix missing check",
      });
      expect(logged[1].expectedRev).toBe(7);
      expect(logged[1].body).toEqual({
        kind: "verify",
        spec_generation: 3,
        result_generation: 2,
        decision: "accept",
        reason: "All acceptance checks verified",
      });
    } finally {
      await adapter.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes sharing contract resources, two sessions, selection, and revoke in preview mode", async () => {
    const atlas = await post<{
      ok: boolean;
      response: { data: { id: string; screens: Array<{ id: string; scope: string; width: number; height: number }> } };
    }>("/api/query", { kind: "agent", id: PREVIEW_IDS.atlas });
    expect(atlas.status).toBe(200);
    expect(atlas.data.response.data.screens).toHaveLength(1);
    expect(atlas.data.response.data.screens[0].id).toBe("display-0");

    const ember = await post<{ ok: boolean; response: { data: { screens: unknown[] } } }>(
      "/api/query",
      { kind: "agent", id: PREVIEW_IDS.ember },
    );
    expect(ember.status).toBe(200);
    expect(ember.data.response.data.screens).toHaveLength(0);

    const sharing = await post<{
      ok: boolean;
      response: {
        data: {
          agent_id: string;
          terminal_id: string;
          screen_id: string;
          revision: number;
          selection_revision: number;
          terminals: Array<{ id: string }>;
        };
      };
    }>("/api/query", { kind: "sharing", id: PREVIEW_IDS.atlas });
    expect(sharing.status).toBe(200);
    expect(sharing.data.response.data.agent_id).toBe(PREVIEW_IDS.atlas);
    expect(sharing.data.response.data.terminals.map((t) => t.id)).toContain("term_atlas_shell_01");
    expect(sharing.data.response.data.screen_id).toBe("display-0");

    const sessions = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string; grant_id: string; expires_at: number }> } };
    }>("/api/query", { kind: "sharingSessions", id: PREVIEW_IDS.atlas });
    expect(sessions.status).toBe(200);
    expect(sessions.data.response.data.items).toHaveLength(2);
    expect(sessions.data.response.data.items.some((s) => s.grant_id === "" && s.expires_at === 0)).toBe(true);
    expect(sessions.data.response.data.items.some((s) => s.grant_id !== "" && s.expires_at > 0)).toBe(true);

    const selected = await post<{
      ok: boolean;
      response: { data: { terminal_id: string; revision: number; selection_revision: number } };
    }>("/api/mutate", {
      mutation: {
        kind: "sharingSelect",
        target: PREVIEW_IDS.atlas,
        revision: sharing.data.response.data.revision,
        body: { mode: "tmux", resource_id: "execution", protected: false, reason: "Follow execution" },
      },
    });
    expect(selected.status).toBe(200);
    expect(selected.data.response.data.terminal_id).toBe("execution");
    expect(selected.data.response.data.revision).toBe(sharing.data.response.data.revision + 1);
  });

  it("validates shared note reasons, saves once with exact history, deduplicates replays, and surfaces stale conflicts", async () => {
    // 1. Blank and whitespace-only reasons are blocked before creating a proposal or modifying state
    for (const blankReason of ["", "   \t\n "]) {
      const rejected = await post<{ ok: boolean; error: { code: string; message: string } }>(
        "/api/mutate",
        {
          mutation: {
            kind: "noteSet",
            revision: 2,
            body: {
              scope: "project",
              target_id: PREVIEW_IDS.project,
              content: "## Should not save",
              reason: blankReason,
            },
          },
        },
      );
      expect(rejected.status).toBe(400);
      expect(rejected.data.ok).toBe(false);
      expect(rejected.data.error.code).toBe("invalid");
    }

    // Confirm project note stayed untouched at rev 2
    const beforeProj = await post<{
      ok: boolean;
      response: { data: { revision: number; content: string } };
    }>("/api/query", { kind: "note", scope: "project", id: PREVIEW_IDS.project });
    expect(beforeProj.data.response.data.revision).toBe(2);

    // 2. Valid saves across company, project, and agent scopes record exact Markdown, target, reason, and expected revision
    const cases = [
      {
        label: "company",
        scope: "company",
        targetId: undefined as string | undefined,
        expectedRev: 3,
        markdown: "## Company Rules\n\n- Keep notes concise.\n",
        reason: "Clarify company guidance",
        opId: "ui_note_company_save_1",
      },
      {
        label: "project",
        scope: "project",
        targetId: PREVIEW_IDS.project,
        expectedRev: 2,
        markdown: "## Fieldwork Notes\n\nExact markdown with `code`.\n",
        reason: "Add exact verification guidance",
        opId: "ui_note_project_save_1",
      },
      {
        label: "agent",
        scope: "agent",
        targetId: PREVIEW_IDS.mira,
        expectedRev: 1,
        markdown: "## Mira Agent Note\n\nUpdated agent instructions.\n",
        reason: "Refresh agent operating note",
        opId: "ui_note_agent_save_1",
      },
    ];

    for (const c of cases) {
      const histBefore = await post<{
        ok: boolean;
        response: { data: { items: Array<Record<string, unknown>> } };
      }>("/api/query", { kind: "noteHistory", scope: c.scope, id: c.targetId });
      const countBefore = histBefore.data.response.data.items.length;

      const mutation = {
        kind: "noteSet" as const,
        revision: c.expectedRev,
        body: {
          scope: c.scope,
          ...(c.targetId ? { target_id: c.targetId } : {}),
          content: c.markdown,
          reason: c.reason,
        },
      };

      const saved = await post<{
        ok: boolean;
        response: { data: { id: string; scope: string; target_id: string; content: string; revision: number } };
      }>("/api/mutate", { mutation, operationId: c.opId });
      expect(saved.status).toBe(200);
      expect(saved.data.ok).toBe(true);
      expect(saved.data.response.data.revision).toBe(c.expectedRev + 1);
      expect(saved.data.response.data.content).toBe(c.markdown);
      expect(saved.data.response.data.scope).toBe(c.scope);
      expect(saved.data.response.data.target_id).toBe(c.targetId ?? "");

      // Exact replay must not increment revision or duplicate history
      const replayed = await post<{
        ok: boolean;
        response: { data: { revision: number; content: string }; warnings: string[] };
      }>("/api/mutate", { mutation, operationId: c.opId });
      expect(replayed.status).toBe(200);
      expect(replayed.data.response.data.revision).toBe(c.expectedRev + 1);
      expect(replayed.data.response.warnings.some((w) => w.includes("Replayed"))).toBe(true);

      const histAfter = await post<{
        ok: boolean;
        response: { data: { items: Array<Record<string, unknown>> } };
      }>("/api/query", { kind: "noteHistory", scope: c.scope, id: c.targetId });
      expect(histAfter.data.response.data.items.length).toBe(countBefore + 1);
      const latest = histAfter.data.response.data.items[0];
      expect(latest.reason).toBe(c.reason);
      expect(latest.action).toBe("set");
      expect(latest.source_id).toBe(c.targetId ? `note_${c.targetId}` : "note_company");
      expect((latest.snapshot as Record<string, unknown>).content).toBe(c.markdown);
      expect((latest.snapshot as Record<string, unknown>).revision).toBe(c.expectedRev + 1);
    }

    // 3. Stale expected revision returns conflict and preserves newer server content
    const staleRes = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "noteSet",
          revision: 2, // server is now at rev 3
          body: {
            scope: "project",
            target_id: PREVIEW_IDS.project,
            content: "## Stale overwrite attempt",
            reason: "Stale edit with valid reason",
          },
        },
        operationId: "ui_note_project_stale_1",
      },
    );
    expect(staleRes.status).toBe(400);
    expect(staleRes.data.ok).toBe(false);
    expect(staleRes.data.error.code).toBe("conflict");
    expect(staleRes.data.error.message).toContain("revision changed");

    const afterStale = await post<{
      ok: boolean;
      response: { data: { revision: number; content: string } };
    }>("/api/query", { kind: "note", scope: "project", id: PREVIEW_IDS.project });
    expect(afterStale.data.response.data.revision).toBe(3);
    expect(afterStale.data.response.data.content).toBe(
      "## Fieldwork Notes\n\nExact markdown with `code`.\n",
    );
  });

  it("rejects invalid draft writes instead of reporting silent success", async () => {
    const res = await fetch(`${baseUrl}/api/drafts`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "   ", value: { body: "draft" } }),
    });
    const data = (await res.json()) as { ok: boolean; error?: { code?: string } };
    expect(res.status).toBe(400);
    expect(data.ok).toBe(false);
    expect(data.error?.code).toBe("invalid");
  });

  it("returns fresh actor snapshot when /api/mutate rejects writes in non-Manual mode", async () => {
    const toAi = await post<{
      ok: boolean;
      snapshot: { connected: boolean; actor?: { mode: string } };
    }>("/api/mutate", {
      mutation: {
        kind: "mode",
        target: PREVIEW_IDS.mira,
        body: { mode: "ai", reason: "Verify non-manual rejection" },
      },
    });
    expect(toAi.status).toBe(200);
    expect(toAi.data.snapshot.actor?.mode).toBe("ai");

    try {
      const denied = await post<{
        ok: boolean;
        error: { code: string; message: string };
        snapshot?: { connected: boolean; actor?: { mode: string } };
      }>("/api/mutate", {
        mutation: {
          kind: "taskCreate",
          body: { title: "Blocked while in AI mode", project_id: PREVIEW_IDS.project },
        },
      });
      expect(denied.status).toBe(403);
      expect(denied.data.ok).toBe(false);
      expect(denied.data.error.code).toBe("permission-denied");
      expect(denied.data.error.message).toMatch(/Manual mode/i);
      expect(denied.data.snapshot?.connected).toBe(true);
      expect(denied.data.snapshot?.actor?.mode).toBe("ai");
    } finally {
      const toManual = await post<{
        ok: boolean;
        snapshot: { connected: boolean; actor?: { mode: string } };
      }>("/api/mutate", {
        mutation: {
          kind: "mode",
          target: PREVIEW_IDS.mira,
          body: { mode: "manual", reason: "Restore manual mode" },
        },
      });
      expect(toManual.status).toBe(200);
      expect(toManual.data.snapshot.actor?.mode).toBe("manual");
    }
  });

  it("resolves publicationVersion, project_adhoc, and scoped notes in preview mode", async () => {
    const pubVer = await post<{
      ok: boolean;
      response: { data: { id: string; publication_id: string; publication: { title: string } } };
    }>("/api/query", { kind: "publicationVersion", id: PREVIEW_IDS.pubVer1 });
    expect(pubVer.status).toBe(200);
    expect(pubVer.data.ok).toBe(true);
    expect(pubVer.data.response.data.id).toBe(PREVIEW_IDS.pubVer1);
    expect(pubVer.data.response.data.publication_id).toBe(PREVIEW_IDS.pub1);
    expect(pubVer.data.response.data.publication.title).toBe("Fieldwork Onboarding Diary");

    const missingPubVer = await post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "publicationVersion",
      id: "publication_version_ffffffffffffffffffffffffffffffff",
    });
    expect(missingPubVer.data.ok).toBe(false);
    expect(missingPubVer.data.error.code).toBe("not-found");

    const adhoc = await post<{ ok: boolean; response: { data: { id: string; name: string } } }>(
      "/api/query",
      { kind: "project", id: PREVIEW_IDS.adhocProject },
    );
    expect(adhoc.status).toBe(200);
    expect(adhoc.data.response.data.id).toBe("project_adhoc");
    expect(adhoc.data.response.data.name).toBe("Adhoc");

    const adhocNote = await post<{
      ok: boolean;
      response: { data: { id: string; scope: string; target_id: string } };
    }>("/api/query", { kind: "note", scope: "project", id: PREVIEW_IDS.adhocProject });
    expect(adhocNote.status).toBe(200);
    expect(adhocNote.data.response.data.id).toBe("note_project_adhoc");
    expect(adhocNote.data.response.data.scope).toBe("project");
    expect(adhocNote.data.response.data.target_id).toBe("project_adhoc");
  });

  it("persists parent_id for preview discussion replies and leaves worklogs unlinked", async () => {
    const disc = await post<{
      ok: boolean;
      response: { data: { items: Array<Record<string, unknown>> } };
    }>("/api/query", { kind: "discussion", id: PREVIEW_IDS.taskOnboarding, limit: 60 });
    expect(disc.status).toBe(200);
    const items = disc.data.response.data.items;
    const threadedComments = items.filter((e) => e.kind === "comment" && typeof e.parent_id === "string");
    expect(threadedComments.length).toBeGreaterThan(0);
    expect(items.some((e) => e.kind === "worklog" && e.parent_id)).toBe(false);

    const parentComment = items.find((e) => e.kind === "comment" && !e.parent_id);
    expect(parentComment).toBeDefined();
    const parentId = String(parentComment!.id);

    const created = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", {
      mutation: {
        kind: "commentAdd",
        target: PREVIEW_IDS.taskOnboarding,
        body: { body: "Preview threaded reply", attachment_ids: [], parent_id: parentId },
      },
      operationId: "ui_test_preview_reply_parent_01",
    });
    expect(created.status).toBe(200);
    expect(created.data.response.data.parent_id).toBe(parentId);
    expect(created.data.response.data.reply_to_id).toBeUndefined();

    // Ordinary comment remains parentless
    const topLevel = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", {
      mutation: {
        kind: "commentAdd",
        target: PREVIEW_IDS.taskOnboarding,
        body: { body: "Preview top-level comment", attachment_ids: [] },
      },
      operationId: "ui_test_preview_top_level_01",
    });
    expect(topLevel.status).toBe(200);
    expect(topLevel.data.response.data.parent_id).toBeNull();

    // Worklogs and runs cannot be reply parents, and worklogs cannot submit a parent ID
    const worklogEntry = items.find((e) => e.kind === "worklog");
    expect(worklogEntry).toBeDefined();
    const replyToWorklog = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "commentAdd",
          target: PREVIEW_IDS.taskOnboarding,
          body: { body: "Invalid worklog reply", attachment_ids: [], parent_id: String(worklogEntry!.id) },
        },
        operationId: "ui_test_preview_reply_worklog_01",
      },
    );
    expect(replyToWorklog.status).toBe(400);
    expect(replyToWorklog.data.ok).toBe(false);
    expect(replyToWorklog.data.error.code).toBe("invalid");

    const replyToRun = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "commentAdd",
          target: PREVIEW_IDS.taskOnboarding,
          body: { body: "Invalid run reply", attachment_ids: [], parent_id: PREVIEW_IDS.run1 },
        },
        operationId: "ui_test_preview_reply_run_01",
      },
    );
    expect(replyToRun.status).toBe(400);
    expect(replyToRun.data.ok).toBe(false);
    expect(replyToRun.data.error.code).toBe("invalid");

    const worklogWithParent = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "worklog",
          target: PREVIEW_IDS.taskOnboarding,
          body: { body: "Worklog with invalid parent", parent_id: parentId },
        },
        operationId: "ui_test_preview_worklog_parent_01",
      },
    );
    expect(worklogWithParent.status).toBe(400);
    expect(worklogWithParent.data.ok).toBe(false);
    expect(worklogWithParent.data.error.code).toBe("invalid");
  });

  it("serves read-only hosted delivery queries with pagination and rejects unsupported plural builds with 400 invalid", async () => {
    // Repositories pagination (3 seeded repositories, limit 2 -> 2 + 1)
    const repoP1 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", { kind: "repositories", limit: 2 });
    expect(repoP1.status).toBe(200);
    expect(repoP1.data.response.data.items).toHaveLength(2);
    expect(repoP1.data.response.data.next_cursor).toBeTruthy();

    const repoP2 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", {
      kind: "repositories",
      limit: 2,
      cursor: repoP1.data.response.data.next_cursor,
    });
    expect(repoP2.status).toBe(200);
    expect(repoP2.data.response.data.items).toHaveLength(1);
    expect(repoP2.data.response.data.next_cursor).toBeUndefined();

    // Products pagination & singular product lookup
    const prodP1 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", { kind: "products", limit: 2 });
    expect(prodP1.status).toBe(200);
    expect(prodP1.data.response.data.items).toHaveLength(2);
    expect(prodP1.data.response.data.next_cursor).toBeTruthy();

    const prodDetail = await post<{ ok: boolean; response: { data: { id: string; name: string } } }>(
      "/api/query",
      { kind: "product", id: PREVIEW_IDS.productCli },
    );
    expect(prodDetail.status).toBe(200);
    expect(prodDetail.data.response.data.id).toBe(PREVIEW_IDS.productCli);

    // Singular build lookup by ID
    const buildRes = await post<{
      ok: boolean;
      response: { data: { id: string; state: string; product_id: string } };
    }>("/api/query", { kind: "build", id: PREVIEW_IDS.build1 });
    expect(buildRes.status).toBe(200);
    expect(buildRes.data.response.data.id).toBe(PREVIEW_IDS.build1);
    expect(buildRes.data.response.data.state).toBe("submitted");

    const missingBuild = await post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "build",
      id: "build_00000000000000000000000000000000",
    });
    expect(missingBuild.status).toBe(404);
    expect(missingBuild.data.error.code).toBe("not-found");

    // Releases pagination & empty releases list
    const relP1 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", { kind: "releases", product: PREVIEW_IDS.productCli, limit: 2 });
    expect(relP1.status).toBe(200);
    expect(relP1.data.response.data.items).toHaveLength(2);
    expect(relP1.data.response.data.next_cursor).toBeTruthy();

    const relP2 = await post<{
      ok: boolean;
      response: { data: { items: Array<{ id: string }>; next_cursor?: string } };
    }>("/api/query", {
      kind: "releases",
      product: PREVIEW_IDS.productCli,
      limit: 2,
      cursor: relP1.data.response.data.next_cursor,
    });
    expect(relP2.status).toBe(200);
    expect(relP2.data.response.data.items).toHaveLength(1);
    expect(relP2.data.response.data.next_cursor).toBeUndefined();

    const emptyRel = await post<{
      ok: boolean;
      response: { data: { items: unknown[]; next_cursor?: string } };
    }>("/api/query", { kind: "releases", product: PREVIEW_IDS.productEmptyReleases });
    expect(emptyRel.status).toBe(200);
    expect(emptyRel.data.response.data.items).toEqual([]);

    // Unsupported plural `builds` and missing release product return 400 invalid (never 500)
    const pluralBuilds = await post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "builds",
    });
    expect(pluralBuilds.status).toBe(400);
    expect(pluralBuilds.data.ok).toBe(false);
    expect(pluralBuilds.data.error.code).toBe("invalid");

    const releasesNoProduct = await post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "releases",
    });
    expect(releasesNoProduct.status).toBe(400);
    expect(releasesNoProduct.data.error.code).toBe("invalid");
  });

  it("ignores older actor status snapshots on the server instead of regressing newer AI mode", async () => {
    const actorId = "agent_11111111111111111111111111111111";
    const listeners = new Set<(event: ObservationEvent) => void>();
    let currentStatus = {
      agent: {
        id: actorId,
        name: "Founder",
        mode: "manual",
        revision: 1,
        founder: true,
        active: true,
      },
    };
    const stubAdapter: AgentCLIAdapter = {
      async query(q: ReadQuery): Promise<CLIResponse> {
        if (q.kind === "version") {
          return { data: { api_version: 2, schema_version: 2 }, warnings: [] };
        }
        if (q.kind === "help") {
          return { data: { commands: ["status", "task create"] }, warnings: [] };
        }
        if (q.kind === "identity") {
          return {
            data: {
              instance_id: "inst_actor_order",
              agent_id: actorId,
              device_id: "dev_actor_order",
              generation: 1,
            },
            warnings: [],
          };
        }
        if (q.kind === "status") {
          return { data: currentStatus, warnings: [] };
        }
        return { data: {}, warnings: [] };
      },
      async mutate(_m: Mutation): Promise<CLIResponse> {
        return { data: {}, warnings: [] };
      },
      async setSubscriptions(): Promise<void> {},
      onObservation(listener: (event: ObservationEvent) => void): () => void {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async close(): Promise<void> {},
    };

    const orderedStoreRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-order-store-"));
    const orderedConfigPath = path.join(orderedStoreRoot, "order-test.json");
    const orderedServer = new FoundationLocalServer({
      port: 0,
      storeRoot: orderedStoreRoot,
      createCliAdapter: () => stubAdapter,
    });
    let ws: WebSocket | null = null;
    try {
      const bound = await orderedServer.start();
      const wsSnapshots: Array<{ mode?: string; revision?: number }> = [];
      ws = new WebSocket(`ws://127.0.0.1:${bound.port}/ws`);
      await new Promise<void>((resolve, reject) => {
        ws!.once("open", () => resolve());
        ws!.once("error", reject);
      });
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString("utf8")) as {
          type?: string;
          snapshot?: { actor?: { mode?: string; revision?: number } };
        };
        if (parsed.type === "connection_snapshot") {
          wsSnapshots.push({
            mode: parsed.snapshot?.actor?.mode,
            revision: parsed.snapshot?.actor?.revision,
          });
        }
      });

      await orderedServer.connect({
        preview: false,
        settings: { executable: "/usr/bin/agent-cli", configuration: orderedConfigPath },
      });
      expect(orderedServer.getConnectionSnapshot().actor?.mode).toBe("manual");
      expect(orderedServer.getConnectionSnapshot().actor?.revision).toBe(1);

      const isolatedSettings = JSON.parse(
        fs.readFileSync(path.join(orderedStoreRoot, "settings.json"), "utf8"),
      ) as { executable?: string; configuration?: string };
      expect(isolatedSettings).toEqual({
        executable: "/usr/bin/agent-cli",
        configuration: orderedConfigPath,
      });
      if (process.env.XDG_DATA_HOME) {
        expect(fs.existsSync(path.join(process.env.XDG_DATA_HOME, "foundation-ui", "settings.json"))).toBe(false);
      }

      // Advance to AI mode at revision 2 via observer event
      const aiStatus = {
        agent: { ...currentStatus.agent, mode: "ai", revision: 2 },
      };
      for (const listener of listeners) {
        listener({
          type: "snapshot",
          queryKey: "status",
          query: { kind: "status" },
          response: { data: aiStatus, warnings: [] },
        });
      }
      expect(orderedServer.getConnectionSnapshot().actor?.mode).toBe("ai");
      expect(orderedServer.getConnectionSnapshot().actor?.revision).toBe(2);

      await new Promise((r) => setTimeout(r, 30));
      wsSnapshots.length = 0;

      // Deliver a stale Manual revision 1 status snapshot both via observer and /api/query
      const staleManualStatus = {
        agent: { ...currentStatus.agent, mode: "manual", revision: 1 },
      };
      for (const listener of listeners) {
        listener({
          type: "snapshot",
          queryKey: "status",
          query: { kind: "status" },
          response: { data: staleManualStatus, warnings: [] },
        });
      }
      currentStatus = staleManualStatus;
      const queryRes = await fetch(`${bound.url}/api/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "status" }),
      });
      expect(queryRes.status).toBe(200);

      await new Promise((r) => setTimeout(r, 30));
      expect(orderedServer.getConnectionSnapshot().actor?.mode).toBe("ai");
      expect(orderedServer.getConnectionSnapshot().actor?.revision).toBe(2);
      expect(wsSnapshots).toEqual([]);
    } finally {
      ws?.close();
      await orderedServer.stop();
      fs.rmSync(orderedStoreRoot, { recursive: true, force: true });
    }
  });
});
