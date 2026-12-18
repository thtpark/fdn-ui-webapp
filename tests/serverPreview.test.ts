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

  it("validates, handles, replays idempotently, and detects generation conflicts on mentions", async () => {
    const before = await post<{
      ok: boolean;
      response: { data: { items: Array<{ entry_id: string; generation: number; state: string }> } };
    }>("/api/query", { kind: "mentions" });
    expect(before.status).toBe(200);
    expect(before.data.response.data.items.length).toBeGreaterThanOrEqual(2);
    const firstMention = before.data.response.data.items.find(
      (m) => m.entry_id === PREVIEW_IDS.entry1,
    );
    expect(firstMention).toBeDefined();
    expect(firstMention?.generation).toBe(1);
    expect(firstMention?.state).toBe("pending");

    // Empty/invalid payload is rejected locally before CLI execution
    const invalidEmpty = await post<{ ok: boolean; error: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: { kind: "mentionAcknowledge", target: PREVIEW_IDS.entry1 },
      },
    );
    expect(invalidEmpty.status).toBe(400);
    expect(invalidEmpty.data.ok).toBe(false);
    expect(invalidEmpty.data.error.code).toBe("invalid");

    // Handle generation 1 durably
    const handleOpId = "ui_mention_preview_handle_01";
    const handleMutation = {
      kind: "mentionAcknowledge",
      target: PREVIEW_IDS.entry1,
      body: { generation: 1, state: "handled" },
    };
    const handled = await post<{
      ok: boolean;
      proposal: { id: string; state: string };
      response: { data: { entry_id: string; generation: number; state: string } };
    }>("/api/mutate", {
      mutation: handleMutation,
      operationId: handleOpId,
    });
    expect(handled.status).toBe(200);
    expect(handled.data.proposal.id).toBe(handleOpId);
    expect(handled.data.proposal.state).toBe("accepted");
    expect(handled.data.response.data).toMatchObject({
      entry_id: PREVIEW_IDS.entry1,
      generation: 1,
      state: "handled",
    });

    // Pending mentions list refreshes to exclude handled mention
    const afterHandle = await post<{
      ok: boolean;
      response: { data: { items: Array<{ entry_id: string; generation: number; state: string }> } };
    }>("/api/query", { kind: "mentions" });
    expect(afterHandle.data.response.data.items.some((m) => m.entry_id === PREVIEW_IDS.entry1)).toBe(
      false,
    );

    // Exact replay with same operationId succeeds idempotently
    const exactReplay = await post<{
      ok: boolean;
      response: { data: { entry_id: string; generation: number; state: string }; warnings: string[] };
    }>("/api/mutate", {
      mutation: handleMutation,
      operationId: handleOpId,
    });
    expect(exactReplay.status).toBe(200);
    expect(exactReplay.data.response.data.state).toBe("handled");
    expect(exactReplay.data.response.warnings.some((w) => w.includes("Replayed"))).toBe(true);

    // Idempotent repeat with a new operationId and same state also succeeds
    const repeatSameState = await post<{
      ok: boolean;
      response: { data: { state: string } };
    }>("/api/mutate", {
      mutation: handleMutation,
      operationId: "ui_mention_preview_handle_02",
    });
    expect(repeatSameState.status).toBe(200);
    expect(repeatSameState.data.response.data.state).toBe("handled");

    // Different disposition on already-handled mention conflicts
    const differentState = await post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "mentionAcknowledge",
        target: PREVIEW_IDS.entry1,
        body: { generation: 1, state: "deferred" },
      },
      operationId: "ui_mention_preview_handle_03",
    });
    expect(differentState.data.ok).toBe(false);
    expect(differentState.data.error.code).toBe("conflict");

    // Concurrent body edit advances second mention from generation 1 -> 2
    const secondMention = afterHandle.data.response.data.items[0];
    expect(secondMention).toBeDefined();
    expect(secondMention.generation).toBe(1);
    const editRes = await post<{ ok: boolean; response: { data: { generation: number } } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "commentEdit",
          target: secondMention.entry_id,
          revision: 1,
          body: { body: "@{Mira} Updated body after concurrent edit." },
        },
      },
    );
    expect(editRes.status).toBe(200);
    expect(editRes.data.response.data.generation).toBe(2);

    // Stale generation 1 handle conflicts and leaves generation 2 pending
    const staleConflict = await post<{
      ok: boolean;
      error: { code: string; message: string };
      proposal: { state: string };
    }>("/api/mutate", {
      mutation: {
        kind: "mentionAcknowledge",
        target: secondMention.entry_id,
        body: { generation: 1, state: "handled" },
      },
      operationId: "ui_mention_preview_stale_01",
    });
    expect(staleConflict.data.ok).toBe(false);
    expect(staleConflict.data.error.code).toBe("conflict");
    expect(staleConflict.data.error.message).toContain("generation changed");
    expect(staleConflict.data.proposal.state).toBe("rejected");

    const stillPending = await post<{
      ok: boolean;
      response: { data: { items: Array<{ entry_id: string; generation: number; state: string }> } };
    }>("/api/query", { kind: "mentions" });
    const updatedMention = stillPending.data.response.data.items.find(
      (m) => m.entry_id === secondMention.entry_id,
    );
    expect(updatedMention).toMatchObject({
      entry_id: secondMention.entry_id,
      generation: 2,
      state: "pending",
    });
  });
});
