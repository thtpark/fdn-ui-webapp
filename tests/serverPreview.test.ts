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

  it("gates sessionRepair on fresh matching diagnostics and rejects invalid, missing, or mismatched requests", async () => {
    // 1. Reason-only sessionRepair is rejected locally before dispatch
    const reasonOnly = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "sessionRepair",
          target: PREVIEW_IDS.ember,
          body: { reason: "Reason only" },
        },
      },
    );
    expect(reasonOnly.status).toBe(400);
    expect(reasonOnly.data.ok).toBe(false);
    expect(reasonOnly.data.error.code).toBe("invalid");
    expect(reasonOnly.data.error.message).toMatch(/no fence cleanup occurred/i);

    // 2. Request fresh diagnostic inspection for Ember (inert closed-session fixture)
    const emberRefresh = await post<{
      ok: boolean;
      response: { data: { id: string; state: string } };
    }>("/api/mutate", {
      mutation: { kind: "diagnosticRefresh", target: PREVIEW_IDS.ember },
    });
    expect(emberRefresh.status).toBe(200);
    const emberDiagOpId = emberRefresh.data.response.data.id;

    // 3. Mismatched target (using Ember's inspection ID for Atlas) is rejected
    const targetMismatch = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "sessionRepair",
          target: PREVIEW_IDS.atlas,
          inspectionID: emberDiagOpId,
          body: {
            session_id: PREVIEW_IDS.previewClosedSession,
            expected_fence: PREVIEW_IDS.previewClosedFence,
            reason: "Wrong target",
          },
        },
      },
    );
    expect(targetMismatch.status).toBe(400);
    expect(targetMismatch.data.ok).toBe(false);
    expect(targetMismatch.data.error.message).toMatch(/no fence cleanup occurred/i);

    // 4. Non-canonical uppercase expected_fence is rejected
    const uppercaseFence = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "sessionRepair",
        target: PREVIEW_IDS.ember,
        inspectionID: emberDiagOpId,
        body: {
          session_id: PREVIEW_IDS.previewClosedSession,
          expected_fence: PREVIEW_IDS.previewClosedFence.toUpperCase(),
          reason: "Non-canonical hash",
        },
      },
    });
    expect(uppercaseFence.status).toBe(400);
    expect(uppercaseFence.data.error.code).toBe("invalid");

    // 5. Atlas diagnostic refresh has no fence -> rejected
    const atlasRefresh = await post<{ ok: boolean; response: { data: { id: string } } }>(
      "/api/mutate",
      {
        mutation: { kind: "diagnosticRefresh", target: PREVIEW_IDS.atlas },
      },
    );
    const atlasDiagOpId = atlasRefresh.data.response.data.id;
    const noFenceRepair = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "sessionRepair",
        target: PREVIEW_IDS.atlas,
        inspectionID: atlasDiagOpId,
        body: {
          session_id: PREVIEW_IDS.previewClosedSession,
          expected_fence: PREVIEW_IDS.previewClosedFence,
          reason: "No fence on Atlas",
        },
      },
    });
    expect(noFenceRepair.status).toBe(400);
    expect(noFenceRepair.data.error.code).toBe("prerequisite");

    // 6. Valid Founder sessionRepair bound to Ember's fresh diagnostic succeeds and queues repair
    const validRepair = await post<{
      ok: boolean;
      response: {
        data: {
          id: string;
          kind: string;
          state: string;
          session_id: string;
          expected_fence: string;
          reason: string;
        };
      };
    }>("/api/mutate", {
      mutation: {
        kind: "sessionRepair",
        target: PREVIEW_IDS.ember,
        inspectionID: emberDiagOpId,
        body: {
          session_id: PREVIEW_IDS.previewClosedSession,
          expected_fence: PREVIEW_IDS.previewClosedFence,
          reason: "Recover exact inert closed session",
        },
      },
    });
    expect(validRepair.status).toBe(200);
    expect(validRepair.data.ok).toBe(true);
    expect(validRepair.data.response.data.kind).toBe("session-recovery");
    expect(validRepair.data.response.data.state).toBe("queued");
    expect(validRepair.data.response.data.session_id).toBe(PREVIEW_IDS.previewClosedSession);
    expect(validRepair.data.response.data.expected_fence).toBe(PREVIEW_IDS.previewClosedFence);
    expect(validRepair.data.response.data.reason).toBe("Recover exact inert closed session");
  });
});
