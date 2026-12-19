import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

interface MockTask {
  id: string;
  project_id: string;
  title: string;
  description: string;
  acceptance_criteria: string;
  status: string;
  priority: number;
  importance: number;
  assignee_id: string;
  provider: string;
  model: string;
  revision: number;
  spec_generation: number;
  result_generation: number;
  repetitive: boolean;
  created_at: number;
  updated_at: number;
  archived_at?: number;
  active_run?: {
    id: string;
    kind: string;
    agent_id: string;
    spec_generation: number;
    attempt: number;
    stop_requested: boolean;
    after_stop?: string;
  };
}

function setupConnectedMockBackend(options?: {
  initialTasks?: MockTask[];
  mutateHandler?: (
    payload: { mutation: { kind: string; target?: string; revision?: number; body?: Record<string, unknown> }; operationId?: string; draftKey?: string },
    tasks: Map<string, MockTask>,
  ) => { status: number; body: Record<string, unknown> } | null;
}) {
  const now = 1797618000;
  const actor = {
    raw: { id: "agent_founder", name: "Founder", mode: "manual", founder: true, active: true, revision: 2 },
    id: "agent_founder",
    name: "Founder",
    mode: "manual" as const,
    revision: 2,
    founder: true,
    active: true,
  };
  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["task create", "task change"],
    unresolvedCount: 0,
    actor,
  };
  const agents = [
    { id: "agent_founder", name: "Founder", mode: "manual", founder: true, active: true, revision: 2 },
    { id: "agent_worker", name: "Worker", mode: "ai", founder: false, active: true, revision: 3 },
  ];
  const projects = [
    {
      id: "project_1",
      name: "Core MVP",
      description: "Test project",
      owner_id: "agent_founder",
      delegates: ["agent_founder"],
      revision: 1,
      epoch: 1,
      archived: false,
    },
  ];
  const tasks = new Map<string, MockTask>();
  for (const t of options?.initialTasks ?? [
    {
      id: "task_draft_1",
      project_id: "project_1",
      title: "Draft web task",
      description: "Initial description",
      acceptance_criteria: "Initial criteria",
      status: "draft",
      priority: 2,
      importance: 2,
      assignee_id: "agent_worker",
      provider: "",
      model: "",
      revision: 2,
      spec_generation: 1,
      result_generation: 0,
      repetitive: false,
      created_at: now - 500,
      updated_at: now - 100,
    },
    {
      id: "task_running_1",
      project_id: "project_1",
      title: "Disposable running task",
      description: "Active run task",
      acceptance_criteria: "Can be stopped",
      status: "in-progress",
      priority: 1,
      importance: 1,
      assignee_id: "agent_worker",
      provider: "codex",
      model: "",
      revision: 4,
      spec_generation: 1,
      result_generation: 0,
      repetitive: false,
      created_at: now - 400,
      updated_at: now - 50,
      active_run: {
        id: "run_active_1",
        kind: "execution",
        agent_id: "agent_worker",
        spec_generation: 1,
        attempt: 1,
        stop_requested: false,
      },
    },
    {
      id: "task_done_1",
      project_id: "project_1",
      title: "Finished task to archive",
      description: "Terminal task",
      acceptance_criteria: "Can be archived",
      status: "done",
      priority: 2,
      importance: 2,
      assignee_id: "agent_worker",
      provider: "codex",
      model: "",
      revision: 6,
      spec_generation: 1,
      result_generation: 1,
      repetitive: false,
      created_at: now - 800,
      updated_at: now - 200,
    },
  ]) {
    tasks.set(t.id, { ...t });
  }

  const drafts = new Map<string, unknown>();
  const mutateCalls: Array<{
    mutation: { kind: string; target?: string; revision?: number; body?: Record<string, unknown> };
    operationId?: string;
    draftKey?: string;
  }> = [];

  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const jsonBody = init?.body ? JSON.parse(String(init.body)) : {};

      const respond = (status: number, body: unknown) => ({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      });

      if (url === "/api/connection") return respond(200, { ok: true, snapshot });
      if (url === "/api/subscriptions") return respond(200, { ok: true });
      if (url === "/api/proposals") return respond(200, { ok: true, items: [] });
      if (url === "/api/saved-filters") return respond(200, { ok: true, items: [] });
      if (url === "/api/chat/conversations") return respond(200, { ok: true, items: [] });
      if (url === "/api/chat/providers") return respond(200, { ok: true, providers: [] });

      if (url.startsWith("/api/drafts")) {
        if (method === "GET") {
          const parsedUrl = new URL(url, "http://127.0.0.1");
          const key = parsedUrl.searchParams.get("key") ?? "";
          return respond(200, { ok: true, draft: drafts.get(key) ?? null });
        }
        if (method === "PUT") {
          drafts.set(String(jsonBody.key), jsonBody.value);
          return respond(200, { ok: true });
        }
        if (method === "DELETE") {
          const parsedUrl = new URL(url, "http://127.0.0.1");
          const key = parsedUrl.searchParams.get("key") ?? "";
          drafts.delete(key);
          return respond(200, { ok: true });
        }
      }

      if (url === "/api/query") {
        const q = jsonBody as { kind: string; id?: string; archived?: boolean };
        switch (q.kind) {
          case "agents":
            return respond(200, { ok: true, response: { data: { items: agents }, warnings: [] } });
          case "projects":
            return respond(200, { ok: true, response: { data: { items: projects }, warnings: [] } });
          case "tasks": {
            const list = Array.from(tasks.values()).filter((t) =>
              q.archived ? true : !(t.archived_at && t.archived_at > 0),
            );
            return respond(200, { ok: true, response: { data: { items: list }, warnings: [] } });
          }
          case "task": {
            const t = q.id ? tasks.get(q.id) : undefined;
            return t
              ? respond(200, { ok: true, response: { data: t, warnings: [] } })
              : respond(404, { ok: false, error: { code: "not-found", message: "Task not found" } });
          }
          case "taskSummary":
            return respond(200, { ok: true, response: { data: { counts: {} }, warnings: [] } });
          case "modelOptions":
            return respond(200, {
              ok: true,
              response: {
                data: {
                  version: 1,
                  providers: [
                    {
                      provider: "codex",
                      authentication: "authenticated",
                      models: ["gpt-5.3-codex", "gpt-5.4-codex"],
                    },
                    {
                      provider: "antigravity",
                      authentication: "authenticated",
                      models: ["gemini-4-neon"],
                    },
                  ],
                },
                warnings: [],
              },
            });
          default:
            return respond(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
        }
      }

      if (url === "/api/mutate") {
        mutateCalls.push(jsonBody);
        const custom = options?.mutateHandler?.(jsonBody, tasks);
        if (custom) return respond(custom.status, custom.body);

        const mut = jsonBody.mutation as {
          kind: string;
          target?: string;
          revision?: number;
          body?: Record<string, unknown>;
        };
        if (mut.kind === "taskCreate") {
          const created: MockTask = {
            id: "task_created_1",
            project_id: String(mut.body?.project_id ?? "project_1"),
            title: String(mut.body?.title ?? "Created task"),
            description: String(mut.body?.description ?? ""),
            acceptance_criteria: String(mut.body?.acceptance_criteria ?? ""),
            status: String(mut.body?.status ?? "draft"),
            priority: Number(mut.body?.priority ?? 3),
            importance: 2,
            assignee_id: String(mut.body?.assignee_id ?? ""),
            provider: String(mut.body?.provider ?? ""),
            model: String(mut.body?.model ?? ""),
            revision: 1,
            spec_generation: 1,
            result_generation: 0,
            repetitive: false,
            created_at: now,
            updated_at: now,
          };
          tasks.set(created.id, created);
          if (jsonBody.draftKey) drafts.delete(jsonBody.draftKey);
          return respond(200, {
            ok: true,
            response: { data: created, warnings: [] },
            proposal: { id: jsonBody.operationId ?? "ui_1", state: "accepted", result: created },
            snapshot,
          });
        }
        if (mut.kind === "taskChange" && mut.target) {
          const cur = tasks.get(mut.target);
          if (!cur) {
            return respond(400, {
              ok: false,
              error: { code: "not-found", message: "Task not found", retryable: false },
            });
          }
          if (mut.revision !== undefined && mut.revision !== cur.revision) {
            return respond(400, {
              ok: false,
              error: {
                code: "conflict",
                message: "revision changed; read current state before deciding again",
                retryable: false,
              },
            });
          }
          const b = mut.body ?? {};
          const updated: MockTask = { ...cur, revision: cur.revision + 1, updated_at: now + 10 };
          if (b.kind === "edit") {
            if (typeof b.title === "string") updated.title = b.title;
            if (typeof b.description === "string") updated.description = b.description;
            if (typeof b.acceptance_criteria === "string") updated.acceptance_criteria = b.acceptance_criteria;
            if (typeof b.priority === "number") updated.priority = b.priority;
            if (typeof b.importance === "number") updated.importance = b.importance;
          } else if (b.kind === "status" && typeof b.status === "string") {
            updated.status = b.status;
          } else if (b.kind === "provider") {
            updated.provider = typeof b.provider === "string" ? b.provider : "";
            updated.model = typeof b.model === "string" ? b.model : "";
          } else if (b.kind === "stop" && updated.active_run) {
            updated.active_run = { ...updated.active_run, stop_requested: true, after_stop: "paused" };
          } else if (b.kind === "archive") {
            updated.archived_at = now + 10;
          } else if (typeof b.assignee_id === "string") {
            updated.assignee_id = b.assignee_id;
          }
          tasks.set(cur.id, updated);
          if (jsonBody.draftKey) drafts.delete(jsonBody.draftKey);
          return respond(200, {
            ok: true,
            response: { data: updated, warnings: [] },
            proposal: { id: jsonBody.operationId ?? "ui_1", state: "accepted", result: updated },
            snapshot,
          });
        }
        return respond(200, {
          ok: true,
          response: { data: { ok: true }, warnings: [] },
          proposal: { id: jsonBody.operationId ?? "ui_1", state: "accepted", result: { ok: true } },
          snapshot,
        });
      }

      return respond(200, { ok: true });
    }),
  );

  return { tasks, drafts, mutateCalls };
}

