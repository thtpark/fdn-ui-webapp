import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { AgentSnapshot, JSONObject } from "../shared/types";

interface MockBackendState {
  actor: AgentSnapshot;
  agents: JSONObject[];
  projects: JSONObject[];
  tasks: JSONObject[];
  mutateCalls: Array<{ mutation: JSONObject; operationId?: string; draftKey?: string }>;
  wsListeners: Array<(msg: Record<string, unknown>) => void>;
}

function createMockBackend(overrides?: Partial<MockBackendState>) {
  const founderActor: AgentSnapshot = {
    raw: { id: "agent_founder", name: "SimFounder", mode: "manual", revision: 2, founder: true, active: true },
    id: "agent_founder",
    name: "SimFounder",
    mode: "manual",
    revision: 2,
    founder: true,
    active: true,
  };

  const state: MockBackendState = {
    actor: overrides?.actor ?? founderActor,
    agents: overrides?.agents ?? [
      { id: "agent_founder", name: "SimFounder", founder: true, active: true, mode: "manual", revision: 2 },
      { id: "agent_delegate", name: "SimDelegate", founder: false, active: true, mode: "manual", revision: 2 },
      { id: "agent_worker", name: "SimWorker", founder: false, active: true, mode: "manual", revision: 2 },
    ],
    projects: overrides?.projects ?? [
      {
        id: "project_demo",
        name: "Demo Project",
        owner_id: "agent_founder",
        delegates: ["agent_delegate"],
        revision: 2,
        epoch: 2,
        archived: false,
      },
    ],
    tasks: overrides?.tasks ?? [
      {
        id: "task_ready_01",
        project_id: "project_demo",
        title: "Expose readiness approval",
        description: "Add typed readiness approval action to task detail.",
        acceptance_criteria: "- Approves displayed spec with reason\n- Reload shows readiness, not completion",
        status: "todo",
        priority: 2,
        importance: 2,
        assignee_id: "agent_worker",
        created_by: "agent_delegate",
        revision: 3,
        spec_generation: 2,
        result_generation: 0,
        repetitive: false,
        policy: {
          required_actors: [],
          independent_readiness: false,
          independent_verification: false,
        },
        created_at: 1797500000,
        updated_at: 1797500100,
      },
    ],
    mutateCalls: [],
    wsListeners: [],
  };

  const makeSnapshot = () => ({
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "/tmp/agent.json" },
    binding: {
      instance_id: "inst_test",
      agent_id: state.actor.id,
      device_id: state.actor.id,
      generation: 1,
    },
    actor: state.actor,
    availableCommands: ["task", "project", "agent"],
    unresolvedCount: 0,
  });

  const drafts = new Map<string, unknown>();

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    const jsonRes = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });

    if (url === "/api/connection") {
      return jsonRes(200, { ok: true, snapshot: makeSnapshot() });
    }
    if (url === "/api/proposals") {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url === "/api/saved-filters") {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/conversations") {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return jsonRes(200, { ok: true, providers: [] });
    }
    if (url === "/api/subscriptions") {
      return jsonRes(200, { ok: true });
    }
    if (url.startsWith("/api/drafts")) {
      const key = new URL(url, "http://127.0.0.1").searchParams.get("key") ?? "";
      if (method === "GET") return jsonRes(200, { ok: true, draft: drafts.get(key) ?? null });
      if (method === "PUT") {
        drafts.set(String(parsedBody.key ?? ""), parsedBody.value);
        return jsonRes(200, { ok: true });
      }
      if (method === "DELETE") {
        drafts.delete(key);
        return jsonRes(200, { ok: true });
      }
    }
    if (url === "/api/query") {
      const q = parsedBody as { kind: string; id?: string };
      let data: unknown = { items: [] };
      switch (q.kind) {
        case "agents":
          data = { items: state.agents };
          break;
        case "projects":
          data = { items: state.projects };
          break;
        case "project":
          data = state.projects.find((p) => p.id === q.id) ?? null;
          break;
        case "tasks":
          data = { items: state.tasks };
          break;
        case "task":
          data = state.tasks.find((t) => t.id === q.id) ?? null;
          break;
        case "taskSummary":
          data = {
            todo: state.tasks.filter((t) => t.status === "todo").length,
            awaiting_verification: state.tasks.filter((t) => t.status === "completed").length,
            done: state.tasks.filter((t) => t.status === "done").length,
          };
          break;
        case "discussion":
        case "runs":
        case "taskHistory":
        case "taskOccurrences":
        case "rooms":
        case "mentions":
        case "files":
        case "publications":
        case "inbox":
          data = { items: [] };
          break;
        case "taskRecurrence":
          data = { configured: false };
          break;
        case "work":
          data = { state: "idle" };
          break;
        default:
          data = {};
      }
      return jsonRes(200, { ok: true, response: { data, operation_id: null, warnings: [] } });
    }
    if (url === "/api/mutate") {
      const mutation = parsedBody.mutation as JSONObject;
      state.mutateCalls.push({
        mutation,
        operationId: parsedBody.operationId as string | undefined,
        draftKey: parsedBody.draftKey as string | undefined,
      });

      if (mutation.kind === "taskChange") {
        const idx = state.tasks.findIndex((t) => t.id === mutation.target);
        if (idx === -1) {
          return jsonRes(400, {
            ok: false,
            error: { code: "not-found", message: "Task not found", retryable: false },
          });
        }
        const current = state.tasks[idx];
        const body = (mutation.body ?? {}) as JSONObject;
        if (mutation.revision !== undefined && mutation.revision !== current.revision) {
          return jsonRes(400, {
            ok: false,
            error: {
              code: "conflict",
              message: "revision changed; read current state before deciding again",
              retryable: false,
            },
          });
        }
        if (body.kind === "approve") {
          if (body.spec_generation !== current.spec_generation) {
            return jsonRes(400, {
              ok: false,
              error: { code: "conflict", message: "specification changed", retryable: false },
            });
          }
          const updated: JSONObject = {
            ...current,
            revision: Number(current.revision) + 1,
            updated_at: 1797500500,
            readiness: {
              actor_id: state.actor.id,
              spec_generation: Number(current.spec_generation),
              project_epoch: 2,
              at: 1797500500,
              operation_id: "ui_mock_approve_01",
            },
          };
          state.tasks[idx] = updated;
          return jsonRes(200, {
            ok: true,
            response: { data: updated, operation_id: "ui_mock_approve_01", warnings: [] },
            proposal: { id: "ui_mock_approve_01", state: "accepted", result: updated },
            snapshot: makeSnapshot(),
          });
        }
      }
      return jsonRes(200, {
        ok: true,
        response: { data: {}, operation_id: "ui_mock_op", warnings: [] },
        proposal: { id: "ui_mock_op", state: "accepted", result: {} },
        snapshot: makeSnapshot(),
      });
    }

    return jsonRes(200, { ok: true });
  });

  class MockWebSocket {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor() {
      state.wsListeners.push((msg) => {
        this.onmessage?.({ data: JSON.stringify(msg) });
      });
    }
    close() {}
  }

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockWebSocket);

  return { state, fetchMock };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Web task readiness approval workflow", () => {
  it("lets an eligible delegate approve displayed spec with reason, sends typed approve payload, and shows readiness (not completion) after reload", async () => {
    const delegateActor: AgentSnapshot = {
      raw: { id: "agent_delegate", name: "SimDelegate", mode: "manual", revision: 2, founder: false, active: true },
      id: "agent_delegate",
      name: "SimDelegate",
      mode: "manual",
      revision: 2,
      founder: false,
      active: true,
    };
    const { state } = createMockBackend({ actor: delegateActor });

    const { unmount } = render(<App />);

    const approveBtn = await screen.findByTestId("task-approve-button");
    expect(approveBtn).toBeEnabled();
    expect(screen.getByTestId("task-status-badge")).toHaveTextContent("todo");
    expect(screen.getByTestId("task-readiness-badge")).toHaveTextContent("Readiness not approved");

    fireEvent.click(approveBtn);

    expect(await screen.findByTestId("approve-spec-summary")).toHaveTextContent("Specification v2");
    expect(screen.getByTestId("approve-spec-summary")).toHaveTextContent(
      "does not mark the task completed or done",
    );

    // Blank reason is rejected client-side with zero API mutations
    fireEvent.click(screen.getByTestId("editor-submit-button"));
    expect(await screen.findByRole("alert")).toHaveTextContent("A clear non-secret reason is required.");
    expect(state.mutateCalls).toHaveLength(0);

    // Submit with valid reason
    fireEvent.change(screen.getByLabelText(/Approval reason/i), {
      target: { value: "Spec v2 scope and acceptance checks are ready." },
    });
    fireEvent.click(screen.getByTestId("editor-submit-button"));

    await waitFor(() => {
      expect(screen.queryByTestId("approve-spec-summary")).not.toBeInTheDocument();
    });

    expect(state.mutateCalls).toHaveLength(1);
    expect(state.mutateCalls[0].mutation).toEqual({
      kind: "taskChange",
      target: "task_ready_01",
      revision: 3,
      body: {
        kind: "approve",
        spec_generation: 2,
        reason: "Spec v2 scope and acceptance checks are ready.",
      },
    });
    expect("status" in (state.mutateCalls[0].mutation.body as JSONObject)).toBe(false);
    expect("approved" in (state.mutateCalls[0].mutation.body as JSONObject)).toBe(false);

    // Immediate state shows readiness approved, status still todo (not completed)
    expect(screen.getByTestId("task-status-badge")).toHaveTextContent("todo");
    expect(screen.getByTestId("task-status-badge")).not.toHaveTextContent(/completed|done|verification/i);
    expect(screen.getByTestId("task-readiness-badge")).toHaveTextContent("Readiness approved (Spec v2)");
    expect(screen.getByTestId("task-readiness-details")).toHaveTextContent("Approved for Spec v2");
    expect(screen.getByTestId("task-readiness-details")).toHaveTextContent("By SimDelegate");
    expect(screen.queryByTestId("task-approve-button")).not.toBeInTheDocument();
    expect(screen.getByText("AWAITING VERIFICATION (0)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Review & Verify/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Submitted result")).not.toBeInTheDocument();

    // Simulate full page reload by unmounting and remounting App against the same backend state
    unmount();
    render(<App />);

    expect(await screen.findByTestId("task-readiness-badge")).toHaveTextContent(
      "Readiness approved (Spec v2)",
    );
    expect(screen.getByTestId("task-status-badge")).toHaveTextContent("todo");
    expect(screen.getByTestId("task-status-badge")).not.toHaveTextContent(/completed|done|verification/i);
    expect(screen.getByTestId("task-readiness-details")).toHaveTextContent("Approved for Spec v2");
    expect(screen.getByTestId("task-readiness-details")).toHaveTextContent("By SimDelegate");
    expect(screen.getByText("AWAITING VERIFICATION (0)")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Review & Verify/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Submitted result")).not.toBeInTheDocument();
  });

  it("rejects stale approval when spec changes, prompts refresh, and approves updated spec after refresh", async () => {
    const { state } = createMockBackend();
    render(<App />);

    const approveBtn = await screen.findByTestId("task-approve-button");
    fireEvent.click(approveBtn);

    expect(await screen.findByTestId("approve-spec-summary")).toHaveTextContent("Specification v2");
    fireEvent.change(screen.getByLabelText(/Approval reason/i), {
      target: { value: "Approving spec v2 before change" },
    });

    // Simulate another actor updating the specification on the server to Spec v3 / Rev 4
    state.tasks[0] = {
      ...state.tasks[0],
      description: "Updated specification requiring stale refresh prompt.",
      revision: 4,
      spec_generation: 3,
      updated_at: 1797500300,
    };

    // Submit the stale Spec v2 modal
    fireEvent.click(screen.getByTestId("editor-submit-button"));

    // Stale approval is rejected with conflict, modal stays open, prompts refresh, and disables stale resubmit
    expect(await screen.findByTestId("approve-stale-refresh-prompt")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/Stale approval was rejected/i);
    expect(screen.getByTestId("editor-submit-button")).toBeDisabled();
    expect(state.tasks[0].readiness).toBeUndefined();

    // Click Refresh task -> loads Spec v3 and closes stale modal
    fireEvent.click(screen.getByTestId("approve-refresh-button"));

    await waitFor(() => {
      expect(screen.queryByTestId("approve-spec-summary")).not.toBeInTheDocument();
    });
    expect(
      await screen.findByText("Updated specification requiring stale refresh prompt."),
    ).toBeInTheDocument();

    // Reopen Approve now bound to Spec v3 / Rev 4 and approve
    fireEvent.click(screen.getByTestId("task-approve-button"));
    expect(await screen.findByTestId("approve-spec-summary")).toHaveTextContent("Specification v3");
    fireEvent.change(screen.getByLabelText(/Approval reason/i), {
      target: { value: "Reviewed and approved Spec v3." },
    });
    fireEvent.click(screen.getByTestId("editor-submit-button"));

    await waitFor(() => {
      expect(screen.queryByTestId("approve-spec-summary")).not.toBeInTheDocument();
    });
    expect(state.mutateCalls).toHaveLength(2);
    expect(state.mutateCalls[1].mutation).toEqual({
      kind: "taskChange",
      target: "task_ready_01",
      revision: 4,
      body: {
        kind: "approve",
        spec_generation: 3,
        reason: "Reviewed and approved Spec v3.",
      },
    });
    expect(screen.getByTestId("task-readiness-badge")).toHaveTextContent(
      "Readiness approved (Spec v3)",
    );
    expect(screen.getByTestId("task-status-badge")).toHaveTextContent("todo");
  });

  it("warns and never silently upgrades spec_generation if a live update arrives while Approve modal is open", async () => {
    const { state } = createMockBackend();
    render(<App />);

    fireEvent.click(await screen.findByTestId("task-approve-button"));
    expect(await screen.findByTestId("approve-spec-summary")).toHaveTextContent("Specification v2");

    // Push live observer update for Spec v3 while modal is open
    const updatedTask: JSONObject = {
      ...state.tasks[0],
      description: "Live updated Spec v3.",
      revision: 4,
      spec_generation: 3,
    };
    state.tasks[0] = updatedTask;
    act(() => {
      for (const listener of state.wsListeners) {
        listener({
          type: "observation",
          event: {
            type: "snapshot",
            queryKey: JSON.stringify({ kind: "task", id: "task_ready_01" }),
            query: { kind: "task", id: "task_ready_01" },
            response: { data: updatedTask, operation_id: null, warnings: [] },
          },
        });
      }
    });

    expect(await screen.findByTestId("approve-stale-warning")).toHaveTextContent(
      "Specification changed (Spec v3 available)",
    );

    // Even if user submits anyway, modal sends pinned Spec v2 / Rev 3 and is rejected
    fireEvent.change(screen.getByLabelText(/Approval reason/i), {
      target: { value: "Attempt stale submit" },
    });
    fireEvent.click(screen.getByTestId("editor-submit-button"));

    expect(await screen.findByTestId("approve-stale-refresh-prompt")).toBeInTheDocument();
    expect(state.mutateCalls[0].mutation.body).toEqual({
      kind: "approve",
      spec_generation: 2,
      reason: "Attempt stale submit",
    });
    expect(state.tasks[0].readiness).toBeUndefined();
  });

  it("hides Approve action for unauthorized worker and assignee blocked by independent_readiness", async () => {
    const workerActor: AgentSnapshot = {
      raw: { id: "agent_worker", name: "SimWorker", mode: "manual", revision: 2, founder: false, active: true },
      id: "agent_worker",
      name: "SimWorker",
      mode: "manual",
      revision: 2,
      founder: false,
      active: true,
    };
    createMockBackend({ actor: workerActor });

    const { unmount } = render(<App />);

    expect(await screen.findByTestId("task-readiness-details")).toHaveTextContent(
      "Only Founder or a current delegate of this project can approve task readiness.",
    );
    expect(screen.queryByTestId("task-approve-button")).not.toBeInTheDocument();
    unmount();

    // Independent readiness policy blocks a delegate who is also the assignee
    const delegateActor: AgentSnapshot = {
      raw: { id: "agent_delegate", name: "SimDelegate", mode: "manual", revision: 2, founder: false, active: true },
      id: "agent_delegate",
      name: "SimDelegate",
      mode: "manual",
      revision: 2,
      founder: false,
      active: true,
    };
    createMockBackend({
      actor: delegateActor,
      tasks: [
        {
          id: "task_ind_01",
          project_id: "project_demo",
          title: "Self-assigned task with independent readiness",
          description: "Needs another reviewer.",
          acceptance_criteria: "Independent reviewer approves.",
          status: "todo",
          priority: 2,
          assignee_id: "agent_delegate",
          created_by: "agent_delegate",
          revision: 2,
          spec_generation: 1,
          result_generation: 0,
          policy: {
            required_actors: [],
            independent_readiness: true,
            independent_verification: true,
          },
          created_at: 1797500000,
          updated_at: 1797500100,
        },
      ],
    });

    render(<App />);
    expect(await screen.findByTestId("task-readiness-details")).toHaveTextContent(
      "independent readiness approval from a reviewer other than the assignee",
    );
    expect(screen.queryByTestId("task-approve-button")).not.toBeInTheDocument();
  });

  it("disables Approve when prerequisites are missing and omits Approve on completed tasks", async () => {
    createMockBackend({
      tasks: [
        {
          id: "task_unassigned",
          project_id: "project_demo",
          title: "Needs assignee first",
          description: "Has description.",
          acceptance_criteria: "Has criteria.",
          status: "todo",
          priority: 2,
          assignee_id: "",
          created_by: "agent_founder",
          revision: 1,
          spec_generation: 1,
          result_generation: 0,
          policy: { required_actors: [], independent_readiness: false, independent_verification: false },
          created_at: 1797500000,
          updated_at: 1797500100,
        },
      ],
    });

    const { unmount } = render(<App />);
    const approveBtn = await screen.findByTestId("task-approve-button");
    expect(approveBtn).toBeDisabled();
    expect(screen.getByTestId("task-readiness-details")).toHaveTextContent(
      "Assign the task before approving readiness.",
    );
    unmount();

    createMockBackend({
      tasks: [
        {
          id: "task_completed",
          project_id: "project_demo",
          title: "Already awaiting verification",
          description: "Has description.",
          acceptance_criteria: "Has criteria.",
          status: "completed",
          priority: 2,
          assignee_id: "agent_worker",
          created_by: "agent_founder",
          revision: 4,
          spec_generation: 2,
          result_generation: 1,
          readiness: {
            actor_id: "agent_founder",
            spec_generation: 2,
            project_epoch: 2,
            at: 1797500050,
            operation_id: "op_ready",
          },
          result: { summary: "Done coding", evidence: ["tests passed"] },
          policy: { required_actors: [], independent_readiness: false, independent_verification: false },
          created_at: 1797500000,
          updated_at: 1797500100,
        },
      ],
    });

    render(<App />);
    expect(await screen.findByRole("button", { name: /Review & Verify/i })).toBeInTheDocument();
    expect(screen.queryByTestId("task-approve-button")).not.toBeInTheDocument();
  });
});
