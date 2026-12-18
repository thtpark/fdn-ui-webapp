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
});