describe("Foundation React UI", () => {
  it("renders Connection workspace with localhost-only boundary and Preview Mode button", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          snapshot: {
            connected: false,
            preview: false,
            settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
            availableCommands: [],
            unresolvedCount: 0,
          },
        }),
      })),
    );
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);

    expect(screen.getByText("Localhost-only security boundary:")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Launch Preview Mode/i })).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-tasks")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-messages")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-agents")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-library")).toBeInTheDocument();
  });

  it("submits typed payloads with required reasons for edit, status, and provider and refreshes UI state", async () => {
    const { mutateCalls } = setupConnectedMockBackend();
    render(<App />);

    // Wait for connected Tasks workspace and switch to List tab to select specific tasks
    const listTab = await screen.findByRole("button", { name: /List/i });
    fireEvent.click(listTab);

    // 1. Edit dialog: blocks blank reason (0 requests), sends only changed field + kind + reason, refreshes UI
    fireEvent.click(await screen.findByRole("button", { name: /Draft web task/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));

    let modal = document.querySelector(".modal-panel") as HTMLElement;
    expect(modal).toBeTruthy();
    const titleInput = within(modal).getByDisplayValue("Draft web task");
    fireEvent.change(titleInput, { target: { value: "Refined web task" } });

    // Blank reason blocked with 0 /api/mutate calls
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    expect(await within(modal).findByText(/A clear non-secret reason is required/i)).toBeInTheDocument();
    expect(mutateCalls).toHaveLength(0);

    fireEvent.change(within(modal).getByLabelText("Non-secret reason"), {
      target: { value: "Clarify task title" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());
    expect(mutateCalls).toHaveLength(1);
    expect(mutateCalls[0].mutation).toEqual({
      kind: "taskChange",
      target: "task_draft_1",
      revision: 2,
      body: { kind: "edit", title: "Refined web task", reason: "Clarify task title" },
    });
    expect(await screen.findByRole("heading", { name: "Refined web task" })).toBeInTheDocument();
    expect(screen.getByText(/Rev 3/)).toBeInTheDocument();

    // 2. Status dialog: offers exact fdn transitions, blocks whitespace reason, sends kind:status
    fireEvent.click(screen.getByRole("button", { name: /^Status$/i }));
    modal = document.querySelector(".modal-panel") as HTMLElement;
    const statusSelect = within(modal).getByLabelText("Status") as HTMLSelectElement;
    const statusValues = Array.from(statusSelect.options).map((o) => o.value);
    expect(statusValues).toEqual(["todo", "backlogged", "wont-do", "cancelled"]);

    fireEvent.change(statusSelect, { target: { value: "backlogged" } });
    fireEvent.change(within(modal).getByLabelText("Non-secret reason"), { target: { value: "   " } });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    expect(await within(modal).findByText(/A clear non-secret reason is required/i)).toBeInTheDocument();
    expect(mutateCalls).toHaveLength(1);

    fireEvent.change(within(modal).getByLabelText("Non-secret reason"), {
      target: { value: "Defer to backlog" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());
    expect(mutateCalls).toHaveLength(2);
    expect(mutateCalls[1].mutation).toEqual({
      kind: "taskChange",
      target: "task_draft_1",
      revision: 3,
      body: { kind: "status", status: "backlogged", reason: "Defer to backlog" },
    });
    expect(await screen.findByText(/Rev 4/)).toBeInTheDocument();

    // 3. Provider/Model dialog: supports inherit default, loads live fdn authenticated models, sends kind:provider
    fireEvent.click(screen.getByRole("button", { name: /Provider\/Model/i }));
    modal = document.querySelector(".modal-panel") as HTMLElement;
    const providerSelect = within(modal).getByLabelText("Provider") as HTMLSelectElement;
    expect(providerSelect.value).toBe("");
    fireEvent.change(providerSelect, { target: { value: "codex" } });
    const modelSelect = within(modal).getByLabelText("Authenticated Model Choice") as HTMLSelectElement;
    await waitFor(() =>
      expect(Array.from(modelSelect.options).map((o) => o.value)).toContain("gpt-5.3-codex"),
    );
    fireEvent.change(modelSelect, { target: { value: "gpt-5.3-codex" } });
    fireEvent.change(within(modal).getByLabelText("Non-secret reason"), {
      target: { value: "Pin codex model" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());
    expect(mutateCalls).toHaveLength(3);
    expect(mutateCalls[2].mutation).toEqual({
      kind: "taskChange",
      target: "task_draft_1",
      revision: 4,
      body: {
        kind: "provider",
        provider: "codex",
        model: "gpt-5.3-codex",
        reason: "Pin codex model",
      },
    });
    expect(await screen.findByText(/codex \/ gpt-5\.3-codex/)).toBeInTheDocument();
    expect(screen.getByText(/Rev 5/)).toBeInTheDocument();
  }, 15000);

  it("submits typed payloads with required reasons for stop and archive and refreshes UI state", async () => {
    const { mutateCalls } = setupConnectedMockBackend();
    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: /List/i }));

    // 4. Stop dialog on disposable running task: no Markdown textarea, sends only kind:stop + reason, shows Stop requested
    fireEvent.click(await screen.findByRole("button", { name: /Disposable running task/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Stop$/i }));
    let modal = document.querySelector(".modal-panel") as HTMLElement;
    expect(within(modal).queryByPlaceholderText("Write Markdown content...")).toBeNull();
    expect(within(modal).getByText(/run_active_1/)).toBeInTheDocument();

    // Blank reason blocked with 0 calls
    fireEvent.click(within(modal).getByRole("checkbox"));
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    expect(await within(modal).findByText(/A clear non-secret reason is required/i)).toBeInTheDocument();
    expect(mutateCalls).toHaveLength(0);

    fireEvent.change(within(modal).getByLabelText("Non-secret reason"), {
      target: { value: "Stop active disposable run" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());
    expect(mutateCalls).toHaveLength(1);
    expect(mutateCalls[0].mutation).toEqual({
      kind: "taskChange",
      target: "task_running_1",
      revision: 4,
      body: { kind: "stop", reason: "Stop active disposable run" },
    });
    expect((await screen.findAllByText("Stop requested")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Rev 5/)).toBeInTheDocument();

    // 5. Archive dialog on terminal done task: no Markdown textarea, sends only kind:archive + reason, shows Archived
    fireEvent.click(screen.getByRole("button", { name: /Finished task to archive/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Archive$/i }));
    modal = document.querySelector(".modal-panel") as HTMLElement;
    expect(within(modal).queryByPlaceholderText("Write Markdown content...")).toBeNull();

    // Blank reason blocked with 0 calls
    fireEvent.click(within(modal).getByRole("checkbox"));
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    expect(await within(modal).findByText(/A clear non-secret reason is required/i)).toBeInTheDocument();
    expect(mutateCalls).toHaveLength(1);

    fireEvent.change(within(modal).getByLabelText("Non-secret reason"), {
      target: { value: "Archive verified done task" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());
    expect(mutateCalls).toHaveLength(2);
    expect(mutateCalls[1].mutation).toEqual({
      kind: "taskChange",
      target: "task_done_1",
      revision: 6,
      body: { kind: "archive", reason: "Archive verified done task" },
    });
    expect((await screen.findAllByText("Archived")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/Rev 7/)).toBeInTheDocument();
  }, 15000);

  it("surfaces stale revision conflicts and permission denials without losing edits and preserves assign/create flows", async () => {
    const { tasks, mutateCalls } = setupConnectedMockBackend({
      mutateHandler: (payload, taskMap) => {
        if (payload.mutation.kind === "taskChange" && payload.mutation.body?.kind === "provider") {
          return {
            status: 400,
            body: {
              ok: false,
              error: {
                code: "permission-denied",
                message: "Founder or a current delegate of this project is required",
                retryable: false,
              },
            },
          };
        }
        // Let stale conflict happen naturally when server task revision is bumped ahead
        void taskMap;
        return null;
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /List/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Draft web task/i }));

    // Open Edit at revision 2, then simulate concurrent update on server to revision 3
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    let modal = document.querySelector(".modal-panel") as HTMLElement;
    fireEvent.change(within(modal).getByDisplayValue("Draft web task"), {
      target: { value: "My carefully edited title" },
    });
    fireEvent.change(within(modal).getByLabelText("Priority"), { target: { value: "1" } });
    fireEvent.change(within(modal).getByLabelText("Non-secret reason"), {
      target: { value: "Important spec edit" },
    });

    // Server advances to rev 3 concurrently with edits to untouched fields (description, criteria, importance)
    const current = tasks.get("task_draft_1")!;
    tasks.set("task_draft_1", {
      ...current,
      revision: 3,
      title: "Concurrent server title",
      description: "Concurrent server description",
      acceptance_criteria: "Concurrent server criteria",
      importance: 1,
    });

    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));

    // Conflict surfaces without closing modal or losing user's edits
    expect(
      await within(modal).findByText(/revision changed; read current state before deciding again/i),
    ).toBeInTheDocument();
    expect(await within(modal).findByText(/Latest task state is now revision/i)).toBeInTheDocument();
    expect((within(modal).getByDisplayValue("My carefully edited title") as HTMLInputElement).value).toBe(
      "My carefully edited title",
    );
    expect((within(modal).getByLabelText("Priority") as HTMLInputElement).value).toBe("1");
    expect((within(modal).getByLabelText("Non-secret reason") as HTMLInputElement).value).toBe(
      "Important spec edit",
    );

    // Keep draft & close preserves ONLY edited fields when reopened at revision 3
    fireEvent.click(within(modal).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    modal = document.querySelector(".modal-panel") as HTMLElement;
    await waitFor(() =>
      expect(within(modal).getByDisplayValue("My carefully edited title")).toBeInTheDocument(),
    );
    expect((within(modal).getByLabelText("Priority") as HTMLInputElement).value).toBe("1");
    expect((within(modal).getByLabelText("Non-secret reason") as HTMLInputElement).value).toBe(
      "Important spec edit",
    );
    // Untouched fields keep the concurrent revision 3 server values
    expect(
      (within(modal).getByPlaceholderText("Write Markdown content...") as HTMLTextAreaElement).value,
    ).toBe("Concurrent server description");
    expect(
      (within(modal).getByPlaceholderText("- Verification criteria...") as HTMLTextAreaElement).value,
    ).toBe("Concurrent server criteria");
    expect((within(modal).getByLabelText("Importance") as HTMLSelectElement).value).toBe("1");
    expect(
      within(modal).getByText(/from revision 2 onto revision 3/i),
    ).toBeInTheDocument();

    // Republish restored draft at revision 3 and confirm concurrent edits to untouched fields survive
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());

    const rev3Publish = mutateCalls[mutateCalls.length - 1];
    expect(rev3Publish.mutation).toEqual({
      kind: "taskChange",
      target: "task_draft_1",
      revision: 3,
      body: {
        kind: "edit",
        title: "My carefully edited title",
        priority: 1,
        reason: "Important spec edit",
      },
    });
    const mergedTask = tasks.get("task_draft_1")!;
    expect(mergedTask.revision).toBe(4);
    expect(mergedTask.title).toBe("My carefully edited title");
    expect(mergedTask.priority).toBe(1);
    expect(mergedTask.description).toBe("Concurrent server description");
    expect(mergedTask.acceptance_criteria).toBe("Concurrent server criteria");
    expect(mergedTask.importance).toBe(1);
    expect(await screen.findByRole("heading", { name: "My carefully edited title" })).toBeInTheDocument();
    expect(screen.getByText("Concurrent server description")).toBeInTheDocument();
    expect(screen.getByText("Concurrent server criteria")).toBeInTheDocument();
    expect(screen.getByText(/Rev 4/)).toBeInTheDocument();

    // Denied Provider/Model surfaces denial without losing selected provider or reason
    fireEvent.click(screen.getByRole("button", { name: /Provider\/Model/i }));
    modal = document.querySelector(".modal-panel") as HTMLElement;
    fireEvent.change(within(modal).getByLabelText("Provider"), { target: { value: "antigravity" } });
    fireEvent.change(within(modal).getByLabelText("Non-secret reason"), {
      target: { value: "Request provider change" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    expect(
      await within(modal).findByText(/Founder or a current delegate of this project is required/i),
    ).toBeInTheDocument();
    expect((within(modal).getByLabelText("Provider") as HTMLSelectElement).value).toBe("antigravity");
    expect((within(modal).getByLabelText("Non-secret reason") as HTMLInputElement).value).toBe(
      "Request provider change",
    );
    fireEvent.click(within(modal).getByRole("button", { name: /^Cancel$/i }));
    fireEvent.click(within(modal).getByRole("button", { name: /^Discard$/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());

    // Preserve Assign flow
    fireEvent.click(screen.getByRole("button", { name: /^Assign$/i }));
    modal = document.querySelector(".modal-panel") as HTMLElement;
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());
    expect(mutateCalls.some((c) => c.mutation.kind === "taskChange" && "assignee_id" in (c.mutation.body ?? {}))).toBe(true);

    // Preserve New task creation flow
    fireEvent.click(screen.getByRole("button", { name: /New task/i }));
    modal = document.querySelector(".modal-panel") as HTMLElement;
    fireEvent.change(within(modal).getByPlaceholderText("Enter title"), {
      target: { value: "Brand new task" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());
    expect(mutateCalls.some((c) => c.mutation.kind === "taskCreate" && c.mutation.body?.title === "Brand new task")).toBe(true);
  }, 15000);

  it("republishes a restored spec-only draft after concurrent priority/description edits without overwriting untouched fields", async () => {
    const { tasks, drafts, mutateCalls } = setupConnectedMockBackend({
      mutateHandler: (payload) => {
        // Simulate non-authority permission check: priority/importance edits are denied
        if (
          payload.mutation.kind === "taskChange" &&
          payload.mutation.body?.kind === "edit" &&
          ("priority" in payload.mutation.body || "importance" in payload.mutation.body)
        ) {
          return {
            status: 400,
            body: {
              ok: false,
              error: {
                code: "permission-denied",
                message: "Founder or a current delegate of this project is required to change priority or importance",
                retryable: false,
              },
            },
          };
        }
        return null;
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /List/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Draft web task/i }));

    // Open Edit at rev 2 and change ONLY title (spec-only edit)
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    let modal = document.querySelector(".modal-panel") as HTMLElement;
    fireEvent.change(within(modal).getByDisplayValue("Draft web task"), {
      target: { value: "Worker spec-only title" },
    });
    fireEvent.change(within(modal).getByLabelText("Non-secret reason"), {
      target: { value: "Clarify title wording" },
    });

    // Concurrently, Founder updates description, priority, and importance to rev 3
    const rev2 = tasks.get("task_draft_1")!;
    tasks.set("task_draft_1", {
      ...rev2,
      revision: 3,
      description: "Founder updated description at rev 3",
      priority: 1,
      importance: 1,
    });

    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    expect(await within(modal).findByText(/Latest task state is now revision/i)).toBeInTheDocument();

    // Save draft and verify untouched fields are NOT stored in draft payload
    fireEvent.click(within(modal).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());
    const savedDraft = drafts.get("taskEdit:task_draft_1") as Record<string, unknown>;
    expect(savedDraft).toEqual({
      version: 2,
      base_revision: 2,
      edited_fields: ["title"],
      title: "Worker spec-only title",
      reason: "Clarify title wording",
    });

    // Reopen at rev 3: concurrent description, priority, and importance remain intact; publish succeeds as spec-only
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    modal = document.querySelector(".modal-panel") as HTMLElement;
    await waitFor(() =>
      expect(within(modal).getByDisplayValue("Worker spec-only title")).toBeInTheDocument(),
    );
    expect(
      (within(modal).getByPlaceholderText("Write Markdown content...") as HTMLTextAreaElement).value,
    ).toBe("Founder updated description at rev 3");
    expect((within(modal).getByLabelText("Priority") as HTMLInputElement).value).toBe("1");
    expect((within(modal).getByLabelText("Importance") as HTMLSelectElement).value).toBe("1");

    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => expect(document.querySelector(".modal-panel")).toBeNull());

    const publishCall = mutateCalls[mutateCalls.length - 1];
    expect(publishCall.mutation).toEqual({
      kind: "taskChange",
      target: "task_draft_1",
      revision: 3,
      body: {
        kind: "edit",
        title: "Worker spec-only title",
        reason: "Clarify title wording",
      },
    });
    const finalTask = tasks.get("task_draft_1")!;
    expect(finalTask.revision).toBe(4);
    expect(finalTask.title).toBe("Worker spec-only title");
    expect(finalTask.description).toBe("Founder updated description at rev 3");
    expect(finalTask.priority).toBe(1);
    expect(finalTask.importance).toBe(1);
    expect(drafts.has("taskEdit:task_draft_1")).toBe(false);
  }, 15000);
});
