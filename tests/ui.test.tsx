import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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

  it("submits typed task assign with reason, survives reload, and preserves previous assignee on denial", async () => {
    const founderId = "agent_11111111111111111111111111111111";
    const atlasId = "agent_22222222222222222222222222222222";
    const emberId = "agent_33333333333333333333333333333333";
    const projectId = "project_44444444444444444444444444444444";
    const taskId = "task_55555555555555555555555555555555";

    const state = {
      denyNextAssign: false,
      task: {
        id: taskId,
        project_id: projectId,
        title: "Fix task assignment",
        description: "Submit typed assign action.",
        acceptance_criteria: "Assert kind assign, agent_id, reason.",
        status: "todo",
        priority: 2,
        assignee_id: atlasId,
        revision: 4,
        spec_generation: 2,
        result_generation: 0,
        created_at: 1700000000,
        updated_at: 1700000100,
      },
      mutatePayloads: [] as Array<{ mutation: Record<string, unknown> }>,
    };

    const snapshot = {
      connected: true,
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "/tmp/agent.json" },
      actor: {
        raw: {},
        id: founderId,
        name: "Mira",
        mode: "manual",
        revision: 1,
        founder: true,
        active: true,
      },
      availableCommands: ["task show", "task change"],
      unresolvedCount: 0,
    };

    const agents = [
      { id: founderId, name: "Mira", mode: "manual", founder: true, active: true },
      { id: atlasId, name: "Atlas", mode: "ai", founder: false, active: true },
      { id: emberId, name: "Ember", mode: "ai", founder: false, active: true },
    ];
    const projects = [{ id: projectId, name: "Foundation MVP", owner_id: founderId, delegates: [atlasId] }];

    vi.stubGlobal(
      "WebSocket",
      class {
        close() {}
      },
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        const jsonRes = (status: number, payload: unknown) => ({
          ok: status >= 200 && status < 300,
          status,
          json: async () => payload,
        });

        if (url === "/api/connection") return jsonRes(200, { ok: true, snapshot });
        if (url === "/api/subscriptions") return jsonRes(200, { ok: true });
        if (url === "/api/proposals") return jsonRes(200, { ok: true, items: [] });
        if (url === "/api/saved-filters") return jsonRes(200, { ok: true, items: [] });
        if (url === "/api/chats") return jsonRes(200, { ok: true, items: [] });
        if (url === "/api/chat/providers") return jsonRes(200, { ok: true, providers: [] });
        if (url.startsWith("/api/drafts")) return jsonRes(200, { ok: true, draft: null });

        if (url === "/api/query") {
          switch (body.kind) {
            case "agents":
              return jsonRes(200, { ok: true, response: { data: { items: agents }, warnings: [] } });
            case "projects":
              return jsonRes(200, { ok: true, response: { data: { items: projects }, warnings: [] } });
            case "tasks":
              return jsonRes(200, { ok: true, response: { data: { items: [{ ...state.task }] }, warnings: [] } });
            case "task":
              return jsonRes(200, { ok: true, response: { data: { ...state.task }, warnings: [] } });
            case "taskSummary":
              return jsonRes(200, { ok: true, response: { data: { todo: 1 }, warnings: [] } });
            default:
              return jsonRes(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
          }
        }

        if (url === "/api/mutate") {
          state.mutatePayloads.push(body);
          if (state.denyNextAssign) {
            return jsonRes(400, {
              ok: false,
              error: {
                code: "permission-denied",
                message: "Founder or a current delegate of this project is required",
                retryable: false,
              },
              snapshot,
            });
          }
          const mBody = body.mutation.body as Record<string, unknown>;
          state.task = {
            ...state.task,
            assignee_id: String(mBody.agent_id),
            revision: state.task.revision + 1,
            spec_generation: state.task.spec_generation + 1,
          };
          return jsonRes(200, {
            ok: true,
            response: { data: { ...state.task }, warnings: [] },
            proposal: { id: "ui_assign_1", result: { ...state.task } },
            snapshot,
          });
        }

        return jsonRes(200, { ok: true });
      }),
    );

    const firstRender = render(<App />);

    // Wait for Tasks workspace to render the task and its initial assignee (Atlas)
    const assignBtn = await screen.findByRole("button", { name: /^Assign$/i });
    expect(screen.getByTitle(`Open agent: ${atlasId}`)).toHaveTextContent("Atlas");

    // Open Assign modal and verify blank/whitespace reason is blocked before submitting
    fireEvent.click(assignBtn);
    const modal = document.querySelector(".modal-panel") as HTMLElement;
    expect(modal).not.toBeNull();
    const assigneeSelect = within(modal).getByLabelText(/Assignee/i) as HTMLSelectElement;
    const reasonInput = within(modal).getByLabelText(/Non-secret reason/i) as HTMLInputElement;
    expect(assigneeSelect.value).toBe(atlasId);

    fireEvent.change(assigneeSelect, { target: { value: emberId } });
    fireEvent.change(reasonInput, { target: { value: "   " } });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));

    expect(await within(modal).findByText(/reason is required/i)).toBeInTheDocument();
    expect(state.mutatePayloads).toHaveLength(0);

    // Submit valid reason and verify exact typed CLI mutation payload
    fireEvent.change(reasonInput, { target: { value: "  Hand off task to Ember  " } });
    fireEvent.click(within(modal).getByRole("button", { name: /^Publish$/i }));

    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(state.mutatePayloads).toHaveLength(1);
    const sentMutation = state.mutatePayloads[0].mutation as {
      kind: string;
      target: string;
      revision: number;
      body: Record<string, unknown>;
    };
    expect(sentMutation).toEqual({
      kind: "taskChange",
      target: taskId,
      revision: 4,
      body: {
        kind: "assign",
        agent_id: emberId,
        reason: "Hand off task to Ember",
      },
    });
    expect(Object.keys(sentMutation.body).sort()).toEqual(["agent_id", "kind", "reason"]);
    expect("assignee_id" in sentMutation.body).toBe(false);

    // Updated assignee appears immediately and survives full remount (reload)
    await waitFor(() => {
      expect(screen.getByTitle(`Open agent: ${emberId}`)).toHaveTextContent("Ember");
    });

    firstRender.unmount();
    render(<App />);
    const assignBtnAfterReload = await screen.findByRole("button", { name: /^Assign$/i });
    expect(screen.getByTitle(`Open agent: ${emberId}`)).toHaveTextContent("Ember");

    // Denied attempt displays the error, keeps modal open, and leaves Ember intact
    state.denyNextAssign = true;
    fireEvent.click(assignBtnAfterReload);
    const deniedModal = document.querySelector(".modal-panel") as HTMLElement;
    expect(deniedModal).not.toBeNull();
    fireEvent.change(within(deniedModal).getByLabelText(/Assignee/i), {
      target: { value: founderId },
    });
    fireEvent.change(within(deniedModal).getByLabelText(/Non-secret reason/i), {
      target: { value: "Try unauthorized reassignment" },
    });
    fireEvent.click(within(deniedModal).getByRole("button", { name: /^Publish$/i }));

    expect(
      await within(deniedModal).findByText(
        /Founder or a current delegate of this project is required/i,
      ),
    ).toBeInTheDocument();
    expect(document.querySelector(".modal-panel")).not.toBeNull();
    expect(state.task.assignee_id).toBe(emberId);
    expect(screen.getByTitle(`Open agent: ${emberId}`)).toHaveTextContent("Ember");
  });
});
