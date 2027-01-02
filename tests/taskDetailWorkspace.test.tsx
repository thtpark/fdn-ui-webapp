import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JSONObject, ReadQuery } from "@shared/types";
import { AppProvider, useApp } from "../src/state/AppContext";
import { EntityRecordPage } from "../src/components/EntityLink";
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
    publications?: JSONObject[];
    publicationVersions?: Record<string, JSONObject>;
    files?: JSONObject[];
    onQuery?: (query: ReadQuery) => void;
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
        opts?.onQuery?.(query);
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
          case "publications":
            data = { items: opts?.publications ?? [] };
            break;
          case "publicationVersion":
            data = opts?.publicationVersions?.[query.id ?? ""] ?? null;
            break;
          case "files":
            data = { items: opts?.files ?? [] };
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

    expect(detail.getByTestId("task-detail-priority")).toHaveTextContent("P2");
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
    expect(getDetail().getByTestId("task-detail-priority")).toHaveTextContent("P4");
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

const PUB_ID_GUIDE = "publication_11111111111111111111111111111111";
const PUB_VER_PINNED_V1 = "publication_version_11111111111111111111111111111111";
const PUB_VER_NEWER_V3 = "publication_version_99999999999999999999999999999999";
const PUB_ID_CHECKLIST = "publication_22222222222222222222222222222222";
const PUB_VER_CHECKLIST_V2 = "publication_version_22222222222222222222222222222222";
const INPUT_FILE_A_ID = "file_11111111111111111111111111111111";
const INPUT_FILE_B_ID = "file_22222222222222222222222222222222";
const INPUT_FILE_C_ID = "file_33333333333333333333333333333333";

const PIN_GUIDE_V1: JSONObject = {
  publication_id: PUB_ID_GUIDE,
  version_id: PUB_VER_PINNED_V1,
  kind: "skill",
  scope: "project",
  target_id: PROJECT_ID,
  title: "Pinned Guide v1",
  revision: 1,
  sha256: "1111111111111111111111111111111111111111111111111111111111111111",
};

const PIN_CHECKLIST_V2: JSONObject = {
  publication_id: PUB_ID_CHECKLIST,
  version_id: PUB_VER_CHECKLIST_V2,
  kind: "diary",
  scope: "company",
  title: "Solo Checklist v2",
  revision: 2,
  sha256: "2222222222222222222222222222222222222222222222222222222222222222",
};

const INPUT_FILE_A: JSONObject = {
  id: INPUT_FILE_A_ID,
  name: "mixed-input-spec.md",
  media_type: "text/markdown",
  size: 2048,
  sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
};

const INPUT_FILE_B: JSONObject = {
  id: INPUT_FILE_B_ID,
  name: "empty-fixture.txt",
  media_type: "text/plain",
  size: 0,
  sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
};

const INPUT_FILE_C: JSONObject = {
  id: INPUT_FILE_C_ID,
  name: "solo-input-data.json",
  media_type: "application/json",
  size: 512,
  sha256: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
};

const TASK_BOTH_INPUTS: JSONObject = {
  id: "task_10101010101010101010101010101010",
  project_id: PROJECT_ID,
  title: "Task with both pins and files",
  description: "Carries pinned publication v1 and two input files.",
  acceptance_criteria: "Render each pin and input file once without version drift.",
  status: "completed",
  priority: 2,
  importance: 2,
  assignee_id: WORKER_ID,
  revision: 4,
  spec_generation: 2,
  discussion_generation: 0,
  result_generation: 1,
  created_at: 1798000000,
  updated_at: 1798000400,
  // Include duplicate pin and file entries to confirm each supplied item renders once
  publication_pins: [PIN_GUIDE_V1, { ...PIN_GUIDE_V1, title: "Duplicate Pin", revision: 9 }],
  input_files: [INPUT_FILE_A, { ...INPUT_FILE_A, name: "duplicate-spec.md" }, INPUT_FILE_B],
};

const TASK_PINS_ONLY: JSONObject = {
  id: "task_20202020202020202020202020202020",
  project_id: PROJECT_ID,
  title: "Task with pins only",
  description: "Carries only a pinned publication version.",
  acceptance_criteria: "Show pinned publication only and no input files card.",
  status: "todo",
  priority: 2,
  importance: 2,
  assignee_id: WORKER_ID,
  revision: 2,
  spec_generation: 1,
  discussion_generation: 0,
  result_generation: 0,
  created_at: 1798000100,
  updated_at: 1798000300,
  publication_pins: [PIN_CHECKLIST_V2],
};

