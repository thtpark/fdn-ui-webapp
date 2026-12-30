import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, EditorRequest, JSONObject, ReadQuery } from "../shared/types";
import { App } from "../src/App";
import { EditorModal } from "../src/components/EditorModal";
import { AppProvider } from "../src/state/AppContext";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const DELEGATE_ID = "agent_22222222222222222222222222222222";
const PROJECT_ID = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TASK_ID = "task_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const PARENT_A_ID = "comment_aaaa1111222233334444555566667777";
const PARENT_B_ID = "comment_bbbb9999888877776666555544443333";
const TOP_LEVEL_ID = "comment_cccc1111222233334444555566667777";
const WORKLOG_ID = "worklog_dddd1111222233334444555566667777";
const CLI_REPLY_A_ID = "comment_1111aaaa222233334444555566667777";
const BROWSER_REPLY_B_ID = "comment_2222bbbb888877776666555544443333";
const OUTSIDE_PARENT_ID = "comment_ffff0000111122223333444455556666";
const OUTSIDE_REPLY_ID = "comment_3333ffff111122223333444455556666";
const WORKLOG_MINE_ID = "worklog_eeee1111222233334444555566667777";
const RUN_ID = "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ORDINARY_COMMENT_ID = "comment_4444cccc111122223333444455556666";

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
    title: "Threaded reply parent links task",
    description: "Verify parent links for reloaded threaded replies.",
    acceptance_criteria: "Show accurate parent references.",
    status: "todo",
    priority: 2,
    importance: 2,
    assignee_id: FOUNDER_ID,
    revision: 1,
    spec_generation: 1,
    result_generation: 0,
    created_at: 1797600000,
    updated_at: 1797600000,
  };
}

