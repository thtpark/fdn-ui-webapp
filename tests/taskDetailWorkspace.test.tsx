import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JSONObject, ReadQuery } from "@shared/types";
import { AppProvider } from "../src/state/AppContext";
import { TaskWorkspace } from "../src/workspaces/TaskWorkspace";

const PROJECT_ID = "project_11111111111111111111111111111111";
const FOUNDER_ID = "agent_11111111111111111111111111111111";
const WORKER_ID = "agent_22222222222222222222222222222222";
const WORKSPACE_REF_A = "workspace_a1ed831cf6d29e7e8c347adbec58ede3";
const WORKSPACE_REF_C = "workspace_c9f0123456789abcdef0123456789abc";

const COMPLETED_CHILD_TASK: JSONObject = {
  id: "task_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  parent_id: "task_00000000000000000000000000000000",
  occurrence_id: "occurrence_11111111111111111111111111111111",
  occurrence_period_key: "hourly:2026-12-19T09:00Z",
  project_id: PROJECT_ID,
  title: "Completed child occurrence (2026-12-19 09:00 UTC)",
  description: "Verify ordered evidence, numeric importance, and workspace binding.",
  acceptance_criteria: "Render both evidence strings, importance 3, and opaque workspace_ref.",
  status: "completed",
  priority: 2,
  importance: 3,
  assignee_id: WORKER_ID,
  workspace_ref: WORKSPACE_REF_A,
  workspace: "/home/private/should-never-appear",
  repetitive: false,
  revision: 5,
  spec_generation: 2,
  discussion_generation: 1,
  result_generation: 1,
  created_at: 1797600000,
  updated_at: 1797600500,
  result: {
    run_id: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    spec_generation: 2,
    summary: "Child occurrence finished with two verified checks.",
    evidence: [
      "Evidence #1: unit regression suite passed (24/24).",
      "Evidence #2: disposable local fdn server check passed.",
    ],
  },
};

const EMPTY_OPEN_TASK: JSONObject = {
  id: "task_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  project_id: PROJECT_ID,
  title: "Open task with empty metadata",
  description: "No result, no importance, no workspace.",
  acceptance_criteria: "Empty values display explicit placeholders.",
  status: "todo",
  revision: 1,
  spec_generation: 1,
  discussion_generation: 0,
  result_generation: 0,
  created_at: 1797600100,
  updated_at: 1797600100,
};

const EMPTY_EVIDENCE_TASK: JSONObject = {
  id: "task_cccccccccccccccccccccccccccccccc",
  project_id: PROJECT_ID,
  title: "Done task with empty evidence list",
  description: "Submitted result has empty evidence array.",
  acceptance_criteria: "Empty evidence list shows explicit empty message.",
  status: "done",
  priority: 4,
  importance: 1,
  assignee_id: WORKER_ID,
  workspace_ref: WORKSPACE_REF_C,
  revision: 3,
  spec_generation: 1,
  discussion_generation: 0,
  result_generation: 1,
  created_at: 1797600200,
  updated_at: 1797600300,
  result: {
    run_id: "run_cccccccccccccccccccccccccccccccc",
    spec_generation: 1,
    summary: "Finished without extra evidence items.",
    evidence: [],
  },
};

const PATH_LIKE_WORKSPACE_TASK: JSONObject = {
  id: "task_dddddddddddddddddddddddddddddddd",
  project_id: PROJECT_ID,
  title: "Task with malformed path workspace",
  description: "Defensive check against local path disclosure.",
  acceptance_criteria: "Reject path-like workspace_ref and never display local paths.",
  status: "done",
  priority: 1,
  importance: 2,
  assignee_id: WORKER_ID,
  workspace_ref: "/home/secret/local/repo",
  workspace: "/var/private/other/repo",
  revision: 2,
  spec_generation: 1,
  discussion_generation: 0,
  result_generation: 1,
  created_at: 1797600250,
  updated_at: 1797600250,
  result: {
    run_id: "run_dddddddddddddddddddddddddddddddd",
    spec_generation: 1,
    summary: "   ",
    evidence: ["   ", ""],
  },
};

