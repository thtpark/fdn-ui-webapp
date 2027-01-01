import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, Mutation } from "@shared/types";
import { App } from "../src/App";

const ACTOR_ID = "agent_11111111111111111111111111111111";
const AUTHOR_ID = "agent_22222222222222222222222222222222";
const PROJECT_ID = "project_44444444444444444444444444444444";
const TASK_ID = "task_55555555555555555555555555555555";
const ENTRY_ID = "comment_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function connectedSnapshot(): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["mention list", "mention acknowledge"],
    unresolvedCount: 0,
    binding: {
      instance_id: "inst_01",
      agent_id: ACTOR_ID,
      device_id: ACTOR_ID,
      generation: 1,
    },
    actor: {
      raw: { id: ACTOR_ID, name: "Founder", mode: "manual", founder: true, active: true, revision: 1 },
      id: ACTOR_ID,
      name: "Founder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
  };
}

interface MutateRequestRecord {
  mutation: Mutation;
  operationId?: string;
}

interface MockBackendOptions {
  initialMentions: JSONObject[];
  onMutate?: (
    req: MutateRequestRecord,
    state: { mentions: JSONObject[]; mutateCalls: MutateRequestRecord[] },
  ) => Promise<{ status: number; body: Record<string, unknown> }> | { status: number; body: Record<string, unknown> };
}

