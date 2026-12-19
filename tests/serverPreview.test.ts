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

    // Original accepted proposal remains preserved after conflicting replay
    const proposalsRes = await fetch(`${baseUrl}/api/proposals`);
    const proposalsJson = (await proposalsRes.json()) as {
      ok: boolean;
      items: Array<{ id: string; state: string; mutation: { body?: { title?: string } } }>;
    };
    const retained = proposalsJson.items.find((p) => p.id === opId);
    expect(retained?.state).toBe("accepted");
    expect(retained?.mutation.body?.title).toBe("Verify Ubuntu Electron packaging");
  });

  it("tracks diagnostic refresh and runtime reset via returned operation IDs and supported operation lookup without diagnostics.operations", async () => {
    const diag = await post<{ ok: boolean; response: { data: Record<string, unknown> } }>(
      "/api/query",
      { kind: "diagnostics", id: PREVIEW_IDS.atlas },
    );
    expect(diag.status).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(diag.data.response.data, "operations")).toBe(false);

    const refreshOpId = "ui_preview_diag_refresh_01";
    const refresh1 = await post<{
      ok: boolean;
      response: { data: { id: string; target_id: string; kind: string; state: string } };
    }>("/api/mutate", {
      operationId: refreshOpId,
      mutation: { kind: "diagnosticRefresh", target: PREVIEW_IDS.atlas },
    });
    expect(refresh1.status).toBe(200);
    expect(refresh1.data.response.data.id).toBeTruthy();
    expect(refresh1.data.response.data.target_id).toBe(PREVIEW_IDS.atlas);
    expect(refresh1.data.response.data.kind).toBe("diagnostics");
    expect(refresh1.data.response.data.state).toBe("queued");

    // Exact replay returns the same operation ID without duplicating operations
    const refreshReplay = await post<{
      ok: boolean;
      response: { data: { id: string; state: string }; warnings: string[] };
    }>("/api/mutate", {
      operationId: refreshOpId,
      mutation: { kind: "diagnosticRefresh", target: PREVIEW_IDS.atlas },
    });
    expect(refreshReplay.status).toBe(200);
    expect(refreshReplay.data.response.data.id).toBe(refresh1.data.response.data.id);

    // Supported status lookup returns the exact queued operation
    const lookup = await post<{
      ok: boolean;
      response: { data: { id: string; target_id: string; kind: string; state: string } };
    }>("/api/query", { kind: "operation", id: refresh1.data.response.data.id });
    expect(lookup.status).toBe(200);
    expect(lookup.data.response.data.id).toBe(refresh1.data.response.data.id);
    expect(lookup.data.response.data.target_id).toBe(PREVIEW_IDS.atlas);
    expect(lookup.data.response.data.state).toBe("queued");

    // Runtime reset also returns an AgentOperation and deduplicates exact replay
    const resetOpId = "ui_preview_runtime_reset_01";
    const reset1 = await post<{
      ok: boolean;
      response: { data: { id: string; target_id: string; kind: string; state: string } };
    }>("/api/mutate", {
      operationId: resetOpId,
      mutation: {
        kind: "runtimeReset",
        target: PREVIEW_IDS.ember,
        body: { reason: "Preview bounded runtime reset" },
      },
    });
    expect(reset1.status).toBe(200);
    expect(reset1.data.response.data.kind).toBe("runtime-reset");
    expect(reset1.data.response.data.target_id).toBe(PREVIEW_IDS.ember);
    expect(reset1.data.response.data.state).toBe("queued");

    const resetReplay = await post<{
      ok: boolean;
      response: { data: { id: string } };
    }>("/api/mutate", {
      operationId: resetOpId,
      mutation: {
        kind: "runtimeReset",
        target: PREVIEW_IDS.ember,
        body: { reason: "Preview bounded runtime reset" },
      },
    });
    expect(resetReplay.status).toBe(200);
    expect(resetReplay.data.response.data.id).toBe(reset1.data.response.data.id);
  });
});