function installMockApi(
  tasks: JSONObject[],
  opts?: {
    detailOverrides?: Record<string, () => Promise<JSONObject>>;
  },
) {
  const byId = new Map<string, JSONObject>();
  for (const t of tasks) {
    if (typeof t.id === "string") byId.set(t.id, t);
  }

  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );

  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/connection") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            snapshot: {
              connected: true,
              preview: false,
              settings: { executable: "/usr/bin/agent-cli", configuration: "" },
              actor: {
                id: FOUNDER_ID,
                name: "SimFounder",
                mode: "manual",
                revision: 1,
                founder: true,
                active: true,
                raw: {},
              },
              availableCommands: [],
              unresolvedCount: 0,
            },
          }),
        };
      }

      if (url === "/api/query") {
        const query = JSON.parse(String(init?.body ?? "{}")) as ReadQuery;
        let data: unknown = { items: [] };
        switch (query.kind) {
          case "agents":
            data = {
              items: [
                { id: FOUNDER_ID, name: "SimFounder", founder: true, active: true },
                { id: WORKER_ID, name: "SimWorker", founder: false, active: true },
              ],
            };
            break;
          case "projects":
            data = {
              items: [{ id: PROJECT_ID, name: "Foundation MVP", archived: false }],
            };
            break;
          case "tasks":
            data = { items: tasks };
            break;
          case "taskSummary":
            data = {
              total: tasks.length,
              backlog: 0,
              todo: tasks.filter((t) => t.status === "todo").length,
              in_progress: 0,
              awaiting_verification: tasks.filter((t) => t.status === "completed").length,
              done: tasks.filter((t) => t.status === "done").length,
            };
            break;
          case "task": {
            const id = query.id ?? "";
            if (opts?.detailOverrides?.[id]) {
              data = await opts.detailOverrides[id]();
            } else {
              data = byId.get(id) ?? null;
            }
            break;
          }
          case "taskRecurrence":
            data = { configured: false };
            break;
          case "taskHistory": {
            const id = query.id ?? "";
            const target = byId.get(id);
            data = target
              ? {
                  items: [
                    {
                      sequence: 1,
                      source_id: id,
                      action: "workspace",
                      snapshot: target,
                    },
                  ],
                }
              : { items: [] };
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

      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, items: [], providers: [] }),
      };
    }),
  );
}

