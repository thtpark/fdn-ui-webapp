import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, Mutation, ReadQuery } from "../shared/types";
import { App } from "../src/App";

const ALPHA_PROJECT_ID = "project_alpha11111111111111111111111";
const BETA_PROJECT_ID = "project_beta222222222222222222222222";
const ACTOR_ID = "agent_11111111111111111111111111111111";
const EXISTING_TASK_ID = "task_55555555555555555555555555555555";
const EXISTING_WS_REF = "workspace_existing1111111111111111111";

function makeSnapshot(): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    actor: {
      raw: {},
      id: ACTOR_ID,
      name: "Mira",
      mode: "manual",
      revision: 3,
      founder: true,
      active: true,
    },
    binding: {
      instance_id: "inst_11111111111111111111111111111111",
      agent_id: ACTOR_ID,
      device_id: "dev_11111111111111111111111111111111",
      generation: 1,
    },
    availableCommands: ["workspace bind", "workspace list", "task create"],
    unresolvedCount: 0,
  };
}

interface MockServerState {
  workspaces: JSONObject[];
  tasks: JSONObject[];
  mutations: Array<{ mutation: Mutation; draftKey?: string }>;
  queries: ReadQuery[];
  deferBindMutation?: boolean;
  releaseBindMutation?: () => void;
}

function installFetchMock(state: MockServerState) {
  const snapshot = makeSnapshot();
  const projects: JSONObject[] = [
    { id: ALPHA_PROJECT_ID, name: "Alpha Project", description: "Primary project" },
    { id: BETA_PROJECT_ID, name: "Beta Project", description: "Secondary project" },
  ];
  const agents: JSONObject[] = [
    { id: ACTOR_ID, name: "Mira", mode: "manual", founder: true, active: true },
  ];

  const jsonResp = (payload: unknown, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });

  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === "string" ? init.body : "";

      if (url === "/api/connection") {
        return jsonResp({ ok: true, snapshot });
      }
      if (url === "/api/subscriptions") {
        return jsonResp({ ok: true });
      }
      if (url === "/api/proposals") {
        return jsonResp({ ok: true, items: [] });
      }
      if (url === "/api/saved-filters") {
        return jsonResp({ ok: true, items: [] });
      }
      if (url === "/api/chat/conversations") {
        return jsonResp({ ok: true, items: [] });
      }
      if (url === "/api/chat/providers") {
        return jsonResp({ ok: true, providers: [] });
      }
      if (url.startsWith("/api/drafts")) {
        return jsonResp({ ok: true, draft: null });
      }
      if (url === "/api/query") {
        const query = JSON.parse(bodyText) as ReadQuery;
        state.queries.push(query);
        switch (query.kind) {
          case "agents":
            return jsonResp({ ok: true, response: { data: { items: agents }, operation_id: null, warnings: [] } });
          case "projects":
            return jsonResp({ ok: true, response: { data: { items: projects }, operation_id: null, warnings: [] } });
          case "tasks":
            return jsonResp({ ok: true, response: { data: { items: state.tasks }, operation_id: null, warnings: [] } });
          case "task": {
            const task = state.tasks.find((t) => t.id === query.id) ?? state.tasks[0] ?? null;
            return jsonResp({ ok: true, response: { data: task, operation_id: null, warnings: [] } });
          }
          case "taskSummary":
            return jsonResp({ ok: true, response: { data: { counts: { todo: state.tasks.length }, total: state.tasks.length }, operation_id: null, warnings: [] } });
          case "workspaces":
            return jsonResp({ ok: true, response: { data: [...state.workspaces], operation_id: null, warnings: [] } });
          case "inventory":
            return jsonResp({ ok: true, response: { data: { tools: [] }, operation_id: null, warnings: [] } });
          case "modelOptions":
            return jsonResp({ ok: true, response: { data: { computers: [] }, operation_id: null, warnings: [] } });
          default:
            return jsonResp({ ok: true, response: { data: { items: [] }, operation_id: null, warnings: [] } });
        }
      }
      if (url === "/api/mutate") {
        const payload = JSON.parse(bodyText) as { mutation: Mutation; draftKey?: string };
        state.mutations.push(payload);

        if (payload.mutation.kind === "workspaceBind") {
          if (state.deferBindMutation) {
            await new Promise<void>((resolve) => {
              state.releaseBindMutation = resolve;
            });
          }
          const wsPath = String(payload.mutation.body?.path ?? "");
          const allowTools = payload.mutation.body?.allow_tools !== false;
          const bound: JSONObject = {
            ref: `workspace_bound_${state.workspaces.length + 1}`,
            path: wsPath,
            enabled: true,
            allow_tools: allowTools,
            timeout_seconds: 3600,
          };
          state.workspaces = [...state.workspaces, bound];
          return jsonResp({
            ok: true,
            response: { data: bound, operation_id: "ui_ws_bind_1", warnings: [] },
            proposal: { id: "ui_ws_bind_1", state: "accepted", result: bound },
            snapshot,
          });
        }

        if (payload.mutation.kind === "taskCreate") {
          const created: JSONObject = {
            id: `task_created_${state.tasks.length + 1}`,
            title: String(payload.mutation.body?.title ?? ""),
            project_id: String(payload.mutation.body?.project_id ?? ""),
            assignee_id: String(payload.mutation.body?.assignee_id ?? ACTOR_ID),
            status: String(payload.mutation.body?.status ?? "todo"),
            priority: Number(payload.mutation.body?.priority ?? 3),
            revision: 1,
          };
          state.tasks = [created, ...state.tasks];
          return jsonResp({
            ok: true,
            response: { data: created, operation_id: "ui_task_create_1", warnings: [] },
            proposal: { id: "ui_task_create_1", state: "accepted", result: created },
            snapshot,
          });
        }

        return jsonResp({
          ok: true,
          response: { data: { ok: true }, operation_id: "ui_other_1", warnings: [] },
          proposal: { id: "ui_other_1", state: "accepted", result: { ok: true } },
          snapshot,
        });
      }

      return jsonResp({ ok: true });
    }),
  );
}

