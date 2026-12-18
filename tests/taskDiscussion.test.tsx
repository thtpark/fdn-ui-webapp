import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { queryKey, taskDiscussionQuery } from "../shared/commands";
import type { JSONObject, Mutation, ReadQuery } from "../shared/types";

const ACTOR_FOUNDER = "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ACTOR_DELEGATE = "agent_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const PROJECT_ID = "project_11111111111111111111111111111111";
const TASK_A = "task_11111111111111111111111111111111";
const TASK_B = "task_22222222222222222222222222222222";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
  }

  emitOpen() {
    this.onopen?.();
  }

  emitMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitClose() {
    this.closed = true;
    this.onclose?.();
  }

  close() {
    this.closed = true;
  }
}

interface MockBackendOptions {
  discussions?: Record<string, JSONObject[]>;
  delayDiscussionOnce?: { taskId: string; promise: Promise<void> };
  failCommentAddOnce?: boolean;
}

function createMockBackend(opts: MockBackendOptions = {}) {
  const discussions: Record<string, JSONObject[]> = {
    [TASK_A]: [
      {
        id: "comment_00000000000000000000000000000001",
        task_id: TASK_A,
        kind: "comment",
        author_id: ACTOR_FOUNDER,
        body: "Initial comment on Task Alpha",
        generation: 1,
        revision: 1,
        created_at: 1700000100,
        updated_at: 1700000100,
      },
    ],
    [TASK_B]: [
      {
        id: "comment_00000000000000000000000000000002",
        task_id: TASK_B,
        kind: "comment",
        author_id: ACTOR_DELEGATE,
        body: "Initial comment on Task Beta",
        generation: 1,
        revision: 1,
        created_at: 1700000200,
        updated_at: 1700000200,
      },
    ],
    ...(opts.discussions ?? {}),
  };

  const tasks: Record<string, JSONObject> = {
    [TASK_A]: {
      id: TASK_A,
      project_id: PROJECT_ID,
      title: "Task Alpha",
      description: "Alpha description",
      acceptance_criteria: "Alpha criteria",
      status: "todo",
      priority: 2,
      importance: 2,
      assignee_id: ACTOR_DELEGATE,
      revision: 1,
      spec_generation: 1,
      result_generation: 0,
      created_at: 1700000000,
      updated_at: 1700000300,
    },
    [TASK_B]: {
      id: TASK_B,
      project_id: PROJECT_ID,
      title: "Task Beta",
      description: "Beta description",
      acceptance_criteria: "Beta criteria",
      status: "todo",
      priority: 2,
      importance: 2,
      assignee_id: ACTOR_DELEGATE,
      revision: 1,
      spec_generation: 1,
      result_generation: 0,
      created_at: 1700000000,
      updated_at: 1700000200,
    },
  };

  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    actor: {
      id: ACTOR_FOUNDER,
      name: "SimFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
      raw: {},
    },
    availableCommands: ["comment add", "comment edit", "worklog add", "discussion list"],
    unresolvedCount: 0,
  };

  let entrySeq = 100;
  let delayedOnceUsed = false;
  let failCommentAddUsed = false;
  const subscriptionHistory: ReadQuery[][] = [];
  const queryHistory: ReadQuery[] = [];
  const mutationHistory: Array<{ mutation: Mutation; operationId?: string }> = [];

  function pageForTask(taskId: string, limit = 50, cursor = "") {
    const all = [...(discussions[taskId] ?? [])].sort(
      (a, b) => Number(b.created_at ?? 0) - Number(a.created_at ?? 0),
    );
    const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
    const items = all.slice(offset, offset + limit);
    const next_cursor = offset + limit < all.length ? String(offset + limit) : "";
    return { items, next_cursor };
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    const respond = (payload: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    });

    if (url === "/api/connection") {
      return respond({ ok: true, snapshot });
    }
    if (url === "/api/proposals" || url === "/api/saved-filters" || url === "/api/chat/conversations") {
      return respond({ ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return respond({ ok: true, providers: [] });
    }
    if (url.startsWith("/api/drafts")) {
      if (method === "GET") return respond({ ok: true, draft: null });
      return respond({ ok: true });
    }
    if (url === "/api/subscriptions") {
      const queries = (body.queries as ReadQuery[]) ?? [];
      subscriptionHistory.push(queries);
      return respond({ ok: true });
    }
    if (url === "/api/query") {
      const q = body as unknown as ReadQuery;
      queryHistory.push(q);
      switch (q.kind) {
        case "agents":
          return respond({
            ok: true,
            response: {
              data: {
                items: [
                  { id: ACTOR_FOUNDER, name: "SimFounder", founder: true, active: true, mode: "manual" },
                  { id: ACTOR_DELEGATE, name: "SimDelegate", founder: false, active: true, mode: "ai" },
                ],
              },
              warnings: [],
            },
          });
        case "projects":
          return respond({
            ok: true,
            response: {
              data: { items: [{ id: PROJECT_ID, name: "MVP Project", owner_id: ACTOR_FOUNDER }] },
              warnings: [],
            },
          });
        case "tasks":
          return respond({
            ok: true,
            response: { data: { items: Object.values(tasks) }, warnings: [] },
          });
        case "task":
          return respond({
            ok: true,
            response: { data: tasks[q.id ?? ""] ?? null, warnings: [] },
          });
        case "discussion": {
          const tid = q.id ?? "";
          if (
            opts.delayDiscussionOnce &&
            !delayedOnceUsed &&
            opts.delayDiscussionOnce.taskId === tid &&
            !q.cursor
          ) {
            delayedOnceUsed = true;
            const staleSnapshot = pageForTask(tid, q.limit ?? 50, "");
            await opts.delayDiscussionOnce.promise;
            return respond({
              ok: true,
              response: { data: staleSnapshot, warnings: [] },
            });
          }
          return respond({
            ok: true,
            response: { data: pageForTask(tid, q.limit ?? 50, q.cursor ?? ""), warnings: [] },
          });
        }
        case "taskSummary":
          return respond({
            ok: true,
            response: { data: { todo: Object.keys(tasks).length }, warnings: [] },
          });
        default:
          return respond({ ok: true, response: { data: { items: [] }, warnings: [] } });
      }
    }
    if (url === "/api/mutate") {
      const mutation = body.mutation as Mutation;
      const operationId = body.operationId as string | undefined;
      mutationHistory.push({ mutation, operationId });
      const now = 1700001000 + entrySeq;
      if (mutation.kind === "commentAdd" || mutation.kind === "worklog") {
        if (mutation.kind === "commentAdd" && opts.failCommentAddOnce && !failCommentAddUsed) {
          failCommentAddUsed = true;
          return respond(
            {
              ok: false,
              error: { code: "unavailable", message: "Transient server restart", retryable: true },
            },
            400,
          );
        }
        const tid = mutation.target ?? "";
        const mBody = mutation.body ?? {};
        const entry: JSONObject = {
          id: `${mutation.kind === "worklog" ? "worklog" : "comment"}_${String(entrySeq++).padStart(32, "0")}`,
          task_id: tid,
          kind: mutation.kind === "worklog" ? "worklog" : "comment",
          author_id: ACTOR_FOUNDER,
          body: String(mBody.body ?? ""),
          ...(mBody.parent_id ? { parent_id: String(mBody.parent_id) } : {}),
          generation: 1,
          revision: 1,
          created_at: now,
          updated_at: now,
        };
        discussions[tid] = [...(discussions[tid] ?? []), entry];
        return respond({
          ok: true,
          response: { data: entry, operation_id: operationId ?? "ui_op", warnings: [] },
          proposal: { id: operationId ?? "ui_op", state: "accepted", result: entry, warnings: [] },
          snapshot,
        });
      }
      if (mutation.kind === "commentEdit") {
        const targetId = mutation.target ?? "";
        for (const tid of Object.keys(discussions)) {
          const idx = discussions[tid].findIndex((e) => e.id === targetId);
          if (idx >= 0) {
            const existing = discussions[tid][idx];
            const currentRev = Number(existing.revision ?? 1);
            if (mutation.revision !== undefined && mutation.revision !== currentRev) {
              return respond(
                { ok: false, error: { code: "conflict", message: "Revision mismatch", retryable: false } },
                400,
              );
            }
            const updated: JSONObject = {
              ...existing,
              body: String(mutation.body?.body ?? existing.body),
              generation: Number(existing.generation ?? 1) + 1,
              revision: currentRev + 1,
              updated_at: now,
            };
            discussions[tid][idx] = updated;
            return respond({
              ok: true,
              response: { data: updated, operation_id: operationId ?? "ui_op", warnings: [] },
              proposal: { id: operationId ?? "ui_op", state: "accepted", result: updated, warnings: [] },
              snapshot,
            });
          }
        }
      }
      return respond({
        ok: true,
        response: { data: { ok: true }, operation_id: operationId ?? "ui_op", warnings: [] },
        proposal: { id: operationId ?? "ui_op", state: "accepted", result: { ok: true }, warnings: [] },
        snapshot,
      });
    }
    return respond({ ok: true });
  });

  return {
    discussions,
    fetchMock,
    subscriptionHistory,
    queryHistory,
    mutationHistory,
    pageForTask,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  MockWebSocket.instances = [];
});