describe("TaskWorkspace submitted result evidence and task metadata", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shows ordered result evidence, numeric importance 3, and opaque workspace_ref without local paths", async () => {
    installMockApi([COMPLETED_CHILD_TASK, EMPTY_OPEN_TASK]);

    const { container } = render(
      <AppProvider>
        <TaskWorkspace />
      </AppProvider>,
    );

    const submittedCard = await screen.findByTestId("task-submitted-result");
    expect(within(submittedCard).getByTestId("task-result-summary")).toHaveTextContent(
      "Child occurrence finished with two verified checks.",
    );

    const evidenceList = within(submittedCard).getByTestId("task-result-evidence");
    const items = within(evidenceList).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("Evidence #1: unit regression suite passed (24/24).");
    expect(items[1]).toHaveTextContent("Evidence #2: disposable local fdn server check passed.");

    const detailPane = container.querySelector(".split-detail") as HTMLElement;
    expect(detailPane).not.toBeNull();
    const detail = within(detailPane);

    expect(detail.getByTestId("task-detail-priority")).toHaveTextContent("P3");
    expect(detail.getByTestId("task-detail-importance")).toHaveTextContent("3 (High)");
    expect(detail.getByTestId("task-detail-importance")).not.toHaveTextContent(/normal/i);
    expect(detail.getByTestId("task-detail-workspace")).toHaveTextContent(WORKSPACE_REF_A);

    // Local filesystem paths must never leak into the task detail view, history, or technical details
    expect(document.body.textContent).not.toContain("/home/private/should-never-appear");
    fireEvent.click(await detail.findByText("Revision history (1)"));
    expect(document.body.textContent).toContain(WORKSPACE_REF_A);
    expect(document.body.textContent).not.toContain("/home/private/should-never-appear");
    fireEvent.click(detail.getByText("Technical details"));
    expect(document.body.textContent).toContain(WORKSPACE_REF_A);
    expect(document.body.textContent).not.toContain("/home/private/should-never-appear");
  });

  it("renders explicit empty states and never bleeds stale state when switching tasks", async () => {
    installMockApi([
      COMPLETED_CHILD_TASK,
      EMPTY_OPEN_TASK,
      EMPTY_EVIDENCE_TASK,
      PATH_LIKE_WORKSPACE_TASK,
    ]);

    const { container } = render(
      <AppProvider>
        <TaskWorkspace />
      </AppProvider>,
    );

    const getDetail = () => {
      const el = container.querySelector(".split-detail") as HTMLElement | null;
      expect(el).not.toBeNull();
      return within(el!);
    };
    const getList = () => {
      const el = container.querySelector(".split-list-body") as HTMLElement | null;
      expect(el).not.toBeNull();
      return within(el!);
    };

    // Initially auto-selects completed child in Focus tab
    await screen.findByTestId("task-submitted-result");
    fireEvent.click(getDetail().getByText("Technical details"));
    expect(document.body.textContent).toContain("occurrence period key");

    // Switch to List tab to inspect every task
    const listTabBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "List",
    );
    expect(listTabBtn).toBeDefined();
    fireEvent.click(listTabBtn!);

    // 1. Switch to empty open task (no result, missing priority/importance, no workspace)
    fireEvent.click(getList().getByText("Open task with empty metadata").closest("button")!);
    await waitFor(() => {
      expect(screen.queryByTestId("task-submitted-result")).not.toBeInTheDocument();
    });
    expect(getDetail().getByTestId("task-detail-priority")).toHaveTextContent("Not set");
    expect(getDetail().getByTestId("task-detail-importance")).toHaveTextContent("Not set");
    expect(getDetail().getByTestId("task-detail-workspace")).toHaveTextContent("Not bound");
    expect(document.body.textContent).not.toContain("Evidence #1");
    expect(document.body.textContent).not.toContain(WORKSPACE_REF_A);
    // Technical details panel resets collapsed when switching tasks
    expect(document.body.textContent).not.toContain("occurrence period key");

    // 2. Switch to done task with empty evidence list, importance 1, and different workspace_ref
    fireEvent.click(getList().getByText("Done task with empty evidence list").closest("button")!);
    const emptyEvidenceCard = await screen.findByTestId("task-submitted-result");
    expect(within(emptyEvidenceCard).getByTestId("task-result-summary")).toHaveTextContent(
      "Finished without extra evidence items.",
    );
    expect(within(emptyEvidenceCard).queryByTestId("task-result-evidence")).not.toBeInTheDocument();
    expect(within(emptyEvidenceCard).getByTestId("task-result-evidence-empty")).toHaveTextContent(
      "No evidence submitted.",
    );
    expect(getDetail().getByTestId("task-detail-priority")).toHaveTextContent("P1");
    expect(getDetail().getByTestId("task-detail-importance")).toHaveTextContent("1 (Low)");
    expect(getDetail().getByTestId("task-detail-workspace")).toHaveTextContent(WORKSPACE_REF_C);
    expect(document.body.textContent).not.toContain(WORKSPACE_REF_A);

    // 3. Switch to task with path-like workspace_ref and whitespace-only summary/evidence
    fireEvent.click(getList().getByText("Task with malformed path workspace").closest("button")!);
    const malformedCard = await screen.findByTestId("task-submitted-result");
    expect(within(malformedCard).getByTestId("task-result-summary")).toHaveTextContent(
      "No result summary provided.",
    );
    expect(within(malformedCard).getByTestId("task-result-evidence-empty")).toHaveTextContent(
      "No evidence submitted.",
    );
    expect(getDetail().getByTestId("task-detail-importance")).toHaveTextContent("2 (Normal)");
    expect(getDetail().getByTestId("task-detail-workspace")).toHaveTextContent("Not bound");
    fireEvent.click(getDetail().getByText("Technical details"));
    expect(document.body.textContent).not.toContain("/home/secret/local/repo");
    expect(document.body.textContent).not.toContain("/var/private/other/repo");

    // 4. Switch back to completed child and confirm full ordered evidence and metadata restore
    fireEvent.click(
      getList().getByText("Completed child occurrence (2026-12-19 09:00 UTC)").closest("button")!,
    );
    const restoredList = await screen.findByTestId("task-result-evidence");
    const restoredItems = within(restoredList).getAllByRole("listitem");
    expect(restoredItems).toHaveLength(2);
    expect(restoredItems[0]).toHaveTextContent("Evidence #1: unit regression suite passed (24/24).");
    expect(restoredItems[1]).toHaveTextContent("Evidence #2: disposable local fdn server check passed.");
    expect(getDetail().getByTestId("task-detail-importance")).toHaveTextContent("3 (High)");
    expect(getDetail().getByTestId("task-detail-workspace")).toHaveTextContent(WORKSPACE_REF_A);
  });

  it("does not overwrite current task detail when an earlier task fetch resolves late", async () => {
    let resolveSlowChild!: (value: JSONObject) => void;
    const slowChildPromise = new Promise<JSONObject>((resolve) => {
      resolveSlowChild = resolve;
    });

    installMockApi([COMPLETED_CHILD_TASK, EMPTY_OPEN_TASK], {
      detailOverrides: {
        [String(COMPLETED_CHILD_TASK.id)]: () => slowChildPromise,
      },
    });

    const { container } = render(
      <AppProvider>
        <TaskWorkspace />
      </AppProvider>,
    );

    // Wait for list load and initial auto-selection of completed child (whose detail request is pending)
    await screen.findByTestId("task-submitted-result");
    const listTabBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "List",
    );
    expect(listTabBtn).toBeDefined();
    fireEvent.click(listTabBtn!);

    // Switch immediately to EMPTY_OPEN_TASK while COMPLETED_CHILD_TASK detail is still in-flight
    const listBody = container.querySelector(".split-list-body") as HTMLElement;
    expect(listBody).not.toBeNull();
    fireEvent.click(within(listBody).getByText("Open task with empty metadata").closest("button")!);
    await waitFor(() => {
      expect(screen.queryByTestId("task-submitted-result")).not.toBeInTheDocument();
    });

    // Now resolve the earlier task's slow detail response with distinct data
    resolveSlowChild({
      ...COMPLETED_CHILD_TASK,
      revision: 9,
      result: {
        summary: "Late response summary that must stay isolated.",
        evidence: ["Late evidence string"],
      },
    });

    // Allow microtasks to flush and assert EMPTY_OPEN_TASK remains completely clean
    await waitFor(() => {
      expect(screen.getByTestId("task-detail-importance")).toHaveTextContent("Not set");
    });
    expect(screen.queryByTestId("task-submitted-result")).not.toBeInTheDocument();
    expect(screen.getByTestId("task-detail-workspace")).toHaveTextContent("Not bound");
    expect(document.body.textContent).not.toContain("Late response summary");
    expect(document.body.textContent).not.toContain("Late evidence string");
  });
});
