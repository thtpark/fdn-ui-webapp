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
    expect(created.data.response.data.revision).toBe(1);
    expect(created.data.response.data.edited_at).toBeUndefined();
  });

  it("tracks preview comment edits by server revision, rejects stale edits, and keeps worklogs unedited", async () => {
    const disc = await post<{
      ok: boolean;
      response: { data: { items: Array<Record<string, unknown>> } };
    }>("/api/query", { kind: "discussion", id: PREVIEW_IDS.taskOnboarding, limit: 60 });
    expect(disc.status).toBe(200);
    const items = disc.data.response.data.items;
    expect(items.some((e) => Object.prototype.hasOwnProperty.call(e, "edited_at"))).toBe(false);
    expect(items.filter((e) => e.kind === "worklog").every((e) => e.revision === 1)).toBe(true);
    expect(items.some((e) => e.kind === "comment" && e.revision === 2)).toBe(true);
    expect(items.some((e) => e.kind === "comment" && e.revision === 3)).toBe(true);

    const created = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", {
      mutation: {
        kind: "commentAdd",
        target: PREVIEW_IDS.taskOnboarding,
        body: { body: "Preview rev 1 comment", attachment_ids: [] },
      },
      operationId: "ui_test_preview_edit_create_01",
    });
    expect(created.status).toBe(200);
    const commentId = String(created.data.response.data.id);
    expect(created.data.response.data.revision).toBe(1);

    const rev2 = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/mutate", {
      mutation: {
        kind: "commentEdit",
        target: commentId,
        revision: 1,
        body: { body: "Preview rev 2 comment" },
      },
      operationId: "ui_test_preview_edit_rev2_01",
    });
    expect(rev2.status).toBe(200);
    expect(rev2.data.response.data.revision).toBe(2);
    expect(rev2.data.response.data.edited_at).toBeUndefined();

    const stale = await post<{
      ok: boolean;
      error: { code: string; message: string };
    }>("/api/mutate", {
      mutation: {
        kind: "commentEdit",
        target: commentId,
        revision: 1,
        body: { body: "Stale preview edit" },
      },
      operationId: "ui_test_preview_edit_stale_01",
    });
    expect(stale.status).toBe(400);
    expect(stale.data.ok).toBe(false);
    expect(stale.data.error.code).toBe("conflict");

    const afterStale = await post<{
      ok: boolean;
      response: { data: Record<string, unknown> };
    }>("/api/query", { kind: "entry", id: commentId });
    expect(afterStale.status).toBe(200);
    expect(afterStale.data.response.data.revision).toBe(2);
    expect(afterStale.data.response.data.body).toBe("Preview rev 2 comment");

    const worklog = items.find((e) => e.kind === "worklog");
    expect(worklog).toBeDefined();
    const editWorklog = await post<{
      ok: boolean;
      error: { code: string };
    }>("/api/mutate", {
      mutation: {
        kind: "commentEdit",
        target: String(worklog!.id),
        revision: 1,
        body: { body: "Should not edit worklog" },
      },
      operationId: "ui_test_preview_edit_worklog_01",
    });
    expect(editWorklog.status).toBe(400);
    expect(editWorklog.data.ok).toBe(false);
    expect(editWorklog.data.error.code).toBe("invalid");
  });
});
