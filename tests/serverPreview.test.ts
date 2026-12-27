// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FoundationLocalServer } from "../server/appServer";
import { queryKey, taskDiscussionQuery } from "../shared/commands";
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

  it("emits matching discussion snapshots on comment add/edit and enforces idempotent replay", async () => {
    const discussionQ = taskDiscussionQuery(PREVIEW_IDS.taskOnboarding);
    const expectedKey = queryKey(discussionQ);

    const wsUrl = baseUrl.replace(/^http/, "ws") + "/ws";
    const ws = new WebSocket(wsUrl);
    const frames: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      try {
        frames.push(JSON.parse(String(raw)) as Record<string, unknown>);
      } catch {
        // Ignore
      }
    });

    try {
      const subRes = await post<{ ok: boolean }>("/api/subscriptions", {
        queries: [discussionQ],
      });
      expect(subRes.status).toBe(200);

      const opId = "ui_comment_replay_test_01";
      const commentMutation = {
        kind: "commentAdd",
        target: PREVIEW_IDS.taskOnboarding,
        body: { body: "Server preview live comment check", attachment_ids: [] },
      };
      const added = await post<{ ok: boolean; response: { data: { id: string; revision: number } } }>(
        "/api/mutate",
        { mutation: commentMutation, operationId: opId },
      );
      expect(added.status).toBe(200);
      const commentId = added.data.response.data.id;

      // Exact replay returns same ID without creating a duplicate comment
      const replayed = await post<{ ok: boolean; response: { data: { id: string } } }>(
        "/api/mutate",
        { mutation: commentMutation, operationId: opId },
      );
      expect(replayed.status).toBe(200);
      expect(replayed.data.response.data.id).toBe(commentId);

      // Edit comment with expected revision 1 -> 2
      const edited = await post<{ ok: boolean; response: { data: { id: string; revision: number; body: string } } }>(
        "/api/mutate",
        {
          mutation: {
            kind: "commentEdit",
            target: commentId,
            revision: 1,
            body: { body: "Server preview live comment EDITED" },
          },
          operationId: "ui_comment_edit_test_01",
        },
      );
      expect(edited.status).toBe(200);
      expect(edited.data.response.data.revision).toBe(2);

      // Stale revision edit must conflict
      const stale = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation: {
          kind: "commentEdit",
          target: commentId,
          revision: 1,
          body: { body: "Stale overwrite attempt" },
        },
        operationId: "ui_comment_edit_stale_01",
      });
      expect(stale.data.ok).toBe(false);
      expect(stale.data.error.code).toBe("conflict");

      // Wait briefly for WS frames to flush
      await new Promise((r) => setTimeout(r, 50));
      const discSnapshots = frames.filter((f) => {
        if (f.type !== "observation") return false;
        const ev = f.event as Record<string, unknown> | undefined;
        return ev?.type === "snapshot" && ev.queryKey === expectedKey;
      });
      expect(discSnapshots.length).toBeGreaterThanOrEqual(2);
      const latestEv = discSnapshots[discSnapshots.length - 1].event as {
        response: { data: { items: Array<{ id: string; body: string }> } };
      };
      expect(latestEv.response.data.items).toHaveLength(50);
      const matches = latestEv.response.data.items.filter((i) => i.id === commentId);
      expect(matches).toHaveLength(1);
      expect(matches[0].body).toBe("Server preview live comment EDITED");

      // Editing a comment on page 2 (loaded via Load more cursor) updates page 2 and emits a page-1 snapshot trigger
      const page1 = await post<{
        ok: boolean;
        response: { data: { next_cursor: string; items: Array<{ id: string }> } };
      }>("/api/query", discussionQ);
      expect(page1.status).toBe(200);
      expect(page1.data.response.data.next_cursor).toBeTruthy();

      const page2Before = await post<{
        ok: boolean;
        response: { data: { items: Array<{ id: string; kind: string; revision: number; body: string }> } };
      }>("/api/query", taskDiscussionQuery(PREVIEW_IDS.taskOnboarding, page1.data.response.data.next_cursor));
      expect(page2Before.status).toBe(200);
      const page2Comment = page2Before.data.response.data.items.find((i) => i.kind === "comment");
      expect(page2Comment).toBeDefined();

      const snapshotCountBeforePage2Edit = frames.length;
      const page2Edited = await post<{
        ok: boolean;
        response: { data: { id: string; revision: number; body: string } };
      }>("/api/mutate", {
        mutation: {
          kind: "commentEdit",
          target: page2Comment!.id,
          revision: page2Comment!.revision,
          body: { body: "Page 2 comment edited cleanly" },
        },
        operationId: "ui_page2_comment_edit_01",
      });
      expect(page2Edited.status).toBe(200);
      expect(page2Edited.data.response.data.revision).toBe(page2Comment!.revision + 1);

      await new Promise((r) => setTimeout(r, 50));
      const newPage1Snapshots = frames.slice(snapshotCountBeforePage2Edit).filter((f) => {
        if (f.type !== "observation") return false;
        const ev = f.event as Record<string, unknown> | undefined;
        return ev?.type === "snapshot" && ev.queryKey === expectedKey;
      });
      expect(newPage1Snapshots.length).toBeGreaterThanOrEqual(1);

      const page2After = await post<{
        ok: boolean;
        response: { data: { items: Array<{ id: string; revision: number; body: string }> } };
      }>("/api/query", taskDiscussionQuery(PREVIEW_IDS.taskOnboarding, page1.data.response.data.next_cursor));
      const updatedPage2Entry = page2After.data.response.data.items.find(
        (i) => i.id === page2Comment!.id,
      );
      expect(updatedPage2Entry?.body).toBe("Page 2 comment edited cleanly");
      expect(updatedPage2Entry?.revision).toBe(page2Comment!.revision + 1);
    } finally {
      ws.close();
    }
  });
});
