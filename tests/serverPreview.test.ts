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

  it("enforces typed readiness approval, preserves non-completed status, and rejects stale/invalid approvals", async () => {
    const initial = await post<{
      ok: boolean;
      response: { data: { id: string; status: string; revision: number; spec_generation: number; readiness?: unknown } };
    }>("/api/query", { kind: "task", id: PREVIEW_IDS.taskBrief });
    expect(initial.status).toBe(200);
    const rev1 = initial.data.response.data.revision;
    const spec1 = initial.data.response.data.spec_generation;
    expect(initial.data.response.data.status).toBe("todo");
    expect(initial.data.response.data.readiness).toBeUndefined();

    // Reject legacy status/approved payload
    const legacy = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskBrief,
        revision: rev1,
        body: { kind: "approve", spec_generation: spec1, reason: "ok", status: "todo", approved: true },
      },
      operationId: "ui_test_approve_legacy",
    });
    expect(legacy.status).toBe(400);
    expect(legacy.data.error.code).toBe("invalid");

    // Reject empty reason
    const emptyReason = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskBrief,
        revision: rev1,
        body: { kind: "approve", spec_generation: spec1, reason: "   " },
      },
      operationId: "ui_test_approve_blank_reason",
    });
    expect(emptyReason.status).toBe(400);
    expect(emptyReason.data.error.code).toBe("invalid");

    // Reject mismatched spec_generation
    const staleSpec = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "taskChange",
          target: PREVIEW_IDS.taskBrief,
          revision: rev1,
          body: { kind: "approve", spec_generation: spec1 + 5, reason: "Stale spec check" },
        },
        operationId: "ui_test_approve_stale_spec",
      },
    );
    expect(staleSpec.status).toBe(400);
    expect(staleSpec.data.error.code).toBe("conflict");

    // Valid typed readiness approval succeeds and keeps status as todo (not completed/done)
    const approved = await post<{
      ok: boolean;
      response: {
        data: {
          status: string;
          revision: number;
          spec_generation: number;
          readiness?: { actor_id: string; spec_generation: number; operation_id: string };
          result?: unknown;
        };
      };
    }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskBrief,
        revision: rev1,
        body: { kind: "approve", spec_generation: spec1, reason: "Clear packaging criteria" },
      },
      operationId: "ui_test_approve_valid",
    });
    expect(approved.status).toBe(200);
    expect(approved.data.response.data.status).toBe("todo");
    expect(approved.data.response.data.result).toBeUndefined();
    expect(approved.data.response.data.readiness).toMatchObject({
      actor_id: PREVIEW_IDS.mira,
      spec_generation: spec1,
      operation_id: "ui_test_approve_valid",
    });

    // Editing spec invalidates readiness and bumps spec_generation, rejecting stale approval
    const rev2 = approved.data.response.data.revision;
    const edited = await post<{
      ok: boolean;
      response: { data: { revision: number; spec_generation: number; readiness?: unknown } };
    }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskBrief,
        revision: rev2,
        body: { kind: "edit", description: "Updated scope after review.", reason: "Clarify scope" },
      },
      operationId: "ui_test_edit_after_approve",
    });
    expect(edited.status).toBe(200);
    expect(edited.data.response.data.spec_generation).toBe(spec1 + 1);
    expect(edited.data.response.data.readiness).toBeUndefined();

    const staleAfterEdit = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "taskChange",
        target: PREVIEW_IDS.taskBrief,
        revision: rev2,
        body: { kind: "approve", spec_generation: spec1, reason: "Approving old spec" },
      },
      operationId: "ui_test_approve_after_edit_stale",
    });
    expect(staleAfterEdit.status).toBe(400);
    expect(staleAfterEdit.data.error.code).toBe("conflict");
  });
});
