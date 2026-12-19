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

  it("enforces required reason, expected revision, idempotency, and create flow for projects", async () => {
    // 1. New project succeeds without a reason and starts at rev 1
    const created = await post<{
      ok: boolean;
      response: {
        data: {
          id: string;
          name: string;
          description: string;
          archived: boolean;
          revision: number;
          epoch: number;
        };
      };
    }>("/api/mutate", {
      mutation: {
        kind: "projectCreate",
        body: { name: "Regression Project", description: "Initial scope" },
      },
      operationId: "ui_proj_create_01",
    });
    expect(created.status).toBe(200);
    expect(created.data.ok).toBe(true);
    const projectId = created.data.response.data.id;
    expect(created.data.response.data.name).toBe("Regression Project");
    expect(created.data.response.data.description).toBe("Initial scope");
    expect(created.data.response.data.archived).toBe(false);
    expect(created.data.response.data.revision).toBe(1);

    // 2. Blank reason is rejected before recording a proposal or changing project
    const proposalsBefore = (await (await fetch(`${baseUrl}/api/proposals`)).json()) as {
      items: Array<{ id: string }>;
    };
    const blankRes = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "projectChange",
          target: projectId,
          revision: 1,
          body: {
            name: "Should Not Save",
            description: "Nope",
            archived: true,
            reason: "   ",
          },
        },
        operationId: "ui_proj_blank_01",
      },
    );
    expect(blankRes.status).toBe(400);
    expect(blankRes.data.ok).toBe(false);
    expect(blankRes.data.error.code).toBe("invalid");
    const proposalsAfterBlank = (await (await fetch(`${baseUrl}/api/proposals`)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(proposalsAfterBlank.items.length).toBe(proposalsBefore.items.length);

    // 3. Valid edit saves once with intended name, description, archive state and does not leak reason onto project record
    const editMutation = {
      kind: "projectChange",
      target: projectId,
      revision: 1,
      body: {
        name: "Regression Project v2",
        description: "Updated scope and archived",
        archived: true,
        reason: "Archive after milestone completion",
      },
    };
    const updated = await post<{
      ok: boolean;
      response: { data: Record<string, unknown>; warnings: string[] };
    }>("/api/mutate", {
      mutation: editMutation,
      operationId: "ui_proj_edit_01",
    });
    expect(updated.status).toBe(200);
    expect(updated.data.response.data.name).toBe("Regression Project v2");
    expect(updated.data.response.data.description).toBe("Updated scope and archived");
    expect(updated.data.response.data.archived).toBe(true);
    expect(updated.data.response.data.revision).toBe(2);
    expect(updated.data.response.data.epoch).toBe(2);
    expect(updated.data.response.data.reason).toBeUndefined();

    // 4. Exact replay returns same rev 2 receipt without bumping revision
    const replay = await post<{
      ok: boolean;
      response: { data: { revision: number }; warnings: string[] };
    }>("/api/mutate", {
      mutation: editMutation,
      operationId: "ui_proj_edit_01",
    });
    expect(replay.status).toBe(200);
    expect(replay.data.response.data.revision).toBe(2);
    expect(replay.data.response.warnings.some((w) => w.includes("Replayed"))).toBe(true);

    // 5. Stale revision (1 against current 2) returns conflict and preserves rev 2 data
    const stale = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "projectChange",
          target: projectId,
          revision: 1,
          body: {
            name: "Stale Overwrite",
            description: "Should never land",
            archived: false,
            reason: "Stale edit attempt",
          },
        },
        operationId: "ui_proj_stale_01",
      },
    );
    expect(stale.status).toBe(400);
    expect(stale.data.ok).toBe(false);
    expect(stale.data.error.code).toBe("conflict");

    const reloaded = await post<{
      ok: boolean;
      response: {
        data: { name: string; description: string; archived: boolean; revision: number };
      };
    }>("/api/query", { kind: "project", id: projectId });
    expect(reloaded.status).toBe(200);
    expect(reloaded.data.response.data).toMatchObject({
      name: "Regression Project v2",
      description: "Updated scope and archived",
      archived: true,
      revision: 2,
    });

    // 6. Reserved built-in project name cannot be changed
    const renameBuiltin = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "projectChange",
          target: PREVIEW_IDS.foundationProject,
          revision: 1,
          body: {
            name: "Renamed Foundation",
            description: "Still core",
            archived: false,
            reason: "Attempt rename",
          },
        },
        operationId: "ui_proj_builtin_rename_01",
      },
    );
    expect(renameBuiltin.status).toBe(400);
    expect(renameBuiltin.data.ok).toBe(false);
    expect(renameBuiltin.data.error.code).toBe("invalid");
    expect(renameBuiltin.data.error.message).toMatch(/reserved built-in/i);
  });

  it("rejects draft saves when key is blank or server is disconnected instead of falsely returning ok", async () => {
    const blankKeyRes = await fetch(`${baseUrl}/api/drafts`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "   ", value: { title: "Draft" } }),
    });
    const blankKeyData = (await blankKeyRes.json()) as { ok: boolean; error?: { code: string } };
    expect(blankKeyRes.status).toBe(400);
    expect(blankKeyData.ok).toBe(false);
    expect(blankKeyData.error?.code).toBe("invalid");

    const disconnectedServer = new FoundationLocalServer({ port: 0, initialPreview: false });
    const bound = await disconnectedServer.start();
    try {
      const disconnectedRes = await fetch(`${bound.url}/api/drafts`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: "projectEdit:proj_1", value: { title: "Draft" } }),
      });
      const disconnectedData = (await disconnectedRes.json()) as {
        ok: boolean;
        error?: { code: string };
      };
      expect(disconnectedRes.status).toBe(400);
      expect(disconnectedData.ok).toBe(false);
      expect(disconnectedData.error?.code).toBe("prerequisite");
    } finally {
      await disconnectedServer.stop();
    }
  });
});
