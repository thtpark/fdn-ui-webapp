import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, JSONValue, ReadQuery } from "../shared/types";
import { App } from "../src/App";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const DELEGATE_ID = "agent_22222222222222222222222222222222";
const PROJECT_ID = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TASK_ID = "task_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const COMMENT_REV1_ID = "comment_1111aaaa222233334444555566667777";
const COMMENT_REV1_WITH_BOGUS_EDITED_AT_ID = "comment_1111bbbb222233334444555566667777";
const COMMENT_REV2_SAME_SECOND_ID = "comment_2222aaaa222233334444555566667777";
const COMMENT_REV3_ID = "comment_3333aaaa222233334444555566667777";
const WORKLOG_REV1_ID = "worklog_4444aaaa222233334444555566667777";
const WORKLOG_REV2_ID = "worklog_5555aaaa222233334444555566667777";
const UNRELATED_ACTIVITY_ID = "entry_6666aaaa222233334444555566667777";
const RUN_ID = "run_7777aaaa222233334444555566667777";

function makeSnapshot(): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["task", "discussion", "comment", "worklog"],
    unresolvedCount: 0,
    actor: {
      raw: { id: FOUNDER_ID, name: "SimFounder", mode: "manual", founder: true, active: true },
      id: FOUNDER_ID,
      name: "SimFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
  };
}

function makeTask(): JSONObject {
  return {
    id: TASK_ID,
    project_id: PROJECT_ID,
    title: "Edited comment revision label task",
    description: "Verify server revision edited labels on task comments.",
    acceptance_criteria: "Show edited label from server revision.",
    status: "todo",
    priority: 1,
    importance: 1,
    assignee_id: FOUNDER_ID,
    revision: 1,
    spec_generation: 1,
    result_generation: 0,
    created_at: 1797600000,
    updated_at: 1797600000,
  };
}

interface MutatePayload {
  mutation: { kind: string; target?: string; revision?: number; body?: JSONObject };
  draftKey?: string;
}