describe("Web workspace binding modal", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("omits project selector, validates path, prevents duplicate bind submits, refreshes workspaces, and leaves tasks untouched", async () => {
    const state: MockServerState = {
      workspaces: [
        {
          ref: EXISTING_WS_REF,
          path: "/tmp/existing-workspace",
          enabled: true,
          allow_tools: true,
          timeout_seconds: 3600,
        },
      ],
      tasks: [
        {
          id: EXISTING_TASK_ID,
          title: "Keep existing task binding intact",
          project_id: ALPHA_PROJECT_ID,
          assignee_id: ACTOR_ID,
          workspace_ref: EXISTING_WS_REF,
          status: "todo",
          priority: 2,
          revision: 1,
        },
      ],
      mutations: [],
      queries: [],
      deferBindMutation: true,
    };
    installFetchMock(state);

    render(<App />);

    // Wait for connected task view to settle
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /New task/i })).toBeEnabled();
    });

    // Open Workspaces & inventory via the account menu
    fireEvent.click(screen.getByTestId("sidebar-account-button"));
    fireEvent.click(screen.getByRole("button", { name: /Workspaces & inventory/i }));

    await waitFor(() => {
      expect(screen.getByText("/tmp/existing-workspace")).toBeInTheDocument();
    });

    // Open Bind workspace modal
    fireEvent.click(screen.getByRole("button", { name: /Bind workspace/i }));
    const modal = document.querySelector(".modal-panel") as HTMLElement;
    expect(modal).not.toBeNull();
    expect(within(modal).getByText("Bind local workspace")).toBeInTheDocument();

    // Must NOT show any project selector or <select> element
    expect(within(modal).queryByLabelText(/Project/i)).toBeNull();
    expect(within(modal).queryByText("Project")).toBeNull();
    expect(modal.querySelectorAll("select")).toHaveLength(0);

    // Client-side validation rejects relative path without sending /api/mutate
    const pathInput = within(modal).getByLabelText(/Local workspace absolute path/i);
    fireEvent.change(pathInput, { target: { value: "relative/path" } });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    expect(
      within(modal).getByText(/Workspace binding requires an absolute folder path/i),
    ).toBeInTheDocument();
    expect(state.mutations).toHaveLength(0);

    // Fill valid absolute path with surrounding spaces and rapidly click Publish twice
    const wsQueriesBeforeBind = state.queries.filter((q) => q.kind === "workspaces").length;
    fireEvent.change(pathInput, { target: { value: "  /tmp/new-local-workspace  " } });
    const publishBtn = within(modal).getByRole("button", { name: /^Publish$/i });
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    // Wait for the in-flight bind request to register, then release it
    await waitFor(() => {
      expect(state.releaseBindMutation).toBeDefined();
    });
    expect(state.mutations).toHaveLength(1);
    state.releaseBindMutation?.();

    // Modal closes and bound workspace list refreshes with the newly bound path
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByText("/tmp/new-local-workspace")).toBeInTheDocument();
    });

    // Verify exact mutation payload: local path + allow_tools only, sent once
    expect(state.mutations).toHaveLength(1);
    const bindMut = state.mutations[0].mutation;
    expect(bindMut.kind).toBe("workspaceBind");
    expect(bindMut.body).toEqual({
      path: "/tmp/new-local-workspace",
      allow_tools: true,
    });
    expect(Object.keys(bindMut.body ?? {}).sort()).toEqual(["allow_tools", "path"]);

    // Verify workspaces query refreshed after bind
    const wsQueriesAfterBind = state.queries.filter((q) => q.kind === "workspaces").length;
    expect(wsQueriesAfterBind).toBeGreaterThan(wsQueriesBeforeBind);

    // Verify no task was mutated or implicitly rebound
    expect(state.mutations.filter((m) => m.mutation.kind === "taskChange")).toHaveLength(0);
    expect(state.tasks[0].workspace_ref).toBe(EXISTING_WS_REF);
    expect(state.tasks[0].project_id).toBe(ALPHA_PROJECT_ID);
  });

  it("keeps Project selector in New task and isolates modal state from Bind workspace", async () => {
    const state: MockServerState = {
      workspaces: [],
      tasks: [
        {
          id: EXISTING_TASK_ID,
          title: "Existing Alpha Task",
          project_id: ALPHA_PROJECT_ID,
          assignee_id: ACTOR_ID,
          workspace_ref: EXISTING_WS_REF,
          status: "todo",
          priority: 2,
          revision: 1,
        },
      ],
      mutations: [],
      queries: [],
    };
    installFetchMock(state);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /New task/i })).toBeEnabled();
    });

    // Navigate to Workspaces & inventory and open Bind workspace, typing an unsaved path
    fireEvent.click(screen.getByTestId("sidebar-account-button"));
    fireEvent.click(screen.getByRole("button", { name: /Workspaces & inventory/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Bind workspace/i })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Bind workspace/i }));
    const bindModal = document.querySelector(".modal-panel") as HTMLElement;
    expect(bindModal.querySelectorAll("select")).toHaveLength(0);
    fireEvent.change(within(bindModal).getByLabelText(/Local workspace absolute path/i), {
      target: { value: "/tmp/should-not-leak-into-new-task" },
    });

    // Switch directly to New task via keyboard shortcut (Ctrl+Shift+T)
    fireEvent.keyDown(window, { key: "T", ctrlKey: true, shiftKey: true });

    await waitFor(() => {
      const panel = document.querySelector(".modal-panel") as HTMLElement | null;
      expect(panel).not.toBeNull();
      expect(within(panel!).getByText("New task")).toBeInTheDocument();
    });

    const newTaskModal = document.querySelector(".modal-panel") as HTMLElement;
    // Title input must be freshly mounted (not retaining the Bind workspace path)
    const titleInput = within(newTaskModal).getByLabelText(/Title \/ Name/i) as HTMLInputElement;
    expect(titleInput.value).toBe("");

    // Project selector MUST be present with both projects
    const projectSelect = within(newTaskModal).getByLabelText(/^Project$/i) as HTMLSelectElement;
    const optionTexts = Array.from(projectSelect.options).map((o) => o.textContent);
    expect(optionTexts).toEqual(["Alpha Project", "Beta Project"]);
    expect(projectSelect.value).toBe(ALPHA_PROJECT_ID);

    // Choose Beta Project and create task
    fireEvent.change(projectSelect, { target: { value: BETA_PROJECT_ID } });
    fireEvent.change(titleInput, { target: { value: "Verify New task project selector" } });
    fireEvent.click(within(newTaskModal).getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });

    const taskCreateMut = state.mutations.find((m) => m.mutation.kind === "taskCreate");
    expect(taskCreateMut).toBeDefined();
    expect(taskCreateMut?.mutation.body?.project_id).toBe(BETA_PROJECT_ID);
    expect(taskCreateMut?.mutation.body?.title).toBe("Verify New task project selector");

    // Existing task binding remains untouched
    const existingTask = state.tasks.find((t) => t.id === EXISTING_TASK_ID);
    expect(existingTask?.workspace_ref).toBe(EXISTING_WS_REF);
    expect(existingTask?.project_id).toBe(ALPHA_PROJECT_ID);
  });
});
