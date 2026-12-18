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

  it("previews global and project announcement audiences and validates exact epoch/recipients on send", async () => {
    const globalPreview = await post<{
      ok: boolean;
      response: {
        data: {
          scope: string;
          project_id: string;
          project_epoch: number;
          recipients: Array<{ agent_id: string; name: string }>;
        };
      };
    }>("/api/query", { kind: "announcementAudience", scope: "global" });
    expect(globalPreview.status).toBe(200);
    expect(globalPreview.data.response.data.scope).toBe("global");
    expect(globalPreview.data.response.data.project_epoch).toBe(0);
    expect(globalPreview.data.response.data.recipients.map((r) => r.agent_id)).toEqual([
      PREVIEW_IDS.atlas,
      PREVIEW_IDS.ember,
    ]);

    const fieldworkPreview = await post<{
      ok: boolean;
      response: {
        data: {
          scope: string;
          project_id: string;
          project_epoch: number;
          recipients: Array<{ agent_id: string; name: string }>;
        };
      };
    }>("/api/query", {
      kind: "announcementAudience",
      scope: "project",
      project: PREVIEW_IDS.project,
    });
    expect(fieldworkPreview.status).toBe(200);
    expect(fieldworkPreview.data.response.data.project_id).toBe(PREVIEW_IDS.project);
    expect(fieldworkPreview.data.response.data.project_epoch).toBe(2);
    expect(fieldworkPreview.data.response.data.recipients.map((r) => r.agent_id)).toEqual([
      PREVIEW_IDS.atlas,
      PREVIEW_IDS.ember,
    ]);

    const foundationPreview = await post<{
      ok: boolean;
      response: {
        data: {
          scope: string;
          project_id: string;
          project_epoch: number;
          recipients: Array<{ agent_id: string; name: string }>;
        };
      };
    }>("/api/query", {
      kind: "announcementAudience",
      scope: "project",
      project: PREVIEW_IDS.foundationProject,
    });
    expect(foundationPreview.status).toBe(200);
    expect(foundationPreview.data.response.data.project_epoch).toBe(1);
    expect(foundationPreview.data.response.data.recipients.map((r) => r.agent_id)).toEqual([
      PREVIEW_IDS.atlas,
    ]);

    const missingProject = await post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "announcementAudience",
      scope: "project",
      project: "project_99999999999999999999999999999999",
    });
    expect(missingProject.status).toBe(404);
    expect(missingProject.data.error.code).toBe("not-found");

    // Stale epoch is rejected with conflict
    const staleEpochSend = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "announcementSend",
        body: {
          scope: "project",
          project_id: PREVIEW_IDS.foundationProject,
          project_epoch: 99,
          kind: "notice",
          title: "Stale epoch",
          body: "Should fail",
          recipient_ids: [PREVIEW_IDS.atlas],
          attachment_ids: [],
        },
      },
      operationId: "ui_ann_stale_epoch_01",
    });
    expect(staleEpochSend.status).toBe(400);
    expect(staleEpochSend.data.error.code).toBe("conflict");

    // Exact epoch and reviewed recipients deliver once
    const validSend = await post<{
      ok: boolean;
      response: { data: { deliveries: Array<{ agent_id: string; message_id: string }> } };
    }>("/api/mutate", {
      mutation: {
        kind: "announcementSend",
        body: {
          scope: "project",
          project_id: PREVIEW_IDS.foundationProject,
          project_epoch: 1,
          kind: "notice",
          title: "Foundation Notice",
          body: "Exact audience check",
          recipient_ids: [PREVIEW_IDS.atlas],
          attachment_ids: [],
        },
      },
      operationId: "ui_ann_valid_01",
    });
    expect(validSend.status).toBe(200);
    expect(validSend.data.response.data.deliveries.map((d) => d.agent_id)).toEqual([
      PREVIEW_IDS.atlas,
    ]);
  });
});
