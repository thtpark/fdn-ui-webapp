import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function createTaskVerifyMockBackend(initialState?: {
  task?: Record<string, unknown>;
  entries?: Array<Record<string, unknown>>;
  nextMutateError?: { code: string; message: string } | null;
}) {
  const actorId = "agent_11111111111111111111111111111111";
  const workerId = "agent_22222222222222222222222222222222";
  const projectId = "project_44444444444444444444444444444444";
  const taskId = "task_55555555555555555555555555555555";

  let task: Record<string, unknown> = {
    id: taskId,
    project_id: projectId,
    title: "Polish verification workflow",
    description: "Ensure web verification supports accept and rework.",
    acceptance_criteria: "Strict CLI decoding for accept and rework.",
    status: "completed",
    priority: 2,
    importance: 2,
    assignee_id: workerId,
    revision: 5,
    spec_generation: 2,
    result_generation: 1,
    result: {
      run_id: "run_11111111111111111111111111111111",
      spec_generation: 2,
      summary: "Initial implementation complete.",
      evidence: ["npm test passed"],
    },
    created_at: 1797500000,
    updated_at: 1797500100,
    ...(initialState?.task ?? {}),
  };
  const entries: Array<Record<string, unknown>> = [...(initialState?.entries ?? [])];
  const mutations: Array<{ mutation: Record<string, unknown>; operationId?: string; draftKey?: string }> = [];
  let nextMutateError = initialState?.nextMutateError ?? null;

  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    actor: {
      id: actorId,
      name: "Verifier",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
      raw: {},
    },
    availableCommands: ["task", "discussion"],
    unresolvedCount: 0,
  };

  const jsonResponse = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (url.endsWith("/api/connection")) {
      return jsonResponse(200, { ok: true, snapshot });
    }
    if (url.endsWith("/api/discover-cli")) {
      return jsonResponse(200, { ok: true, candidates: [], recommended: null });
    }
    if (url.endsWith("/api/proposals")) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/saved-filters")) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/chat/conversations")) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/chat/providers")) {
      return jsonResponse(200, { ok: true, providers: [] });
    }
    if (url.endsWith("/api/subscriptions")) {
      return jsonResponse(200, { ok: true });
    }
    if (url.includes("/api/drafts")) {
      return jsonResponse(200, { ok: true, draft: null });
    }
    if (url.endsWith("/api/query")) {
      const kind = String(parsedBody.kind ?? "");
      switch (kind) {
        case "agents":
          return jsonResponse(200, {
            ok: true,
            response: {
              data: [
                { id: actorId, name: "Verifier", founder: true, active: true, mode: "manual" },
                { id: workerId, name: "Worker", founder: false, active: true, mode: "ai" },
              ],
              operation_id: null,
              warnings: [],
            },
          });
        case "projects":
          return jsonResponse(200, {
            ok: true,
            response: {
              data: [{ id: projectId, name: "Foundation MVP", owner_id: actorId, delegates: [actorId] }],
              operation_id: null,
              warnings: [],
            },
          });
        case "tasks":
          return jsonResponse(200, {
            ok: true,
            response: { data: { items: [task] }, operation_id: null, warnings: [] },
          });
        case "taskSummary":
          return jsonResponse(200, {
            ok: true,
            response: {
              data: {
                todo: task.status === "todo" ? 1 : 0,
                awaiting_verification: task.status === "completed" ? 1 : 0,
                done: task.status === "done" ? 1 : 0,
              },
              operation_id: null,
              warnings: [],
            },
          });
        case "task":
          return jsonResponse(200, {
            ok: true,
            response: { data: task, operation_id: null, warnings: [] },
          });
        case "discussion":
          return jsonResponse(200, {
            ok: true,
            response: { data: { items: [...entries] }, operation_id: null, warnings: [] },
          });
        case "runs":
        case "taskHistory":
        case "taskOccurrences":
        case "mentions":
        case "rooms":
        case "files":
        case "publications":
        case "inbox":
          return jsonResponse(200, {
            ok: true,
            response: { data: { items: [] }, operation_id: null, warnings: [] },
          });
        case "taskRecurrence":
          return jsonResponse(200, {
            ok: true,
            response: { data: { configured: false }, operation_id: null, warnings: [] },
          });
        case "work":
        case "status":
          return jsonResponse(200, {
            ok: true,
            response: { data: {}, operation_id: null, warnings: [] },
          });
        default:
          return jsonResponse(200, {
            ok: true,
            response: { data: {}, operation_id: null, warnings: [] },
          });
      }
    }
    if (url.endsWith("/api/mutate")) {
      const mutation = parsedBody.mutation as Record<string, unknown>;
      mutations.push({
        mutation,
        operationId: parsedBody.operationId as string | undefined,
        draftKey: parsedBody.draftKey as string | undefined,
      });
      if (nextMutateError) {
        const err = nextMutateError;
        nextMutateError = null;
        return jsonResponse(400, {
          ok: false,
          error: { code: err.code, message: err.message, retryable: false },
          proposal: { id: "ui_failed", state: "rejected", failure: err },
          snapshot,
        });
      }
      const body = (mutation.body ?? {}) as Record<string, unknown>;
      if (mutation.kind === "taskChange" && body.kind === "verify") {
        if (body.decision === "rework") {
          entries.unshift({
            id: `comment_${entries.length + 1}`,
            task_id: taskId,
            kind: "comment",
            author_id: actorId,
            body: `Verification of result ${body.result_generation}, rework: ${body.reason} @{${workerId}}`,
            review: {
              spec_generation: body.spec_generation,
              result_generation: body.result_generation,
              decision: "rework",
            },
            revision: 1,
            created_at: 1797500200,
          });
          task = {
            ...task,
            status: "todo",
            spec_generation: Number(task.spec_generation) + 1,
            revision: Number(task.revision) + 2,
            updated_at: 1797500200,
          };
        } else if (body.decision === "accept") {
          task = {
            ...task,
            status: "done",
            verification: {
              actor_id: actorId,
              spec_generation: body.spec_generation,
              result_generation: body.result_generation,
              project_epoch: 2,
              at: 1797500400,
              operation_id: "ui_accept",
            },
            revision: Number(task.revision) + 1,
            updated_at: 1797500400,
          };
        }
      }
      return jsonResponse(200, {
        ok: true,
        response: { data: task, operation_id: "ui_ok", warnings: [] },
        proposal: { id: "ui_ok", state: "accepted", result: task },
        snapshot,
      });
    }
    return jsonResponse(200, { ok: true });
  });

  return {
    fetchMock,
    mutations,
    setNextMutateError(err: { code: string; message: string } | null) {
      nextMutateError = err;
    },
    setTask(next: Record<string, unknown>) {
      task = next;
    },
    getTask() {
      return task;
    },
  };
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

  it("submits typed rework and accept verification decisions and surfaces stale/unauthorized errors visibly", async () => {
    const backend = createTaskVerifyMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);

    // Wait for connected tasks workspace and the Review & Verify button
    const verifyBtn = await screen.findByRole("button", { name: /Review & Verify/i });
    fireEvent.click(verifyBtn);

    // Modal shows reviewed Spec v2 and Result v1 plus both decision choices
    const modal = screen.getByText(/Reviewing/i).closest(".modal-panel") as HTMLElement;
    expect(modal).toBeTruthy();
    expect(modal).toHaveTextContent(/Spec v2/i);
    expect(modal).toHaveTextContent(/Result v1/i);

    // Blank reason blocks submission without sending any mutation
    fireEvent.click(within(modal).getByRole("checkbox"));
    fireEvent.click(within(modal).getByRole("button", { name: /Accept result/i }));
    expect(within(modal).getByRole("alert")).toHaveTextContent(/reason is required/i);
    expect(backend.mutations).toHaveLength(0);

    // Select Request rework, enter feedback, and submit
    fireEvent.click(within(modal).getByRole("radio", { name: /Request rework/i }));
    const reasonBox = within(modal).getByLabelText(/Rework feedback \(required\)/i);
    fireEvent.change(reasonBox, {
      target: { value: "Please verify stale conflict handling before acceptance." },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /Request rework/i }));

    await waitFor(() => {
      expect(backend.mutations).toHaveLength(1);
    });
    expect(backend.mutations[0].mutation).toEqual({
      kind: "taskChange",
      target: "task_55555555555555555555555555555555",
      revision: 5,
      body: {
        kind: "verify",
        spec_generation: 2,
        result_generation: 1,
        decision: "rework",
        reason: "Please verify stale conflict handling before acceptance.",
      },
    });
    // Task reopens to todo and rework feedback renders immediately in Activity timeline
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Review & Verify/i })).not.toBeInTheDocument();
    });
    expect(
      await screen.findByText(/Verification of result 1, rework: Please verify stale conflict handling before acceptance\./i),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/^todo$/i).length).toBeGreaterThan(0);

    // Simulate worker delivering Result v2 on Spec v3 and switching back to the task
    backend.setTask({
      ...backend.getTask(),
      status: "completed",
      spec_generation: 3,
      result_generation: 2,
      revision: 8,
      result: {
        run_id: "run_22222222222222222222222222222222",
        spec_generation: 3,
        summary: "Added stale conflict regressions.",
        evidence: ["All tests green"],
      },
    });
    // Trigger task refresh by navigating away and back to Tasks
    fireEvent.click(screen.getByTestId("sidebar-agents"));
    fireEvent.click(screen.getByTestId("sidebar-tasks"));

    const verifyBtn2 = await screen.findByRole("button", { name: /Review & Verify/i });
    fireEvent.click(verifyBtn2);

    const modal2 = screen.getByText(/Reviewing/i).closest(".modal-panel") as HTMLElement;
    expect(modal2).toHaveTextContent(/Spec v3/i);
    expect(modal2).toHaveTextContent(/Result v2/i);

    // First simulate a stale conflict from server: modal stays open with visible error and state unchanged
    backend.setNextMutateError({
      code: "conflict",
      message: "specification or result changed",
    });
    fireEvent.change(within(modal2).getByLabelText(/Verification reason \(required\)/i), {
      target: { value: "Checked result v2 independently." },
    });
    fireEvent.click(within(modal2).getByRole("checkbox"));
    fireEvent.click(within(modal2).getByRole("button", { name: /Accept result/i }));

    await waitFor(() => {
      expect(within(modal2).getByRole("alert")).toHaveTextContent(/specification or result changed/i);
    });
    expect(backend.getTask().status).toBe("completed");

    // Next simulate unauthorized verification: modal stays open with visible error and state unchanged
    backend.setNextMutateError({
      code: "permission-denied",
      message: "actor does not satisfy current verification authority/policy",
    });
    fireEvent.click(within(modal2).getByRole("button", { name: /Accept result/i }));
    await waitFor(() => {
      expect(within(modal2).getByRole("alert")).toHaveTextContent(
        /does not satisfy current verification authority/i,
      );
    });
    expect(backend.getTask().status).toBe("completed");

    // Finally accept result v2 cleanly -> task reaches done
    fireEvent.click(within(modal2).getByRole("button", { name: /Accept result/i }));
    await waitFor(() => {
      expect(backend.mutations).toHaveLength(4);
    });
    expect(backend.mutations[3].mutation).toEqual({
      kind: "taskChange",
      target: "task_55555555555555555555555555555555",
      revision: 8,
      body: {
        kind: "verify",
        spec_generation: 3,
        result_generation: 2,
        decision: "accept",
        reason: "Checked result v2 independently.",
      },
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Review & Verify/i })).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/Accepted by Verifier/i)).toBeInTheDocument();
    expect(screen.getAllByText(/^done$/i).length).toBeGreaterThan(0);
  });
});
