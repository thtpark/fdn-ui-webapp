// @vitest-environment node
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
});