function setupMockBackend(options: {
  discussionItems: JSONObject[];
  runItems?: JSONObject[];
  entryById?: Record<string, JSONObject>;
  onMutate?: (payload: { mutation: { kind: string; target?: string; body?: JSONObject } }) => JSONObject;
}) {
  const snapshot = makeSnapshot();
  const task = makeTask();
  const queries: ReadQuery[] = [];
  const mutations: Array<{ mutation: { kind: string; target?: string; body?: JSONObject } }> = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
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
      return { ok: true, status: 200, json: async () => ({ ok: true, draft: null }) };
    }
    if (url === "/api/query") {
      const q = body as ReadQuery;
      queries.push(q);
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
          data = { items: options.discussionItems };
          break;
        case "runs":
          data = { items: options.runItems ?? [] };
          break;
        case "entry": {
          const found = q.id ? options.entryById?.[q.id] : undefined;
          if (!found) {
            return {
              ok: false,
              status: 404,
              json: async () => ({
                ok: false,
                error: { code: "not-found", message: `Entry ${q.id} not found.` },
              }),
            };
          }
          data = found;
          break;
        }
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
      mutations.push(body);
      const created = options.onMutate ? options.onMutate(body) : { id: BROWSER_REPLY_B_ID };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          snapshot,
          response: { data: created, warnings: [] },
          proposal: {
            id: "op_test_reply_1",
            createdAt: Date.now(),
            mutation: body.mutation,
            state: "accepted",
            result: created,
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
  return { queries, mutations, fetchMock };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TaskWorkspace threaded reply parent links", () => {
  it("renders distinct parent_id references for CLI and browser replies, leaves top-level comments and worklogs unlinked, and handles parents outside the loaded page", async () => {
    const discussionItems: JSONObject[] = [
      {
        id: PARENT_A_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: FOUNDER_ID,
        body: "First parent comment about API contract",
        created_at: 1797600100,
        updated_at: 1797600100,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: PARENT_B_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: DELEGATE_ID,
        body: "Second parent comment about UI regression",
        created_at: 1797600200,
        updated_at: 1797600200,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: TOP_LEVEL_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: FOUNDER_ID,
        body: "Standalone top-level comment without parent",
        created_at: 1797600250,
        updated_at: 1797600250,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: WORKLOG_ID,
        task_id: TASK_ID,
        kind: "worklog",
        author_id: DELEGATE_ID,
        body: "Routine worklog update",
        created_at: 1797600260,
        updated_at: 1797600260,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: CLI_REPLY_A_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: DELEGATE_ID,
        parent_id: PARENT_A_ID,
        body: "CLI reply targeting Parent A",
        created_at: 1797600300,
        updated_at: 1797600300,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: BROWSER_REPLY_B_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: FOUNDER_ID,
        parent_id: PARENT_B_ID,
        body: "Browser reply targeting Parent B",
        created_at: 1797600400,
        updated_at: 1797600400,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: OUTSIDE_REPLY_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: DELEGATE_ID,
        parent_id: OUTSIDE_PARENT_ID,
        body: "Reply targeting an unloaded parent comment",
        created_at: 1797600500,
        updated_at: 1797600500,
        revision: 1,
        generation: 1,
        mentions: [],
      },
    ];

    const unloadedParent: JSONObject = {
      id: OUTSIDE_PARENT_ID,
      task_id: TASK_ID,
      kind: "comment",
      author_id: FOUNDER_ID,
      body: "Original parent comment on page two",
      created_at: 1797600010,
      updated_at: 1797600010,
      revision: 1,
      generation: 1,
      mentions: [],
    };

    const { queries } = setupMockBackend({
      discussionItems,
      entryById: { [OUTSIDE_PARENT_ID]: unloadedParent },
    });

    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByText("CLI reply targeting Parent A")).toBeInTheDocument();
      expect(screen.getByText("Browser reply targeting Parent B")).toBeInTheDocument();
      expect(screen.getByText("Reply targeting an unloaded parent comment")).toBeInTheDocument();
    });

    // No duplicate entries rendered
    expect(container.querySelectorAll("[data-entry-id]").length).toBe(discussionItems.length);

    // Top-level comments and worklogs must stay unlinked
    const parentACard = container.querySelector(`[data-entry-id="${PARENT_A_ID}"]`) as HTMLElement;
    const parentBCard = container.querySelector(`[data-entry-id="${PARENT_B_ID}"]`) as HTMLElement;
    const topLevelCard = container.querySelector(`[data-entry-id="${TOP_LEVEL_ID}"]`) as HTMLElement;
    const worklogCard = container.querySelector(`[data-entry-id="${WORKLOG_ID}"]`) as HTMLElement;
    for (const card of [parentACard, parentBCard, topLevelCard, worklogCard]) {
      expect(card.querySelector("[data-parent-id]")).toBeNull();
      expect(card.textContent).not.toContain("In reply to");
    }

    // CLI reply shows Parent A reference, author, and excerpt (and never Parent B)
    const cliReplyCard = container.querySelector(`[data-entry-id="${CLI_REPLY_A_ID}"]`) as HTMLElement;
    const cliParentLinkRow = cliReplyCard.querySelector(
      `[data-parent-id="${PARENT_A_ID}"]`,
    ) as HTMLElement;
    expect(cliParentLinkRow).not.toBeNull();
    expect(cliParentLinkRow.textContent).toContain("In reply to");
    expect(cliParentLinkRow.textContent).toContain("comment_aaaa1111…7777");
    expect(cliParentLinkRow.textContent).toContain("SimFounder");
    expect(cliParentLinkRow.textContent).toContain("First parent comment about API contract");
    expect(cliParentLinkRow.textContent).not.toContain("Second parent comment");

    // Browser reply shows Parent B reference, author, and excerpt (distinct from Parent A)
    const browserReplyCard = container.querySelector(
      `[data-entry-id="${BROWSER_REPLY_B_ID}"]`,
    ) as HTMLElement;
    const browserParentLinkRow = browserReplyCard.querySelector(
      `[data-parent-id="${PARENT_B_ID}"]`,
    ) as HTMLElement;
    expect(browserParentLinkRow).not.toBeNull();
    expect(browserParentLinkRow.textContent).toContain("In reply to");
    expect(browserParentLinkRow.textContent).toContain("comment_bbbb9999…3333");
    expect(browserParentLinkRow.textContent).toContain("SimDelegate");
    expect(browserParentLinkRow.textContent).toContain("Second parent comment about UI regression");
    expect(browserParentLinkRow.textContent).not.toContain("First parent comment");

    // Clicking an in-timeline parent link scrolls to and highlights the exact parent without fetching
    const scrollIntoViewMock = vi.fn();
    parentACard.scrollIntoView = scrollIntoViewMock;
    const entryQueriesBeforeClick = queries.filter((q) => q.kind === "entry").length;
    fireEvent.click(within(cliParentLinkRow).getByRole("button"));
    expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    expect(parentACard.getAttribute("data-highlighted")).toBe("true");
    expect(parentBCard.getAttribute("data-highlighted")).toBeNull();
    expect(queries.filter((q) => q.kind === "entry").length).toBe(entryQueriesBeforeClick);

    // Reply whose parent is outside the loaded page renders safely without misattribution
    const outsideReplyCard = container.querySelector(
      `[data-entry-id="${OUTSIDE_REPLY_ID}"]`,
    ) as HTMLElement;
    const outsideParentRow = outsideReplyCard.querySelector(
      `[data-parent-id="${OUTSIDE_PARENT_ID}"]`,
    ) as HTMLElement;
    expect(outsideParentRow).not.toBeNull();
    expect(outsideParentRow.textContent).toContain("In reply to");
    expect(outsideParentRow.textContent).toContain("comment_ffff0000…6666");
    expect(outsideParentRow.textContent).toContain("(outside loaded page)");
    expect(outsideParentRow.textContent).not.toContain("First parent comment");
    expect(outsideParentRow.textContent).not.toContain("Second parent comment");

    // Clicking an outside-page parent link opens the exact parent entry via discussion show
    fireEvent.click(within(outsideParentRow).getByRole("button"));
    await waitFor(() => {
      expect(
        screen.getByText("Original parent comment on page two", { selector: "p" }),
      ).toBeInTheDocument();
    });
    expect(queries.some((q) => q.kind === "entry" && q.id === OUTSIDE_PARENT_ID)).toBe(true);
  });

  it("keeps loaded-but-off-slice parent context visible and opens the parent record on click", async () => {
    const olderParentId = "comment_00000000000000000000000000000001";
    const newestReplyId = "comment_99999999999999999999999999999999";
    const discussionItems: JSONObject[] = [
      {
        id: olderParentId,
        task_id: TASK_ID,
        kind: "comment",
        author_id: FOUNDER_ID,
        body: "Loaded parent beyond the 30-item slice",
        created_at: 1797600001,
        updated_at: 1797600001,
        revision: 1,
        generation: 1,
        mentions: [],
      },
    ];
    for (let i = 1; i <= 32; i++) {
      discussionItems.push({
        id: `comment_${i.toString(16).padStart(32, "0")}`,
        task_id: TASK_ID,
        kind: "comment",
        author_id: DELEGATE_ID,
        body: `Filler comment #${i}`,
        created_at: 1797600010 + i,
        updated_at: 1797600010 + i,
        revision: 1,
        generation: 1,
        mentions: [],
      });
    }
    discussionItems.push({
      id: newestReplyId,
      task_id: TASK_ID,
      kind: "comment",
      author_id: DELEGATE_ID,
      parent_id: olderParentId,
      body: "Newest reply to loaded older parent",
      created_at: 1797600999,
      updated_at: 1797600999,
      revision: 1,
      generation: 1,
      mentions: [],
    });

    const { queries } = setupMockBackend({
      discussionItems,
      entryById: { [olderParentId]: discussionItems[0] },
    });

    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Newest reply to loaded older parent")).toBeInTheDocument();
    });

    // Older parent is outside the 30-item visible slice, but still in the 50-item loaded page
    expect(container.querySelector(`[data-entry-id="${olderParentId}"]`)).toBeNull();

    const replyCard = container.querySelector(`[data-entry-id="${newestReplyId}"]`) as HTMLElement;
    const parentRow = replyCard.querySelector(`[data-parent-id="${olderParentId}"]`) as HTMLElement;
    expect(parentRow).not.toBeNull();
    expect(parentRow.textContent).toContain("comment_00000000…0001");
    expect(parentRow.textContent).toContain("SimFounder");
    expect(parentRow.textContent).toContain("Loaded parent beyond the 30-item slice");
    expect(parentRow.textContent).not.toContain("(outside loaded page)");

    // Clicking opens the exact entry record since it is not mounted in the 30-item DOM slice
    fireEvent.click(within(parentRow).getByRole("button"));
    await waitFor(() => {
      expect(queries.some((q) => q.kind === "entry" && q.id === olderParentId)).toBe(true);
    });
  });

  it("preserves unchanged browser reply submission payload and does not duplicate replies after reload", async () => {
    const serverEntries: JSONObject[] = [
      {
        id: PARENT_A_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: FOUNDER_ID,
        body: "Parent comment for browser reply test",
        created_at: 1797600100,
        updated_at: 1797600100,
        revision: 1,
        generation: 1,
        mentions: [],
      },
    ];

    const { mutations } = setupMockBackend({
      discussionItems: serverEntries,
      onMutate: (payload) => {
        const created: JSONObject = {
          id: BROWSER_REPLY_B_ID,
          task_id: TASK_ID,
          kind: "comment",
          author_id: FOUNDER_ID,
          parent_id: payload.mutation.body?.parent_id ?? null,
          body: payload.mutation.body?.body ?? "",
          created_at: 1797600500,
          updated_at: 1797600500,
          revision: 1,
          generation: 1,
          mentions: [],
        };
        serverEntries.push(created);
        return created;
      },
    });

    const firstRender = render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Parent comment for browser reply test")).toBeInTheDocument();
    });

    const parentCard = firstRender.container.querySelector(
      `[data-entry-id="${PARENT_A_ID}"]`,
    ) as HTMLElement;
    fireEvent.click(within(parentCard).getByRole("button", { name: "Reply" }));

    const textarea = await screen.findByPlaceholderText("Write Markdown content...");
    fireEvent.change(textarea, { target: { value: "Submitted browser reply" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(mutations.length).toBe(1);
    });

    expect(mutations[0].mutation).toEqual({
      kind: "commentAdd",
      target: TASK_ID,
      body: {
        body: "Submitted browser reply",
        attachment_ids: [],
        parent_id: PARENT_A_ID,
      },
    });

    // Simulate reload by unmounting and remounting App against the same persisted entries
    firstRender.unmount();
    const reloaded = render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Submitted browser reply")).toBeInTheDocument();
    });

    expect(screen.getAllByText("Submitted browser reply")).toHaveLength(1);
    expect(reloaded.container.querySelectorAll("[data-entry-id]")).toHaveLength(2);

    const replyCard = reloaded.container.querySelector(
      `[data-entry-id="${BROWSER_REPLY_B_ID}"]`,
    ) as HTMLElement;
    const parentRow = replyCard.querySelector(`[data-parent-id="${PARENT_A_ID}"]`) as HTMLElement;
    expect(parentRow).not.toBeNull();
    expect(parentRow.textContent).toContain("In reply to");
    expect(parentRow.textContent).toContain("comment_aaaa1111…7777");
    expect(parentRow.textContent).toContain("SimFounder");
  });

  it("limits replies strictly to comments on a mixed timeline (comments, worklogs, runs) while preserving readable worklogs, single-submit replies, and parentless top-level comments", async () => {
    const serverEntries: JSONObject[] = [
      {
        id: PARENT_A_ID,
        task_id: TASK_ID,
        kind: "comment",
        author_id: DELEGATE_ID,
        body: "Delegate question comment eligible for Reply",
        created_at: 1797600100,
        updated_at: 1797600100,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: WORKLOG_ID,
        task_id: TASK_ID,
        kind: "worklog",
        author_id: DELEGATE_ID,
        body: "Delegate milestone worklog must stay readable without Reply",
        created_at: 1797600150,
        updated_at: 1797600150,
        revision: 1,
        generation: 1,
        mentions: [],
      },
      {
        id: WORKLOG_MINE_ID,
        task_id: TASK_ID,
        kind: "worklog",
        author_id: FOUNDER_ID,
        body: "Founder milestone worklog must also omit Reply and Edit",
        created_at: 1797600175,
        updated_at: 1797600175,
        revision: 1,
        generation: 1,
        mentions: [],
      },
    ];
    const runItems: JSONObject[] = [
      {
        id: RUN_ID,
        task_id: TASK_ID,
        state: "completed",
        provider: "antigravity",
        model: "gemini-4-neon-xhigh",
        summary: "Executed mixed timeline run check",
        started_at: 1797600180,
        completed_at: 1797600190,
      },
    ];

    const { mutations } = setupMockBackend({
      discussionItems: serverEntries,
      runItems,
      onMutate: (payload) => {
        if (payload.mutation.kind === "worklog") {
          const createdWorklog: JSONObject = {
            id: "worklog_99991111222233334444555566667777",
            task_id: TASK_ID,
            kind: "worklog",
            author_id: FOUNDER_ID,
            body: payload.mutation.body?.body ?? "",
            created_at: 1797600550,
            updated_at: 1797600550,
            revision: 1,
            generation: 1,
            mentions: [],
          };
          serverEntries.push(createdWorklog);
          return createdWorklog;
        }
        const hasParent = Boolean(payload.mutation.body?.parent_id);
        const created: JSONObject = {
          id: hasParent ? BROWSER_REPLY_B_ID : ORDINARY_COMMENT_ID,
          task_id: TASK_ID,
          kind: "comment",
          author_id: FOUNDER_ID,
          parent_id: payload.mutation.body?.parent_id ?? null,
          body: payload.mutation.body?.body ?? "",
          created_at: hasParent ? 1797600500 : 1797600520,
          updated_at: hasParent ? 1797600500 : 1797600520,
          revision: 1,
          generation: 1,
          mentions: [],
        };
        serverEntries.push(created);
        return created;
      },
    });

    const firstRender = render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Delegate question comment eligible for Reply")).toBeInTheDocument();
      expect(screen.getByText("Delegate milestone worklog must stay readable without Reply")).toBeInTheDocument();
      expect(screen.getByText("Founder milestone worklog must also omit Reply and Edit")).toBeInTheDocument();
      expect(screen.getByText("Executed mixed timeline run check")).toBeInTheDocument();
    });

    // Worklogs are readable and cannot initiate Reply (or Edit)
    const delegateWorklogCard = firstRender.container.querySelector(
      `[data-entry-id="${WORKLOG_ID}"]`,
    ) as HTMLElement;
    const mineWorklogCard = firstRender.container.querySelector(
      `[data-entry-id="${WORKLOG_MINE_ID}"]`,
    ) as HTMLElement;
    expect(delegateWorklogCard.getAttribute("data-entry-kind")).toBe("worklog");
    expect(within(delegateWorklogCard).queryByRole("button", { name: "Reply" })).toBeNull();
    expect(within(delegateWorklogCard).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(mineWorklogCard).queryByRole("button", { name: "Reply" })).toBeNull();
    expect(within(mineWorklogCard).queryByRole("button", { name: "Edit" })).toBeNull();

    // Runs are readable and cannot initiate Reply
    const runCard = firstRender.container.querySelector(`[data-run-id="${RUN_ID}"]`) as HTMLElement;
    expect(runCard).not.toBeNull();
    expect(within(runCard).queryByRole("button", { name: "Reply" })).toBeNull();

    // Check Worklogs and Runs filters also expose zero Reply buttons
    const timelineCard = screen.getByText("Activity timeline").closest(".card") as HTMLElement;
    expect(timelineCard).not.toBeNull();
    const timeline = within(timelineCard);

    fireEvent.click(timeline.getByRole("button", { name: "Worklogs" }));
    expect(timeline.getByText("Delegate milestone worklog must stay readable without Reply")).toBeInTheDocument();
    expect(timeline.queryByRole("button", { name: "Reply" })).toBeNull();

    fireEvent.click(timeline.getByRole("button", { name: "Runs" }));
    expect(timeline.getByText("Executed mixed timeline run check")).toBeInTheDocument();
    expect(timeline.queryByRole("button", { name: "Reply" })).toBeNull();

    fireEvent.click(timeline.getByRole("button", { name: "All" }));

    // Comment offers Reply in connected Manual mode and rapid double-click submits once with exact comment ID
    const commentCard = firstRender.container.querySelector(
      `[data-entry-id="${PARENT_A_ID}"]`,
    ) as HTMLElement;
    const replyBtn = within(commentCard).getByRole("button", { name: "Reply" });
    expect(replyBtn).not.toBeDisabled();
    fireEvent.click(replyBtn);

    const replyModal = within(firstRender.container.querySelector(".modal-panel") as HTMLElement);
    const replyTextarea = await replyModal.findByPlaceholderText("Write Markdown content...");
    expect(firstRender.container.querySelector(`[data-reply-parent-id="${PARENT_A_ID}"]`)).not.toBeNull();
    fireEvent.change(replyTextarea, { target: { value: "Single-submit reply to delegate comment" } });
    const publishReplyBtn = replyModal.getByRole("button", { name: "Publish" });
    fireEvent.click(publishReplyBtn);
    fireEvent.click(publishReplyBtn);

    await waitFor(() => {
      expect(mutations.length).toBe(1);
    });
    expect(mutations[0].mutation).toEqual({
      kind: "commentAdd",
      target: TASK_ID,
      body: {
        body: "Single-submit reply to delegate comment",
        attachment_ids: [],
        parent_id: PARENT_A_ID,
      },
    });
    expect(mutations[0].mutation.body).not.toHaveProperty("reply_to_id");

    // Ordinary top-level comment after replying must remain strictly parentless
    fireEvent.click(timeline.getByRole("button", { name: /Add comment/i }));
    const topModal = within(firstRender.container.querySelector(".modal-panel") as HTMLElement);
    const topTextarea = await topModal.findByPlaceholderText("Write Markdown content...");
    expect(firstRender.container.querySelector("[data-reply-parent-id]")).toBeNull();
    fireEvent.change(topTextarea, { target: { value: "Ordinary top-level comment" } });
    fireEvent.click(topModal.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(mutations.length).toBe(2);
    });
    expect(mutations[1].mutation).toEqual({
      kind: "commentAdd",
      target: TASK_ID,
      body: {
        body: "Ordinary top-level comment",
        attachment_ids: [],
      },
    });
    expect(mutations[1].mutation.body).not.toHaveProperty("parent_id");

    // Adding a worklog also submits without parent_id
    fireEvent.click(timeline.getByRole("button", { name: /Add worklog/i }));
    const worklogModal = within(firstRender.container.querySelector(".modal-panel") as HTMLElement);
    const worklogTextarea = await worklogModal.findByPlaceholderText("Write Markdown content...");
    fireEvent.change(worklogTextarea, { target: { value: "New worklog entry" } });
    fireEvent.click(worklogModal.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(mutations.length).toBe(3);
    });
    expect(mutations[2].mutation).toEqual({
      kind: "worklog",
      target: TASK_ID,
      body: { body: "New worklog entry" },
    });
    expect(mutations[2].mutation.body).not.toHaveProperty("parent_id");

    // Reload and confirm parent link persists on reply, ordinary comment stays parentless, and worklogs/runs still omit Reply
    firstRender.unmount();
    const reloaded = render(<App />);

    await waitFor(() => {
      expect(screen.getByText("Single-submit reply to delegate comment")).toBeInTheDocument();
      expect(screen.getByText("Ordinary top-level comment")).toBeInTheDocument();
      expect(screen.getByText("New worklog entry")).toBeInTheDocument();
      expect(screen.getByText("Executed mixed timeline run check")).toBeInTheDocument();
    });

    const reloadedReplyCard = reloaded.container.querySelector(
      `[data-entry-id="${BROWSER_REPLY_B_ID}"]`,
    ) as HTMLElement;
    const reloadedParentRow = reloadedReplyCard.querySelector(
      `[data-parent-id="${PARENT_A_ID}"]`,
    ) as HTMLElement;
    expect(reloadedParentRow).not.toBeNull();
    expect(reloadedParentRow.textContent).toContain("In reply to");
    expect(reloadedParentRow.textContent).toContain("comment_aaaa1111…7777");
    expect(reloadedParentRow.textContent).toContain("SimDelegate");

    const ordinaryCard = reloaded.container.querySelector(
      `[data-entry-id="${ORDINARY_COMMENT_ID}"]`,
    ) as HTMLElement;
    expect(ordinaryCard.querySelector("[data-parent-id]")).toBeNull();
    expect(ordinaryCard.textContent).not.toContain("In reply to");
    expect(within(ordinaryCard).getByRole("button", { name: "Reply" })).toBeInTheDocument();

    const newWorklogCard = reloaded.container.querySelector(
      '[data-entry-id="worklog_99991111222233334444555566667777"]',
    ) as HTMLElement;
    expect(newWorklogCard.querySelector("[data-parent-id]")).toBeNull();
    expect(within(newWorklogCard).queryByRole("button", { name: "Reply" })).toBeNull();
    expect(
      within(reloaded.container.querySelector(`[data-run-id="${RUN_ID}"]`) as HTMLElement).queryByRole(
        "button",
        { name: "Reply" },
      ),
    ).toBeNull();
  });

  it("blocks commentAdd EditorModal from submitting a worklog or run parent ID", async () => {
    const invalidRequests: EditorRequest[] = [
      {
        id: "ed_invalid_worklog",
        kind: "commentAdd",
        target: TASK_ID,
        initial: { parent_id: WORKLOG_ID },
        contextTitle: "Reply",
      },
      {
        id: "ed_invalid_run",
        kind: "commentAdd",
        target: TASK_ID,
        initial: { reply_to_id: RUN_ID },
        contextTitle: "Reply",
      },
      {
        id: "ed_invalid_preview_worklog",
        kind: "commentAdd",
        target: TASK_ID,
        initial: { parent_id: "entry_000000000000000000000000000003e9", parent_kind: "worklog" },
        contextTitle: "Reply",
      },
    ];

    for (const req of invalidRequests) {
      const { mutations } = setupMockBackend({ discussionItems: [] });
      const rendered = render(
        <AppProvider>
          <EditorModal request={req} />
        </AppProvider>,
      );

      await waitFor(() => {
        expect(
          screen.getByText("Threaded replies can only target a comment in this task."),
        ).toBeInTheDocument();
      });

      const publishBtn = screen.getByRole("button", { name: "Publish" });
      expect(publishBtn).toBeDisabled();
      fireEvent.click(publishBtn);
      expect(mutations).toHaveLength(0);

      rendered.unmount();
    }
  });
});