const TASK_FILES_ONLY: JSONObject = {
  id: "task_30303030303030303030303030303030",
  project_id: PROJECT_ID,
  title: "Task with files only",
  description: "Carries only an input file.",
  acceptance_criteria: "Show input file only and no pinned publications card.",
  status: "todo",
  priority: 3,
  importance: 1,
  assignee_id: WORKER_ID,
  revision: 2,
  spec_generation: 1,
  discussion_generation: 0,
  result_generation: 0,
  created_at: 1798000200,
  updated_at: 1798000250,
  input_files: [INPUT_FILE_C],
};

const TASK_NEITHER_INPUTS: JSONObject = {
  id: "task_40404040404040404040404040404040",
  project_id: PROJECT_ID,
  title: "Task with neither pins nor files",
  description: "Has no publication_pins and no input_files.",
  acceptance_criteria: "Render neither pins nor input files cards.",
  status: "todo",
  priority: 4,
  importance: 1,
  assignee_id: WORKER_ID,
  revision: 1,
  spec_generation: 1,
  discussion_generation: 0,
  result_generation: 0,
  created_at: 1798000050,
  updated_at: 1798000100,
  // Legacy non-server field must be ignored
  pinned_publications: [PIN_GUIDE_V1],
};

const TaskDetailNavigationShell: React.FC = () => {
  const { section, selectedReference, selectedFileId, goBack } = useApp();
  if (section === "reference" && selectedReference) {
    return (
      <div>
        <button type="button" onClick={goBack}>
          Back
        </button>
        <EntityRecordPage reference={selectedReference} />
      </div>
    );
  }
  if (section === "files") {
    return (
      <div data-testid="navigated-files-view">
        <span data-testid="navigated-file-id">{selectedFileId ?? ""}</span>
        <button type="button" onClick={goBack}>
          Back
        </button>
      </div>
    );
  }
  return <TaskWorkspace />;
};