describe("Task discussion live refresh, edit, window, and thread isolation", () => {
  it("shows a local comment once immediately, deduplicates duplicate snapshots, and delivers remote post-reconnect comments", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);

    render(<App />);
    const ws = MockWebSocket.instances[0];
    act(() => ws.emitOpen());

    await screen.findByText("Initial comment on Task Alpha");

    // Observer subscription must match the 50-item discussion query
    await waitFor(() => {
      const hasMatchingSub = backend.subscriptionHistory.some((qs) =>
        qs.some((q) => q.kind === "discussion" && q.id === TASK_A && q.limit === 50),
      );
      expect(hasMatchingSub).toBe(true);
    });

    // Submit local comment (even double-clicking Publish sends only one mutation)
    fireEvent.click(screen.getByRole("button", { name: /Add comment/i }));
    const textarea = await screen.findByPlaceholderText("Write Markdown content...");
    fireEvent.change(textarea, { target: { value: "Local comment 101" } });
    const publishBtn = screen.getByRole("button", { name: /^Publish$/i });
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    await screen.findByText("Local comment 101");
    expect(screen.getAllByText("Local comment 101")).toHaveLength(1);
    expect(backend.mutationHistory.filter((m) => m.mutation.kind === "commentAdd")).toHaveLength(1);

    // Duplicate observer deliveries (with and without explicit limit: 50, plus duplicate entry ID) must render once
    const currentPage = backend.pageForTask(TASK_A);
    const duplicatedItems = [...currentPage.items, currentPage.items[0]];
    act(() => {
      ws.emitMessage({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey({ kind: "discussion", id: TASK_A }),
          query: { kind: "discussion", id: TASK_A },
          response: { data: { items: duplicatedItems, next_cursor: "" }, operation_id: null, warnings: [] },
        },
      });
      ws.emitMessage({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey(taskDiscussionQuery(TASK_A)),
          query: taskDiscussionQuery(TASK_A),
          response: { data: { items: duplicatedItems, next_cursor: "" }, operation_id: null, warnings: [] },
        },
      });
    });
    expect(screen.getAllByText("Local comment 101")).toHaveLength(1);

    // Simulate disposable server restart: observer drops live -> reconnects live -> remote comment arrives
    const remoteComment: JSONObject = {
      id: "comment_00000000000000000000000000000999",
      task_id: TASK_A,
      kind: "comment",
      author_id: ACTOR_DELEGATE,
      body: "Remote comment after server restart",
      generation: 1,
      revision: 1,
      created_at: 1700005000,
      updated_at: 1700005000,
    };
    backend.discussions[TASK_A].push(remoteComment);

    act(() => {
      ws.emitMessage({ type: "observation", event: { type: "connection", live: false } });
      ws.emitMessage({ type: "observation", event: { type: "connection", live: true } });
      ws.emitMessage({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey(taskDiscussionQuery(TASK_A)),
          query: taskDiscussionQuery(TASK_A),
          response: { data: backend.pageForTask(TASK_A), operation_id: null, warnings: [] },
        },
      });
    });

    await screen.findByText("Remote comment after server restart");
    expect(screen.getAllByText("Remote comment after server restart")).toHaveLength(1);
    expect(screen.getAllByText("Local comment 101")).toHaveLength(1);
  });

  it("refreshes edited comments (including consecutive edits and live fdn revision badges), worklogs, and manual refresh without stale overwrites", async () => {
    let releaseStaleQuery!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStaleQuery = resolve;
    });
    const backend = createMockBackend({
      delayDiscussionOnce: { taskId: TASK_A, promise: staleGate },
    });
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);

    render(<App />);
    const ws = MockWebSocket.instances[0];
    act(() => ws.emitOpen());

    await screen.findByText("Task Alpha");

    // While initial discussion query is still in flight, submit a local comment and resolve fresh refresh first
    fireEvent.click(screen.getByRole("button", { name: /Add comment/i }));
    fireEvent.change(await screen.findByPlaceholderText("Write Markdown content..."), {
      target: { value: "Editable comment v1" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await screen.findByText("Editable comment v1");

    // Release the older pre-comment query now; sequence guard must ignore the stale response
    await act(async () => {
      releaseStaleQuery();
      await Promise.resolve();
    });
    expect(screen.getByText("Editable comment v1")).toBeInTheDocument();

    // Edit the comment (rev 1 -> 2, fdn omits edited_at and bumps revision/updated_at)
    const entryCard = screen
      .getAllByTestId("discussion-entry")
      .find((el) => el.textContent?.includes("Editable comment v1"));
    expect(entryCard).toBeDefined();
    fireEvent.click(within(entryCard!).getByRole("button", { name: /^Edit$/i }));
    fireEvent.change(await screen.findByPlaceholderText("Write Markdown content..."), {
      target: { value: "Editable comment v2" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));

    await screen.findByText("Editable comment v2");
    expect(screen.queryByText("Editable comment v1")).not.toBeInTheDocument();
    const updatedCard = screen
      .getAllByTestId("discussion-entry")
      .find((el) => el.textContent?.includes("Editable comment v2"));
    expect(updatedCard?.textContent).toContain("(edited)");

    // Consecutive edit must automatically use updated revision 2 (no reload)
    fireEvent.click(within(updatedCard!).getByRole("button", { name: /^Edit$/i }));
    expect(await screen.findByText("Expected revision: 2")).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("Write Markdown content..."), {
      target: { value: "Editable comment v3" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await screen.findByText("Editable comment v3");

    // Add worklog immediately refreshes the same timeline
    fireEvent.click(screen.getByRole("button", { name: /Add worklog/i }));
    fireEvent.change(await screen.findByPlaceholderText("Write Markdown content..."), {
      target: { value: "Worklog live refresh entry" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await screen.findByText("Worklog live refresh entry");

    // Manual timeline Refresh button pulls server-side changes
    backend.discussions[TASK_A].push({
      id: "comment_00000000000000000000000000000777",
      task_id: TASK_A,
      kind: "comment",
      author_id: ACTOR_DELEGATE,
      body: "Comment pulled via manual refresh",
      generation: 1,
      revision: 1,
      created_at: 1700009000,
      updated_at: 1700009000,
    });
    const refreshButtons = screen.getAllByRole("button", { name: /^Refresh$/i });
    fireEvent.click(refreshButtons[refreshButtons.length - 1]);
    await screen.findByText("Comment pulled via manual refresh");
  });

  it("renders all 50 items of the 50-item window, supports Load more, and isolates threads when switching tasks", async () => {
    const sixtyEntries: JSONObject[] = Array.from({ length: 60 }, (_, idx) => ({
      id: `comment_${String(idx + 1).padStart(32, "0")}`,
      task_id: TASK_A,
      kind: "comment",
      author_id: idx % 2 === 0 ? ACTOR_FOUNDER : ACTOR_DELEGATE,
      body: `Alpha entry #${idx + 1}`,
      generation: 1,
      revision: 1,
      created_at: 1700000000 + idx * 10,
      updated_at: 1700000000 + idx * 10,
    }));

    const backend = createMockBackend({
      discussions: {
        [TASK_A]: sixtyEntries,
        [TASK_B]: [
          {
            id: "comment_0000000000000000000000000000b001",
            task_id: TASK_B,
            kind: "comment",
            author_id: ACTOR_DELEGATE,
            body: "Beta exclusive thread comment",
            generation: 1,
            revision: 1,
            created_at: 1700000500,
            updated_at: 1700000500,
          },
        ],
      },
    });
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);

    render(<App />);
    const ws = MockWebSocket.instances[0];
    act(() => ws.emitOpen());

    // All 50 items of the first page render (not truncated to 30)
    await screen.findByText("Alpha entry #60");
    expect(screen.getAllByTestId("discussion-entry")).toHaveLength(50);
    expect(screen.getByText("Alpha entry #11")).toBeInTheDocument();
    expect(screen.queryByText("Alpha entry #10")).not.toBeInTheDocument();

    // Load more brings remaining 10 items cleanly (60 unique total)
    fireEvent.click(screen.getByRole("button", { name: /Load more/i }));
    await screen.findByText("Alpha entry #1");
    expect(screen.getAllByTestId("discussion-entry")).toHaveLength(60);

    // Switch to List tab and switch to Task Beta
    fireEvent.click(screen.getByRole("button", { name: /^List$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Task Beta/i }));

    await screen.findByText("Beta exclusive thread comment");
    expect(screen.getAllByTestId("discussion-entry")).toHaveLength(1);
    expect(screen.queryByText("Alpha entry #60")).not.toBeInTheDocument();
    expect(screen.queryByText("Alpha entry #1")).not.toBeInTheDocument();

    // Even if a late Task Alpha observer snapshot or cross-task entry arrives while viewing Task Beta, threads never mix
    act(() => {
      ws.emitMessage({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey(taskDiscussionQuery(TASK_A)),
          query: taskDiscussionQuery(TASK_A),
          response: {
            data: {
              items: [
                {
                  id: "comment_0000000000000000000000000000a999",
                  task_id: TASK_A,
                  kind: "comment",
                  author_id: ACTOR_DELEGATE,
                  body: "Late Alpha comment after switch",
                  generation: 1,
                  revision: 1,
                  created_at: 1700099999,
                  updated_at: 1700099999,
                },
              ],
              next_cursor: "",
            },
            operation_id: null,
            warnings: [],
          },
        },
      });
      // Malformed cross-task item injected into Task Beta snapshot is also rejected
      ws.emitMessage({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey(taskDiscussionQuery(TASK_B)),
          query: taskDiscussionQuery(TASK_B),
          response: {
            data: {
              items: [
                ...backend.discussions[TASK_B],
                {
                  id: "comment_0000000000000000000000000000leak",
                  task_id: TASK_A,
                  kind: "comment",
                  author_id: ACTOR_DELEGATE,
                  body: "Cross-task leaked comment",
                  generation: 1,
                  revision: 1,
                  created_at: 1700099998,
                  updated_at: 1700099998,
                },
              ],
              next_cursor: "",
            },
            operation_id: null,
            warnings: [],
          },
        },
      });
    });

    expect(screen.getByText("Beta exclusive thread comment")).toBeInTheDocument();
    expect(screen.queryByText("Late Alpha comment after switch")).not.toBeInTheDocument();
    expect(screen.queryByText("Cross-task leaked comment")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("discussion-entry")).toHaveLength(1);

    // Switching back to Task Alpha displays only Task Alpha's thread
    fireEvent.click(screen.getByRole("button", { name: /Task Alpha/i }));
    await screen.findByText("Alpha entry #60");
    expect(screen.queryByText("Beta exclusive thread comment")).not.toBeInTheDocument();
  });

  it("refreshes active task discussion on WebSocket reconnect, renders replies, and reuses operationId on uncertain retry", async () => {
    const backend = createMockBackend({ failCommentAddOnce: true });
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);

    render(<App />);
    const ws1 = MockWebSocket.instances[0];
    act(() => ws1.emitOpen());
    await screen.findByText("Initial comment on Task Alpha");

    // Reply to initial comment: first attempt fails transiently, second retry reuses exact operationId
    const initialCard = screen.getAllByTestId("discussion-entry")[0];
    fireEvent.click(within(initialCard).getByRole("button", { name: /^Reply$/i }));
    fireEvent.change(await screen.findByPlaceholderText("Write Markdown content..."), {
      target: { value: "Threaded reply check" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await screen.findAllByText("Transient server restart");

    // Retry identical payload -> must send exact same operationId
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await screen.findByText("Threaded reply check");
    const commentAdds = backend.mutationHistory.filter((m) => m.mutation.kind === "commentAdd");
    expect(commentAdds).toHaveLength(2);
    expect(commentAdds[0].operationId).toBeTruthy();
    expect(commentAdds[1].operationId).toBe(commentAdds[0].operationId);
    expect(commentAdds[1].mutation.body?.parent_id).toBe("comment_00000000000000000000000000000001");
    expect(screen.getByText(/In reply to/i)).toBeInTheDocument();

    // Simulate WebSocket drop + reconnect after a remote comment landed during disconnect
    backend.discussions[TASK_A].push({
      id: "comment_00000000000000000000000000000888",
      task_id: TASK_A,
      kind: "comment",
      author_id: ACTOR_DELEGATE,
      body: "Comment added during WS disconnect",
      generation: 1,
      revision: 1,
      created_at: 1700008000,
      updated_at: 1700008000,
    });
    act(() => {
      ws1.emitClose();
    });
    await waitFor(
      () => {
        expect(MockWebSocket.instances.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 4000 },
    );
    act(() => {
      MockWebSocket.instances[MockWebSocket.instances.length - 1].emitOpen();
    });

    await screen.findByText("Comment added during WS disconnect");
    expect(screen.getAllByText("Comment added during WS disconnect")).toHaveLength(1);
  });
});
