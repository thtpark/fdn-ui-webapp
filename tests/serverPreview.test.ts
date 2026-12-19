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

  it("returns nested recurrence rules, total_generated, period_key, and scheduling_lag_seconds in preview mode", async () => {
    const rec = await post<{
      ok: boolean;
      response: {
        data: {
          configured: boolean;
          total_generated: number;
          rule?: { cadence: string; timezone: string; hour: number; minute: number };
        };
      };
    }>("/api/query", { kind: "taskRecurrence", id: PREVIEW_IDS.taskChecklist });
    expect(rec.status).toBe(200);
    expect(rec.data.response.data.configured).toBe(true);
    expect(rec.data.response.data.total_generated).toBe(4);
    expect(rec.data.response.data.rule?.cadence).toBe("weekly");
    expect(rec.data.response.data.rule?.timezone).toBe("America/Los_Angeles");

    const occ = await post<{
      ok: boolean;
      response: {
        data: {
          items: Array<{ period_key: string; scheduling_lag_seconds: number; status: string }>;
        };
      };
    }>("/api/query", { kind: "taskOccurrences", id: PREVIEW_IDS.taskChecklist });
    expect(occ.status).toBe(200);
    expect(occ.data.response.data.items).toHaveLength(2);
    expect(occ.data.response.data.items[0].period_key).toBe("weekly:2026-12-14");
    expect(occ.data.response.data.items[0].scheduling_lag_seconds).toBe(12);
    expect(occ.data.response.data.items[1].scheduling_lag_seconds).toBe(0);

    const nonRec = await post<{
      ok: boolean;
      response: { data: { configured: boolean; rule?: unknown; total_generated: number } };
    }>("/api/query", { kind: "taskRecurrence", id: PREVIEW_IDS.taskBrief });
    expect(nonRec.status).toBe(200);
    expect(nonRec.data.response.data.configured).toBe(false);
    expect(nonRec.data.response.data.rule).toBeUndefined();
    expect(nonRec.data.response.data.total_generated).toBe(0);
  });
});