function setupMockBackend(options: {
  getDiscussionItems: () => JSONObject[];
  runItems?: JSONObject[];
  onMutate?: (
    payload: MutatePayload,
  ) =>
    | { ok: true; data: JSONObject }
    | { ok: false; status?: number; code: string; message: string };
}) {
  const snapshot = makeSnapshot();
  const task = makeTask();
  const mutations: MutatePayload[] = [];
  const drafts = new Map<string, JSONValue>();

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (url === "/api/connection") {
      return { ok: true, status: 200, json: async () => ({ ok: true, snapshot }) };
    }
    if (url === "/api/subscriptions") {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === "/api/proposals" || url === "/api/saved-filters" || url === "/api/chats") {
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
    }
    if (url === "/api/chat/providers") {
      return { ok: true, status: 200, json: async () => ({ ok: true, providers: [] }) };
    }
    if (url.startsWith("/api/drafts")) {
      if (method === "GET") {
        const key = new URL(url, "http://127.0.0.1").searchParams.get("key") ?? "";
        return { ok: true, status: 200, json: async () => ({ ok: true, draft: drafts.get(key) ?? null }) };
      }
      if (method === "PUT") {
        drafts.set(body.key, body.value);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (method === "DELETE") {
        const key = new URL(url, "http://127.0.0.1").searchParams.get("key") ?? "";
        drafts.delete(key);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
    }
    if (url === "/api/query") {
      const q = body as ReadQuery;
      let data: unknown = { items: [] };
      switch (q.kind) {
        case "agents":
          data = {
            items: [
              { id: FOUNDER_ID, name: "SimFounder", mode: "manual", founder: true, active: true },
              { id: DELEGATE_ID, name: "SimDelegate", mode: "ai", founder: false, active: true },
            ],
          };
          break;
        case "projects":
          data = { items: [{ id: PROJECT_ID, name: "Foundation MVP" }] };
          break;
        case "tasks":
          data = { items: [task] };
          break;
        case "task":
          data = task;
          break;
        case "taskSummary":
          data = { todo: 1 };
          break;
        case "discussion":
          data = { items: options.getDiscussionItems() };
          break;
        case "runs":
          data = { items: options.runItems ?? [] };
          break;
        default:
          data = { items: [] };
          break;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, response: { data, warnings: [] } }),
      };
    }
    if (url === "/api/mutate") {
      const payload = body as MutatePayload;
      mutations.push(payload);
      const outcome = options.onMutate
        ? options.onMutate(payload)
        : { ok: true as const, data: {} };
      if (!outcome.ok) {
        return {
          ok: false,
          status: outcome.status ?? 400,
          json: async () => ({
            ok: false,
            error: { code: outcome.code, message: outcome.message, retryable: false },
            snapshot,
          }),
        };
      }
      if (payload.draftKey) {
        drafts.delete(payload.draftKey);
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          snapshot,
          response: { data: outcome.data, warnings: [] },
          proposal: {
            id: `op_test_${mutations.length}`,
            createdAt: Date.now(),
            mutation: payload.mutation,
            state: "accepted",
            result: outcome.data,
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  return { mutations, drafts };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TaskWorkspace edited comment revision label", () => {
  it("shows no edited label on revision 1, shows it on revisions 2 and 3 (including same-second edits) on load and reload, and leaves worklogs and unrelated activity unlabeled", async () => {
    const discussionItems: JSONObject[] = [
      {
        id: COMMENT_REV1_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: FOUNDER_ID,
        body: "Unedited rev 1 comment",
        created_at: 1797600100,
        updated_at: 1797600100,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: COMMENT_REV1_WITH_BOGUS_EDITED_AT_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: DELEGATE_ID,
        body: "Rev 1 comment with unexpected edited_at",
        created_at: 1797600110,
        updated_at: 1797600150,
        edited_at: 1797600150,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: COMMENT_REV2_SAME_SECOND_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: FOUNDER_ID,
        body: "Same-second edited rev 2 comment",
        created_at: 1797600200,
        updated_at: 1797600200,
        revision: 2,
        generation: 2,
        mentions: [],
      },
      {
        id: COMMENT_REV3_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: DELEGATE_ID,
        parent_id: COMMENT_REV1_ID,
        body: "Edited twice rev 3 comment",
        created_at: 1797600300,
        updated_at: 1797600340,
        revision: 3,
        generation: 3,
        mentions: [],
      },
      {
        id: WORKLOG_REV1_ID,
        task_id: TASK_ID,
        kind: "worklog",
        author_id: DELEGATE_ID,
        body: "Worklog at rev 1",
        created_at: 1797600350,
        updated_at: 1797600350,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: WORKLOG_REV2_ID,
        task_id: TASK_ID,
        kind: "worklog",
        author_id: FOUNDER_ID,
        body: "Worklog with revision 2 must stay unlabeled",
        created_at: 1797600360,
        updated_at: 1797600370,
        edited_at: 1797600370,
        revision: 2,
        generation: 2,
        mentions: [],
      },
      {
        id: UNRELATED_ACTIVITY_ID,
        task_id: TASK_ID,
        kind: "system",
        author_id: FOUNDER_ID,
        body: "Unrelated system activity with revision 2",
        created_at: 1797600380,
        updated_at: 1797600390,
        edited_at: 1797600390,
        revision: 2,
        generation: 2,
        mentions: [],
      },
    ];
    const runItems: JSONObject[] = [
      {
        id: RUN_ID,
        state: "completed",
        provider: "antigravity",
        model: "gemini",
        summary: "Run item with revision 2 must stay unlabeled",
        revision: 2,
        edited_at: 1797600400,
        started_at: 1797600395,
        completed_at: 1797600400,
      },
    ];

    setupMockBackend({
      getDiscussionItems: () => discussionItems,
      runItems,
    });

    const verifyRenderedLabels = async (container: HTMLElement) => {
      await waitFor(() => {
        expect(screen.getByText("Unedited rev 1 comment")).toBeInTheDocument();
        expect(screen.getByText("Same-second edited rev 2 comment")).toBeInTheDocument();
        expect(screen.getByText("Edited twice rev 3 comment")).toBeInTheDocument();
        expect(screen.getByText("Worklog with revision 2 must stay unlabeled")).toBeInTheDocument();
        expect(screen.getByText("Unrelated system activity with revision 2")).toBeInTheDocument();
        expect(screen.getByText("Run item with revision 2 must stay unlabeled")).toBeInTheDocument();
      });

      const rev1Card = container.querySelector(`[data-entry-id="${COMMENT_REV1_ID}"]`) as HTMLElement;
      const rev1BogusCard = container.querySelector(
        `[data-entry-id="${COMMENT_REV1_WITH_BOGUS_EDITED_AT_ID}"]`,
      ) as HTMLElement;
      const rev2Card = container.querySelector(
        `[data-entry-id="${COMMENT_REV2_SAME_SECOND_ID}"]`,
      ) as HTMLElement;
      const rev3Card = container.querySelector(`[data-entry-id="${COMMENT_REV3_ID}"]`) as HTMLElement;
      const worklogRev1Card = container.querySelector(
        `[data-entry-id="${WORKLOG_REV1_ID}"]`,
      ) as HTMLElement;
      const worklogRev2Card = container.querySelector(
        `[data-entry-id="${WORKLOG_REV2_ID}"]`,
      ) as HTMLElement;
      const unrelatedCard = container.querySelector(
        `[data-entry-id="${UNRELATED_ACTIVITY_ID}"]`,
      ) as HTMLElement;

      for (const unlabeledCard of [
        rev1Card,
        rev1BogusCard,
        worklogRev1Card,
        worklogRev2Card,
        unrelatedCard,
      ]) {
        expect(unlabeledCard.querySelector("[data-edited-comment]")).toBeNull();
        expect(unlabeledCard.textContent).not.toContain("(edited)");
      }

      // Unrelated activity and worklogs must not expose comment Edit or Reply buttons
      expect(within(worklogRev1Card).queryByRole("button", { name: "Edit" })).toBeNull();
      expect(within(worklogRev1Card).queryByRole("button", { name: "Reply" })).toBeNull();
      expect(within(worklogRev2Card).queryByRole("button", { name: "Edit" })).toBeNull();
      expect(within(worklogRev2Card).queryByRole("button", { name: "Reply" })).toBeNull();
      expect(within(unrelatedCard).queryByRole("button", { name: "Edit" })).toBeNull();
      expect(within(unrelatedCard).queryByRole("button", { name: "Reply" })).toBeNull();
      expect(within(rev1Card).getByRole("button", { name: "Reply" })).toBeInTheDocument();
      expect(within(rev2Card).getByRole("button", { name: "Reply" })).toBeInTheDocument();

      // Run card stays unlabeled and omits Edit/Reply
      const runSummary = screen.getByText("Run item with revision 2 must stay unlabeled");
      expect(runSummary.parentElement?.textContent).not.toContain("(edited)");
      expect(within(runSummary.parentElement as HTMLElement).queryByRole("button", { name: "Edit" })).toBeNull();
      expect(within(runSummary.parentElement as HTMLElement).queryByRole("button", { name: "Reply" })).toBeNull();

      // Revisions 2 (same-second) and 3 show edited labels with exact server revisions
      const rev2Badge = rev2Card.querySelector("[data-edited-comment]") as HTMLElement;
      expect(rev2Badge).not.toBeNull();
      expect(rev2Badge.getAttribute("data-comment-revision")).toBe("2");
      expect(rev2Badge.textContent).toContain("(edited)");
      expect(rev2Badge.textContent).toContain("Rev 2");

      const rev3Badge = rev3Card.querySelector("[data-edited-comment]") as HTMLElement;
      expect(rev3Badge).not.toBeNull();
      expect(rev3Badge.getAttribute("data-comment-revision")).toBe("3");
      expect(rev3Badge.textContent).toContain("(edited)");
      expect(rev3Badge.textContent).toContain("Rev 3");
      expect(rev3Card.querySelector(`[data-parent-id="${COMMENT_REV1_ID}"]`)).not.toBeNull();
    };

    const firstRender = render(<App />);
    await verifyRenderedLabels(firstRender.container);

    // Reload by unmounting and remounting against the same persisted server state
    firstRender.unmount();
    const reloaded = render(<App />);
    await verifyRenderedLabels(reloaded.container);
  });

  it("rejects a stale comment edit without changing the displayed server revision or losing the draft", async () => {
    const serverEntries: JSONObject[] = [
      {
        id: COMMENT_REV2_SAME_SECOND_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: FOUNDER_ID,
        body: "Comment body at server rev 2",
        created_at: 1797600200,
        updated_at: 1797600200,
        revision: 2,
        generation: 2,
        mentions: [],
      },
    ];

    const { mutations } = setupMockBackend({
      getDiscussionItems: () => serverEntries.map((item) => ({ ...item })),
      onMutate: (payload) => {
        if (payload.mutation.kind !== "commentEdit") {
          return { ok: true, data: {} };
        }
        const entry = serverEntries.find((e) => e.id === payload.mutation.target);
        if (!entry) {
          return { ok: false, status: 404, code: "not-found", message: "Comment not found." };
        }
        if (payload.mutation.revision !== entry.revision) {
          return {
            ok: false,
            status: 400,
            code: "conflict",
            message: "revision changed; read current state before deciding again",
          };
        }
        entry.body = String(payload.mutation.body?.body ?? entry.body);
        entry.revision = Number(entry.revision) + 1;
        entry.updated_at = 1797600250;
        return { ok: true, data: { ...entry } };
      },
    });

    const firstRender = render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Comment body at server rev 2")).toBeInTheDocument();
    });

    const rev2Card = firstRender.container.querySelector(
      `[data-entry-id="${COMMENT_REV2_SAME_SECOND_ID}"]`,
    ) as HTMLElement;
    expect(rev2Card.querySelector("[data-edited-comment]")?.getAttribute("data-comment-revision")).toBe("2");

    // Open Edit modal while browser displays rev 2
    fireEvent.click(within(rev2Card).getByRole("button", { name: "Edit" }));
    expect(await screen.findByText("Expected revision: 2")).toBeInTheDocument();

    // Advance server concurrently to rev 3 (simulating a CLI edit)
    serverEntries[0] = {
      ...serverEntries[0],
      body: "Concurrent CLI edit at rev 3",
      revision: 3,
      generation: 3,
      updated_at: 1797600200,
    };

    const staleDraft = "Unsaved browser draft targeting stale rev 2";
    const textarea = screen.getByPlaceholderText("Write Markdown content...") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: staleDraft } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(
        screen.getAllByText("revision changed; read current state before deciding again").length,
      ).toBeGreaterThan(0);
    });

    // Exact expected revision was sent and server stayed at rev 3
    expect(mutations).toHaveLength(1);
    expect(mutations[0].mutation).toEqual({
      kind: "commentEdit",
      target: COMMENT_REV2_SAME_SECOND_ID,
      revision: 2,
      body: { body: staleDraft },
    });
    expect(serverEntries[0].revision).toBe(3);
    expect(serverEntries[0].body).toBe("Concurrent CLI edit at rev 3");

    // Modal stays open with Expected revision: 2 and exact unsaved draft intact
    expect(screen.getByText("Expected revision: 2")).toBeInTheDocument();
    expect(
      (screen.getByPlaceholderText("Write Markdown content...") as HTMLTextAreaElement).value,
    ).toBe(staleDraft);

    // Displayed comment card revision stays at Rev 2 (not optimistically mutated)
    const cardAfterConflict = firstRender.container.querySelector(
      `[data-entry-id="${COMMENT_REV2_SAME_SECOND_ID}"]`,
    ) as HTMLElement;
    const badgeAfterConflict = cardAfterConflict.querySelector("[data-edited-comment]") as HTMLElement;
    expect(badgeAfterConflict.getAttribute("data-comment-revision")).toBe("2");
    expect(badgeAfterConflict.textContent).toContain("Rev 2");

    // Keep draft & close, then reload to confirm server rev 3 label and restored draft
    fireEvent.click(screen.getByRole("button", { name: "Keep draft & close" }));
    await waitFor(() => {
      expect(screen.queryByText("Expected revision: 2")).toBeNull();
    });

    firstRender.unmount();
    const reloaded = render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Concurrent CLI edit at rev 3")).toBeInTheDocument();
    });

    const rev3Card = reloaded.container.querySelector(
      `[data-entry-id="${COMMENT_REV2_SAME_SECOND_ID}"]`,
    ) as HTMLElement;
    const rev3Badge = rev3Card.querySelector("[data-edited-comment]") as HTMLElement;
    expect(rev3Badge).not.toBeNull();
    expect(rev3Badge.getAttribute("data-comment-revision")).toBe("3");
    expect(rev3Badge.textContent).toContain("(edited)");
    expect(rev3Badge.textContent).toContain("Rev 3");

    // Reopening Edit shows Expected revision: 3 and restores the saved private draft
    fireEvent.click(within(rev3Card).getByRole("button", { name: "Edit" }));
    expect(await screen.findByText("Expected revision: 3")).toBeInTheDocument();
    await waitFor(() => {
      expect(
        (screen.getByPlaceholderText("Write Markdown content...") as HTMLTextAreaElement).value,
      ).toBe(staleDraft);
    });
  });

  it("keeps a revision 1 comment unlabeled when a stale edit is rejected", async () => {
    const serverEntries: JSONObject[] = [
      {
        id: COMMENT_REV1_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: FOUNDER_ID,
        body: "Initial rev 1 comment",
        created_at: 1797600100,
        updated_at: 1797600100,
        revision: 1,
        generation: 1,
        mentions: [],
      },
    ];

    setupMockBackend({
      getDiscussionItems: () => serverEntries.map((item) => ({ ...item })),
      onMutate: () => ({
        ok: false,
        status: 400,
        code: "conflict",
        message: "revision changed; read current state before deciding again",
      }),
    });

    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Initial rev 1 comment")).toBeInTheDocument();
    });

    const rev1Card = container.querySelector(`[data-entry-id="${COMMENT_REV1_ID}"]`) as HTMLElement;
    expect(rev1Card.querySelector("[data-edited-comment]")).toBeNull();

    fireEvent.click(within(rev1Card).getByRole("button", { name: "Edit" }));
    expect(await screen.findByText("Expected revision: 1")).toBeInTheDocument();

    const staleDraft = "Draft edited against stale rev 1";
    fireEvent.change(screen.getByPlaceholderText("Write Markdown content..."), {
      target: { value: staleDraft },
    });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(
        screen.getAllByText("revision changed; read current state before deciding again").length,
      ).toBeGreaterThan(0);
    });

    expect(
      (screen.getByPlaceholderText("Write Markdown content...") as HTMLTextAreaElement).value,
    ).toBe(staleDraft);
    expect(screen.getByText("Expected revision: 1")).toBeInTheDocument();
    expect(rev1Card.querySelector("[data-edited-comment]")).toBeNull();
    expect(rev1Card.textContent).not.toContain("(edited)");
  });
});