function installMockBackend(options: MockBackendOptions) {
  const snapshot = connectedSnapshot();
  const state = {
    mentions: options.initialMentions.map((m) => ({ ...m })),
    mutateCalls: [] as MutateRequestRecord[],
    queryCalls: [] as Array<{ kind: string; id?: string }>,
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const jsonResp = (status: number, body: Record<string, unknown>) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });

    if (url === "/api/connection") {
      return jsonResp(200, { ok: true, snapshot });
    }
    if (url === "/api/subscriptions") {
      return jsonResp(200, { ok: true });
    }
    if (url === "/api/proposals") {
      return jsonResp(200, { ok: true, items: [] });
    }
    if (url === "/api/saved-filters" || url === "/api/chat/conversations") {
      return jsonResp(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return jsonResp(200, { ok: true, providers: [] });
    }
    if (url === "/api/query") {
      const q = JSON.parse(String(init?.body ?? "{}")) as { kind: string; id?: string };
      state.queryCalls.push(q);
      if (q.kind === "mentions") {
        return jsonResp(200, {
          ok: true,
          response: { data: { items: state.mentions, next_cursor: "" }, warnings: [] },
        });
      }
      if (q.kind === "tasks") {
        return jsonResp(200, {
          ok: true,
          response: {
            data: {
              items: [
                {
                  id: TASK_ID,
                  project_id: PROJECT_ID,
                  title: "Verify mention handling",
                  status: "todo",
                  assignee_id: ACTOR_ID,
                  revision: 1,
                },
              ],
            },
            warnings: [],
          },
        });
      }
      if (q.kind === "task") {
        return jsonResp(200, {
          ok: true,
          response: {
            data: {
              id: TASK_ID,
              project_id: PROJECT_ID,
              title: "Verify mention handling",
              status: "todo",
              assignee_id: ACTOR_ID,
              revision: 1,
            },
            warnings: [],
          },
        });
      }
      if (q.kind === "agents") {
        return jsonResp(200, {
          ok: true,
          response: {
            data: {
              items: [
                { id: ACTOR_ID, name: "Founder", active: true, founder: true, mode: "manual" },
                { id: AUTHOR_ID, name: "Delegate", active: true, founder: false, mode: "ai" },
              ],
            },
            warnings: [],
          },
        });
      }
      if (q.kind === "projects") {
        return jsonResp(200, {
          ok: true,
          response: { data: { items: [{ id: PROJECT_ID, name: "Foundation MVP" }] }, warnings: [] },
        });
      }
      if (q.kind === "taskSummary") {
        return jsonResp(200, {
          ok: true,
          response: { data: { backlog: 0, todo: 1, in_progress: 0, awaiting_verification: 0, done: 0 }, warnings: [] },
        });
      }
      return jsonResp(200, {
        ok: true,
        response: { data: { items: [] }, warnings: [] },
      });
    }
    if (url === "/api/mutate") {
      const req = JSON.parse(String(init?.body ?? "{}")) as MutateRequestRecord;
      state.mutateCalls.push(req);
      if (options.onMutate) {
        const custom = await options.onMutate(req, state);
        return jsonResp(custom.status, custom.body);
      }
      state.mentions = state.mentions.filter(
        (m) => (m.entry_id ?? m.id) !== req.mutation.target,
      );
      return jsonResp(200, {
        ok: true,
        response: {
          data: {
            entry_id: req.mutation.target,
            task_id: TASK_ID,
            generation: req.mutation.body?.generation ?? 1,
            state: req.mutation.body?.state ?? "handled",
          },
          operation_id: req.operationId ?? "ui_mention_default",
          warnings: [],
        },
        proposal: {
          id: req.operationId ?? "ui_mention_default",
          state: "accepted",
          mutation: req.mutation,
          warnings: [],
        },
        snapshot,
      });
    }
    return jsonResp(200, { ok: true });
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  return state;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Mention handling across Activity and Task views", () => {
  it("handles a pending generation 1 mention from Activity view and refreshes both views", async () => {
    const backend = installMockBackend({
      initialMentions: [
        {
          entry_id: ENTRY_ID,
          task_id: TASK_ID,
          generation: 1,
          state: "pending",
        },
      ],
    });

    render(<App />);

    // Wait for initial Tasks Focus view to load pending mention
    expect(await screen.findByText("PENDING MENTIONS (1)")).toBeInTheDocument();

    // Navigate to Library -> Activity
    fireEvent.click(screen.getByTestId("sidebar-library"));
    fireEvent.click(await screen.findByRole("button", { name: /Activity/i }));

    expect(await screen.findByText("Mentions (1)")).toBeInTheDocument();
    expect(screen.getByText("Gen 1")).toBeInTheDocument();
    expect(screen.getByText(ENTRY_ID)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Handle$/i }));

    await waitFor(() => {
      expect(screen.getByText("Mentions (0)")).toBeInTheDocument();
    });
    expect(screen.getByText("No pending mentions.")).toBeInTheDocument();

    expect(backend.mutateCalls).toHaveLength(1);
    expect(backend.mutateCalls[0].mutation).toEqual({
      kind: "mentionAcknowledge",
      target: ENTRY_ID,
      body: { generation: 1, state: "handled" },
    });
    expect(backend.mutateCalls[0].operationId).toMatch(/^ui_mention_/);

    // Returning to Tasks Focus reflects the refreshed zero-pending-mentions state
    fireEvent.click(screen.getByTestId("sidebar-tasks"));
    expect(await screen.findByText("PENDING MENTIONS (0)")).toBeInTheDocument();
  });

  it("handles a pending generation 1 mention from Task Focus view and refreshes both views", async () => {
    const backend = installMockBackend({
      initialMentions: [
        {
          id: "mention_legacy_alias",
          entry_id: ENTRY_ID,
          task_id: TASK_ID,
          generation: 1,
          state: "pending",
        },
      ],
    });

    render(<App />);

    expect(await screen.findByText("PENDING MENTIONS (1)")).toBeInTheDocument();
    expect(screen.getByText("Gen 1")).toBeInTheDocument();
    expect(screen.getByText(ENTRY_ID)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Handle$/i }));

    await waitFor(() => {
      expect(screen.getByText("PENDING MENTIONS (0)")).toBeInTheDocument();
    });
    expect(screen.getByText("No pending mentions.")).toBeInTheDocument();

    expect(backend.mutateCalls).toHaveLength(1);
    expect(backend.mutateCalls[0].mutation).toEqual({
      kind: "mentionAcknowledge",
      target: ENTRY_ID,
      body: { generation: 1, state: "handled" },
    });

    // Activity view also shows refreshed empty mentions
    fireEvent.click(screen.getByTestId("sidebar-library"));
    fireEvent.click(await screen.findByRole("button", { name: /Activity/i }));
    expect(await screen.findByText("Mentions (0)")).toBeInTheDocument();
  });

  it("reports conflict visibly on concurrent body edit in Activity view and leaves generation 2 pending", async () => {
    const snapshot = connectedSnapshot();
    const backend = installMockBackend({
      initialMentions: [
        {
          entry_id: ENTRY_ID,
          task_id: TASK_ID,
          generation: 1,
          state: "pending",
        },
      ],
      onMutate: (req, state) => {
        if (req.mutation.body?.generation === 1) {
          state.mentions = [
            {
              entry_id: ENTRY_ID,
              task_id: TASK_ID,
              generation: 2,
              state: "pending",
            },
          ];
          return {
            status: 400,
            body: {
              ok: false,
              error: {
                code: "conflict",
                message: "comment assignment, mention or body generation changed",
                retryable: false,
              },
              proposal: { id: req.operationId, state: "rejected", mutation: req.mutation, warnings: [] },
              snapshot,
            },
          };
        }
        state.mentions = [];
        return {
          status: 200,
          body: {
            ok: true,
            response: {
              data: {
                entry_id: ENTRY_ID,
                task_id: TASK_ID,
                generation: 2,
                state: "handled",
              },
              operation_id: req.operationId,
              warnings: [],
            },
            proposal: { id: req.operationId, state: "accepted", mutation: req.mutation, warnings: [] },
            snapshot,
          },
        };
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByTestId("sidebar-library"));
    fireEvent.click(await screen.findByRole("button", { name: /Activity/i }));

    expect(await screen.findByText("Mentions (1)")).toBeInTheDocument();
    expect(screen.getByText("Gen 1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Handle$/i }));

    // Conflict visibly reported and mentions refreshed to generation 2 pending
    await waitFor(() => {
      expect(screen.getByText("Gen 2")).toBeInTheDocument();
    });
    const alerts = screen.getAllByRole("alert");
    expect(alerts.length).toBeGreaterThanOrEqual(1);
    expect(
      alerts.some((el) =>
        /Conflict handling mention/i.test(el.textContent ?? "") &&
        /comment assignment, mention or body generation changed/i.test(el.textContent ?? ""),
      ),
    ).toBe(true);
    expect(screen.getByText("Mentions (1)")).toBeInTheDocument();

    // Acknowledging the refreshed generation 2 mention submits generation 2 and clears the alert
    fireEvent.click(screen.getByRole("button", { name: /^Handle$/i }));
    await waitFor(() => {
      expect(screen.getByText("Mentions (0)")).toBeInTheDocument();
    });
    expect(backend.mutateCalls).toHaveLength(2);
    expect(backend.mutateCalls[0].mutation.body).toEqual({ generation: 1, state: "handled" });
    expect(backend.mutateCalls[1].mutation.body).toEqual({ generation: 2, state: "handled" });
    expect(backend.mutateCalls[1].operationId).not.toBe(backend.mutateCalls[0].operationId);
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });

  it("reports conflict visibly on concurrent body edit in Task Focus view and leaves generation 2 pending", async () => {
    const snapshot = connectedSnapshot();
    const backend = installMockBackend({
      initialMentions: [
        {
          entry_id: ENTRY_ID,
          task_id: TASK_ID,
          generation: 1,
          state: "pending",
        },
      ],
      onMutate: (req, state) => {
        state.mentions = [
          {
            entry_id: ENTRY_ID,
            task_id: TASK_ID,
            generation: 2,
            state: "pending",
          },
        ];
        return {
          status: 400,
          body: {
            ok: false,
            error: {
              code: "conflict",
              message: "comment assignment, mention or body generation changed",
              retryable: false,
            },
            proposal: { id: req.operationId, state: "rejected", mutation: req.mutation, warnings: [] },
            snapshot,
          },
        };
      },
    });

    render(<App />);

    expect(await screen.findByText("PENDING MENTIONS (1)")).toBeInTheDocument();
    expect(screen.getByText("Gen 1")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Handle$/i }));

    await waitFor(() => {
      expect(screen.getByText("Gen 2")).toBeInTheDocument();
    });
    expect(screen.getByText("PENDING MENTIONS (1)")).toBeInTheDocument();
    const alerts = screen.getAllByRole("alert");
    expect(
      alerts.some(
        (el) =>
          /Conflict handling mention/i.test(el.textContent ?? "") &&
          /comment assignment, mention or body generation changed/i.test(el.textContent ?? ""),
      ),
    ).toBe(true);
    expect(backend.mutateCalls).toHaveLength(1);
    expect(backend.mutateCalls[0].mutation).toEqual({
      kind: "mentionAcknowledge",
      target: ENTRY_ID,
      body: { generation: 1, state: "handled" },
    });
    // Also refreshed task discussion after the conflict
    expect(
      backend.queryCalls.some((q) => q.kind === "discussion" && q.id === TASK_ID),
    ).toBe(true);
  });

  it("prevents duplicate double-click submissions and reuses operationId on uncertain retryable failure", async () => {
    const snapshot = connectedSnapshot();
    let releaseFirst!: () => void;
    let callCount = 0;

    const backend = installMockBackend({
      initialMentions: [
        {
          entry_id: ENTRY_ID,
          task_id: TASK_ID,
          generation: 1,
          state: "pending",
        },
      ],
      onMutate: async (req, state) => {
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return {
            status: 400,
            body: {
              ok: false,
              error: {
                code: "unavailable",
                message: "CLI command timed out. Preserve any operation proposal for reconciliation.",
                retryable: true,
              },
              proposal: { id: req.operationId, state: "uncertain", mutation: req.mutation, warnings: [] },
              snapshot,
            },
          };
        }
        state.mentions = [];
        return {
          status: 200,
          body: {
            ok: true,
            response: {
              data: { entry_id: ENTRY_ID, task_id: TASK_ID, generation: 1, state: "handled" },
              operation_id: req.operationId,
              warnings: [],
            },
            proposal: { id: req.operationId, state: "accepted", mutation: req.mutation, warnings: [] },
            snapshot,
          },
        };
      },
    });

    render(<App />);
    expect(await screen.findByText("PENDING MENTIONS (1)")).toBeInTheDocument();

    const handleBtn = screen.getByRole("button", { name: /^Handle$/i });
    fireEvent.click(handleBtn);
    fireEvent.click(handleBtn);

    await waitFor(() => {
      expect(backend.mutateCalls).toHaveLength(1);
    });

    await act(async () => {
      releaseFirst();
    });

    await waitFor(() => {
      expect(screen.getAllByRole("alert").length).toBeGreaterThanOrEqual(1);
    });

    // Retry reuses the exact same operationId for idempotent replay
    fireEvent.click(screen.getByRole("button", { name: /^Handle$/i }));
    await waitFor(() => {
      expect(screen.getByText("PENDING MENTIONS (0)")).toBeInTheDocument();
    });

    expect(backend.mutateCalls).toHaveLength(2);
    expect(backend.mutateCalls[1].operationId).toBe(backend.mutateCalls[0].operationId);
    expect(backend.mutateCalls[1].mutation).toEqual(backend.mutateCalls[0].mutation);
  });

  it("disables Handle when mention lacks a valid displayed generation", async () => {
    installMockBackend({
      initialMentions: [
        {
          entry_id: ENTRY_ID,
          task_id: TASK_ID,
          state: "pending",
        },
      ],
    });

    render(<App />);
    expect(await screen.findByText("PENDING MENTIONS (1)")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Handle$/i })).toBeDisabled();
  });
});
