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

  it("enforces required reasons, ownership, and revisions for file publish, grant, and delete", async () => {
    const missingReason = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "fileGrant",
        target: PREVIEW_IDS.fileSpec,
        revision: 2,
        body: { agent_id: PREVIEW_IDS.ember, revoke: false, reason: "   " },
      },
    });
    expect(missingReason.status).toBe(400);
    expect(missingReason.data.error.code).toBe("invalid");

    const nonOwner = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "fileDelete",
        target: PREVIEW_IDS.fileChart,
        revision: 3,
        body: { reason: "Non-owner delete attempt" },
      },
    });
    expect(nonOwner.status).toBe(400);
    expect(nonOwner.data.error.code).toBe("permission-denied");

    const staleGrant = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "fileGrant",
        target: PREVIEW_IDS.fileSpec,
        revision: 1,
        body: { agent_id: PREVIEW_IDS.ember, revoke: false, reason: "Stale rev grant" },
      },
    });
    expect(staleGrant.status).toBe(400);
    expect(staleGrant.data.error.code).toBe("conflict");

    const grantOk = await post<{
      ok: boolean;
      response: { data: { revision: number; shared_with: string[] } };
    }>("/api/mutate", {
      mutation: {
        kind: "fileGrant",
        target: PREVIEW_IDS.fileSpec,
        revision: 2,
        body: { agent_id: PREVIEW_IDS.ember, revoke: false, reason: "Share spec with Ember" },
      },
    });
    expect(grantOk.status).toBe(200);
    expect(grantOk.data.response.data.revision).toBe(3);
    expect(grantOk.data.response.data.shared_with).toContain(PREVIEW_IDS.ember);

    const publishOk = await post<{
      ok: boolean;
      response: { data: { revision: number; team_readable: boolean } };
    }>("/api/mutate", {
      mutation: {
        kind: "filePublish",
        target: PREVIEW_IDS.fileSpec,
        revision: 3,
        body: { reason: "Publish architecture spec to team" },
      },
    });
    expect(publishOk.status).toBe(200);
    expect(publishOk.data.response.data.revision).toBe(4);
    expect(publishOk.data.response.data.team_readable).toBe(true);

    const deleteOk = await post<{
      ok: boolean;
      response: { data: { revision: number; state: string; deleted: boolean } };
    }>("/api/mutate", {
      mutation: {
        kind: "fileDelete",
        target: PREVIEW_IDS.fileSpec,
        revision: 4,
        body: { reason: "Remove disposable preview spec" },
      },
    });
    expect(deleteOk.status).toBe(200);
    expect(deleteOk.data.response.data.revision).toBe(5);
    expect(deleteOk.data.response.data.state).toBe("deleted");
    expect(deleteOk.data.response.data.deleted).toBe(true);
  });
});