describe("TaskWorkspace publication_pins and input_files display", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders both, pins-only, files-only, and neither server-shaped tasks without version substitution or stale rows", async () => {
    const queries: ReadQuery[] = [];
    installMockApi(
      [TASK_BOTH_INPUTS, TASK_PINS_ONLY, TASK_FILES_ONLY, TASK_NEITHER_INPUTS],
      {
        onQuery: (q) => queries.push(q),
        // Mutable publications list has a NEWER Rev 3 of PUB_ID_GUIDE that must never replace Rev 1
        publications: [
          {
            id: PUB_ID_GUIDE,
            version_id: PUB_VER_NEWER_V3,
            latest_version_id: PUB_VER_NEWER_V3,
            kind: "skill",
            scope: "project",
            target_id: PROJECT_ID,
            title: "Unpinned Newer Guide v3",
            revision: 3,
            sha256: "9999999999999999999999999999999999999999999999999999999999999999",
          },
        ],
        publicationVersions: {
          [PUB_VER_PINNED_V1]: {
            id: PUB_VER_PINNED_V1,
            publication_id: PUB_ID_GUIDE,
            publication: {
              id: PUB_ID_GUIDE,
              version_id: PUB_VER_PINNED_V1,
              kind: "skill",
              scope: "project",
              target_id: PROJECT_ID,
              title: "Pinned Guide v1",
              body: "Exact immutable Rev 1 content.",
              revision: 1,
              sha256: "1111111111111111111111111111111111111111111111111111111111111111",
            },
          },
        },
        files: [
          {
            id: INPUT_FILE_A_ID,
            name: "mixed-input-spec.md",
            media_type: "text/markdown",
            size: 2048,
            sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          },
        ],
      },
    );

    const { container } = render(
      <AppProvider>
        <TaskDetailNavigationShell />
      </AppProvider>,
    );

    // 1. Mixed task (auto-selected in Focus because status=completed)
    const pinsCard = await screen.findByTestId("task-pinned-publications");
    const filesCard = await screen.findByTestId("task-input-files");

    // Deduplicated: 1 exact pin row, 2 distinct file rows
    const pinRows = within(pinsCard).getAllByTestId("task-publication-pin-row");
    expect(pinRows).toHaveLength(1);
    expect(pinRows[0]).toHaveAttribute("data-version-id", PUB_VER_PINNED_V1);
    expect(pinRows[0]).toHaveAttribute("data-publication-id", PUB_ID_GUIDE);
    expect(pinRows[0]).toHaveTextContent("Pinned Guide v1");
    expect(pinRows[0]).toHaveTextContent("Rev 1");
    expect(pinRows[0]).toHaveTextContent("skill");
    expect(pinRows[0]).toHaveTextContent("project");
    expect(pinRows[0]).toHaveTextContent(PUB_VER_PINNED_V1);
    expect(pinRows[0]).toHaveTextContent("11111111111111…");
    // Must NEVER substitute the newer Rev 3 publication or duplicate entry
    expect(pinsCard.textContent).not.toContain("Unpinned Newer Guide v3");
    expect(pinsCard.textContent).not.toContain("Rev 3");
    expect(pinsCard.textContent).not.toContain(PUB_VER_NEWER_V3);
    expect(pinsCard.textContent).not.toContain("Duplicate Pin");

    // Pin button targets exact publicationVersion (not mutable publication) and card is read-only
    const pinButtons = within(pinsCard).getAllByRole("button");
    expect(pinButtons).toHaveLength(1);
    expect(pinButtons[0]).toHaveAttribute("title", `Open publicationVersion: ${PUB_VER_PINNED_V1}`);

    const fileRows = within(filesCard).getAllByTestId("task-input-file-row");
    expect(fileRows).toHaveLength(2);
    expect(fileRows[0]).toHaveAttribute("data-file-id", INPUT_FILE_A_ID);
    expect(fileRows[0]).toHaveTextContent("mixed-input-spec.md");
    expect(fileRows[0]).toHaveTextContent("text/markdown");
    expect(fileRows[0]).toHaveTextContent("2.0 KB");
    expect(fileRows[0]).toHaveTextContent(INPUT_FILE_A_ID);
    expect(fileRows[0]).toHaveTextContent("aaaaaaaaaaaaaa…");
    expect(fileRows[1]).toHaveAttribute("data-file-id", INPUT_FILE_B_ID);
    expect(fileRows[1]).toHaveTextContent("empty-fixture.txt");
    expect(fileRows[1]).toHaveTextContent("text/plain");
    expect(fileRows[1]).toHaveTextContent("0 B");
    expect(fileRows[1]).toHaveTextContent(INPUT_FILE_B_ID);
    expect(filesCard.textContent).not.toContain("duplicate-spec.md");
    // Read-only card: only the two file entity navigation links
    const fileButtons = within(filesCard).getAllByRole("button");
    expect(fileButtons).toHaveLength(2);
    expect(fileButtons[0]).toHaveAttribute("title", `Open file: ${INPUT_FILE_A_ID}`);
    expect(fileButtons[1]).toHaveAttribute("title", `Open file: ${INPUT_FILE_B_ID}`);

    // Clicking the pinned publication opens the exact pinned publicationVersion, never mutable latest
    fireEvent.click(pinButtons[0]);
    expect(await screen.findByText(`publicationVersion · ${PUB_VER_PINNED_V1}`)).toBeInTheDocument();
    expect(
      await screen.findByText("Exact immutable Rev 1 content.", { selector: "p" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Pinned Guide v1");
    expect(
      queries.some((q) => q.kind === "publicationVersion" && q.id === PUB_VER_PINNED_V1),
    ).toBe(true);
    expect(queries.some((q) => q.kind === "publication" && q.id === PUB_ID_GUIDE)).toBe(false);
    expect(queries.some((q) => q.kind === "publicationVersion" && q.id === PUB_VER_NEWER_V3)).toBe(
      false,
    );

    // Go back and click the input file link -> navigates to Files with exact file ID
    fireEvent.click(screen.getByText("Back"));
    const restoredFilesCard = await screen.findByTestId("task-input-files");
    fireEvent.click(
      within(restoredFilesCard).getByTitle(`Open file: ${INPUT_FILE_A_ID}`),
    );
    expect(await screen.findByTestId("navigated-file-id")).toHaveTextContent(INPUT_FILE_A_ID);
    fireEvent.click(screen.getByText("Back"));
    await screen.findByTestId("task-pinned-publications");

    // Switch to List tab to cycle across all four task shapes
    const listTabBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "List",
    );
    expect(listTabBtn).toBeDefined();
    fireEvent.click(listTabBtn!);

    const getList = () => within(container.querySelector(".split-list-body") as HTMLElement);

    // 2. Switch to pins-only task
    fireEvent.click(getList().getByText("Task with pins only").closest("button")!);
    await waitFor(() => {
      expect(screen.queryByTestId("task-input-files")).not.toBeInTheDocument();
    });
    const soloPinsCard = await screen.findByTestId("task-pinned-publications");
    const soloPinRows = within(soloPinsCard).getAllByTestId("task-publication-pin-row");
    expect(soloPinRows).toHaveLength(1);
    expect(soloPinRows[0]).toHaveAttribute("data-version-id", PUB_VER_CHECKLIST_V2);
    expect(soloPinRows[0]).toHaveTextContent("Solo Checklist v2");
    expect(soloPinRows[0]).toHaveTextContent("Rev 2");
    expect(document.body.textContent).not.toContain(PUB_VER_PINNED_V1);
    expect(document.body.textContent).not.toContain("mixed-input-spec.md");
    expect(document.body.textContent).not.toContain(INPUT_FILE_A_ID);

    // 3. Switch to files-only task
    fireEvent.click(getList().getByText("Task with files only").closest("button")!);
    await waitFor(() => {
      expect(screen.queryByTestId("task-pinned-publications")).not.toBeInTheDocument();
    });
    const soloFilesCard = await screen.findByTestId("task-input-files");
    const soloFileRows = within(soloFilesCard).getAllByTestId("task-input-file-row");
    expect(soloFileRows).toHaveLength(1);
    expect(soloFileRows[0]).toHaveAttribute("data-file-id", INPUT_FILE_C_ID);
    expect(soloFileRows[0]).toHaveTextContent("solo-input-data.json");
    expect(soloFileRows[0]).toHaveTextContent("application/json");
    expect(soloFileRows[0]).toHaveTextContent("512 B");
    expect(document.body.textContent).not.toContain(PUB_VER_CHECKLIST_V2);
    expect(document.body.textContent).not.toContain("Solo Checklist v2");
    expect(document.body.textContent).not.toContain(INPUT_FILE_A_ID);

    // 4. Switch to neither-inputs task (also verifies legacy pinned_publications is ignored)
    fireEvent.click(getList().getByText("Task with neither pins nor files").closest("button")!);
    await waitFor(() => {
      expect(screen.queryByTestId("task-input-files")).not.toBeInTheDocument();
      expect(screen.queryByTestId("task-pinned-publications")).not.toBeInTheDocument();
    });
    expect(document.body.textContent).not.toContain(INPUT_FILE_C_ID);
    expect(document.body.textContent).not.toContain("solo-input-data.json");
    expect(document.body.textContent).not.toContain(PUB_VER_PINNED_V1);
    expect(document.body.textContent).not.toContain("Pinned Guide v1");

    // 5. Switch back to mixed task and verify both cards restore with exact rows
    fireEvent.click(getList().getByText("Task with both pins and files").closest("button")!);
    expect(
      within(await screen.findByTestId("task-pinned-publications")).getAllByTestId(
        "task-publication-pin-row",
      ),
    ).toHaveLength(1);
    expect(
      within(await screen.findByTestId("task-input-files")).getAllByTestId("task-input-file-row"),
    ).toHaveLength(2);
  });

  it("does not bleed stale publication_pins or input_files from a late detail fetch after switching tasks", async () => {
    let resolveSlowMixed!: (value: JSONObject) => void;
    const slowMixedPromise = new Promise<JSONObject>((resolve) => {
      resolveSlowMixed = resolve;
    });

    installMockApi([TASK_BOTH_INPUTS, TASK_NEITHER_INPUTS], {
      detailOverrides: {
        [String(TASK_BOTH_INPUTS.id)]: () => slowMixedPromise,
      },
    });

    const { container } = render(
      <AppProvider>
        <TaskWorkspace />
      </AppProvider>,
    );

    await screen.findByTestId("task-pinned-publications");
    const listTabBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "List",
    );
    fireEvent.click(listTabBtn!);

    const listBody = container.querySelector(".split-list-body") as HTMLElement;
    fireEvent.click(
      within(listBody).getByText("Task with neither pins nor files").closest("button")!,
    );
    await waitFor(() => {
      expect(screen.queryByTestId("task-pinned-publications")).not.toBeInTheDocument();
      expect(screen.queryByTestId("task-input-files")).not.toBeInTheDocument();
    });

    // Resolve the earlier mixed task detail late with higher revision and extra entries
    resolveSlowMixed({
      ...TASK_BOTH_INPUTS,
      revision: 9,
      publication_pins: [PIN_GUIDE_V1, PIN_CHECKLIST_V2],
      input_files: [INPUT_FILE_A, INPUT_FILE_C],
    });

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Task with neither pins nor files" })).toBeInTheDocument();
    });
    expect(screen.queryByTestId("task-pinned-publications")).not.toBeInTheDocument();
    expect(screen.queryByTestId("task-input-files")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(PUB_VER_PINNED_V1);
    expect(document.body.textContent).not.toContain(PUB_VER_CHECKLIST_V2);
    expect(document.body.textContent).not.toContain(INPUT_FILE_A_ID);
    expect(document.body.textContent).not.toContain(INPUT_FILE_C_ID);
  });
});
