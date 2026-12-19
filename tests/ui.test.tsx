import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKey } from "../shared/commands";
import { App } from "../src/App";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const DELEGATE_ID = "agent_22222222222222222222222222222222";
const WORKER_ID = "agent_33333333333333333333333333333333";
const PROJECT_ALPHA_ID = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PROJECT_BETA_ID = "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function buildConnectedSnapshot(opts?: { id?: string; name?: string; founder?: boolean }) {
  const id = opts?.id ?? FOUNDER_ID;
  const name = opts?.name ?? "SimFounder";
  const founder = opts?.founder ?? true;
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "/tmp/agent.json" },
    binding: {
      instance_id: "inst_test",
      agent_id: id,
      device_id: "device_test",
      generation: 1,
    },
    actor: {
      raw: { id, name, founder, active: true, mode: "manual" },
      id,
      name,
      mode: "manual" as const,
      revision: 1,
      founder,
      active: true,
    },
    availableCommands: ["announcement", "project", "agent", "task", "message"],
    unresolvedCount: 0,
  };
}

function setupConnectedHarness(opts: {
  actor?: { id?: string; name?: string; founder?: boolean };
  onAudienceQuery: (
    query: { kind: string; scope?: string; project?: string },
    init?: RequestInit,
  ) => Promise<ReturnType<typeof makeResponse>>;
  onMutate?: (payload: {
    mutation: { kind: string; body?: Record<string, unknown> };
    operationId?: string;
  }) => Promise<ReturnType<typeof makeResponse>>;
}) {
  const snapshot = buildConnectedSnapshot(opts.actor);
  const projects = [
    {
      id: PROJECT_ALPHA_ID,
      name: "Alpha Project",
      description: "First test project",
      owner_id: FOUNDER_ID,
      delegates: [DELEGATE_ID],
      revision: 2,
      epoch: 2,
      archived: false,
    },
    {
      id: PROJECT_BETA_ID,
      name: "Beta Project",
      description: "Second test project",
      owner_id: FOUNDER_ID,
      delegates: [],
      revision: 5,
      epoch: 5,
      archived: false,
    },
  ];
  const agents = [
    { id: FOUNDER_ID, name: "SimFounder", founder: true, active: true, mode: "manual" },
    { id: DELEGATE_ID, name: "SimDelegate", founder: false, active: true, mode: "ai" },
    { id: WORKER_ID, name: "SimWorker", founder: false, active: true, mode: "ai" },
  ];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/connection") {
      return makeResponse(200, { ok: true, snapshot });
    }
    if (url === "/api/subscriptions") {
      return makeResponse(200, { ok: true });
    }
    if (url === "/api/proposals") {
      return makeResponse(200, { ok: true, items: [] });
    }
    if (url === "/api/saved-filters") {
      return makeResponse(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/conversations") {
      return makeResponse(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return makeResponse(200, { ok: true, providers: [] });
    }
    if (url === "/api/query") {
      const q = JSON.parse(String(init?.body ?? "{}")) as {
        kind: string;
        scope?: string;
        project?: string;
      };
      if (q.kind === "announcementAudience") {
        return opts.onAudienceQuery(q, init);
      }
      if (q.kind === "projects") {
        return makeResponse(200, { ok: true, response: { data: { items: projects }, warnings: [] } });
      }
      if (q.kind === "agents") {
        return makeResponse(200, { ok: true, response: { data: { items: agents }, warnings: [] } });
      }
      if (q.kind === "taskSummary") {
        return makeResponse(200, { ok: true, response: { data: {}, warnings: [] } });
      }
      return makeResponse(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
    }
    if (url === "/api/mutate") {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        mutation: { kind: string; body?: Record<string, unknown> };
        operationId?: string;
      };
      if (opts.onMutate) {
        return opts.onMutate(payload);
      }
      return makeResponse(200, {
        ok: true,
        response: { data: { ok: true }, warnings: [] },
        proposal: {
          id: payload.operationId ?? "ui_test_op",
          state: "accepted",
          result: { ok: true },
          warnings: [],
        },
        snapshot,
      });
    }
    return makeResponse(200, { ok: true });
  });

  const wsInstances: Array<{
    onmessage: ((ev: { data: string }) => void) | null;
    close: () => void;
  }> = [];
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "WebSocket",
    class {
      onmessage: ((ev: { data: string }) => void) | null = null;
      onopen: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        wsInstances.push(this);
      }
      close() {}
    },
  );
  const emitWs = (payload: unknown) => {
    const encoded = JSON.stringify(payload);
    act(() => {
      for (const ws of wsInstances) {
        ws.onmessage?.({ data: encoded });
      }
    });
  };
  return { fetchMock, snapshot, projects, emitWs };
}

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

  it("distinguishes loading, HTTP 403 failure, empty success, and populated success with retry in AnnouncementModal", async () => {
    const requests: Array<Deferred<ReturnType<typeof makeResponse>>> = [];
    setupConnectedHarness({
      onAudienceQuery: () => {
        const d = deferred<ReturnType<typeof makeResponse>>();
        requests.push(d);
        return d.promise;
      },
    });

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: /Manage projects/i }));
    const announceBtn = await screen.findByRole("button", { name: /Announce to project/i });
    fireEvent.click(announceBtn);

    // 1. Loading state: never shown as reviewed or empty; sending disabled
    const card = await screen.findByTestId("announcement-audience-card");
    expect(card).toHaveAttribute("data-preview-status", "loading");
    expect(within(card).getByText("Audience preview")).toBeInTheDocument();
    expect(within(card).getByRole("status")).toHaveTextContent(/Loading audience preview/i);
    expect(within(card).queryByText(/Reviewed Audience/i)).not.toBeInTheDocument();
    expect(within(card).queryByText(/No active recipients resolved/i)).not.toBeInTheDocument();
    expect(within(card).queryByText(/Epoch 0/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();
    expect(requests).toHaveLength(1);

    // 2. HTTP 403 failure: shows error alert and Retry preview, never looks like reviewed zero audience
    requests[0].resolve(
      makeResponse(403, {
        ok: false,
        error: {
          code: "permission-denied",
          message: "operation is outside the local identity proxy capabilities",
          retryable: false,
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    const alert = within(card).getByRole("alert");
    expect(alert).toHaveTextContent(/HTTP 403/i);
    expect(alert).toHaveTextContent(/operation is outside the local identity proxy capabilities/i);
    expect(within(card).getByText("Audience preview failed")).toBeInTheDocument();
    expect(within(card).queryByText(/Reviewed Audience/i)).not.toBeInTheDocument();
    expect(within(card).queryByText(/No active recipients resolved/i)).not.toBeInTheDocument();
    expect(within(card).queryByText(/Epoch 0/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // 3. Retry -> loading -> empty success (reviewed 0 recipients, sending still disabled)
    const retryBtn = within(card).getByRole("button", { name: /Retry preview/i });
    expect(retryBtn).toBeEnabled();
    fireEvent.click(retryBtn);

    expect(card).toHaveAttribute("data-preview-status", "loading");
    expect(within(card).queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();
    expect(requests).toHaveLength(2);

    requests[1].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 2,
            recipients: [],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "empty"));
    expect(within(card).getByText("Reviewed Audience (Epoch 2)")).toBeInTheDocument();
    expect(within(card).getByText("No active recipients resolved.")).toBeInTheDocument();
    expect(within(card).queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // 4. Refresh -> populated success (enables sending)
    fireEvent.click(within(card).getByRole("button", { name: /Refresh audience/i }));
    expect(card).toHaveAttribute("data-preview-status", "loading");
    expect(requests).toHaveLength(3);

    requests[2].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 2,
            recipients: [
              { agent_id: DELEGATE_ID, name: "SimDelegate" },
              { agent_id: WORKER_ID, name: "SimWorker" },
            ],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("Reviewed Audience (Epoch 2)")).toBeInTheDocument();
    expect(within(card).getByText("SimDelegate")).toBeInTheDocument();
    expect(within(card).getByText("SimWorker")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send to 2 recipients/i })).toBeEnabled();
  }, 15_000);

  it("clears previous recipients on retry failure, project switch, and out-of-order stale responses, and sends exact epoch/recipients once", async () => {
    const queryLog: Array<{
      query: { scope?: string; project?: string };
      d: Deferred<ReturnType<typeof makeResponse>>;
    }> = [];
    const sendMutations: Array<Record<string, unknown>> = [];
    const sendDeferred = deferred<ReturnType<typeof makeResponse>>();
    const snapshot = buildConnectedSnapshot();

    setupConnectedHarness({
      onAudienceQuery: (query) => {
        const d = deferred<ReturnType<typeof makeResponse>>();
        queryLog.push({ query, d });
        return d.promise;
      },
      onMutate: async (payload) => {
        if (payload.mutation.kind === "announcementSend") {
          sendMutations.push(payload.mutation.body ?? {});
          return sendDeferred.promise;
        }
        return makeResponse(200, {
          ok: true,
          response: { data: { ok: true }, warnings: [] },
          proposal: { id: "ui_other", state: "accepted", result: { ok: true }, warnings: [] },
          snapshot,
        });
      },
    });

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: /Manage projects/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Announce to project/i }));

    const card = await screen.findByTestId("announcement-audience-card");
    expect(queryLog).toHaveLength(1);
    expect(queryLog[0].query).toEqual({
      kind: "announcementAudience",
      scope: "project",
      project: PROJECT_ALPHA_ID,
    });

    // Alpha succeeds populated
    queryLog[0].d.resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 2,
            recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("SimDelegate")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send to 1 recipient$/i })).toBeEnabled();

    // Retry on Alpha fails with 403 -> drops SimDelegate immediately and never reuses it
    fireEvent.click(within(card).getByRole("button", { name: /Refresh audience/i }));
    expect(card).toHaveAttribute("data-preview-status", "loading");
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    queryLog[1].d.resolve(
      makeResponse(403, {
        ok: false,
        error: {
          code: "permission-denied",
          message: "project announcements require current authority for that active project",
          retryable: false,
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();
    expect(within(card).queryByText(/Reviewed Audience/i)).not.toBeInTheDocument();
    expect(within(card).getByRole("alert")).toHaveTextContent(/HTTP 403/i);
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // Retry on Alpha leaves request #2 slow/pending, then switch project to Beta
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    expect(queryLog).toHaveLength(3);
    expect(queryLog[2].query.project).toBe(PROJECT_ALPHA_ID);

    const projectSelect = screen.getByLabelText("Project");
    fireEvent.change(projectSelect, { target: { value: PROJECT_BETA_ID } });

    expect(card).toHaveAttribute("data-preview-status", "loading");
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();
    expect(queryLog).toHaveLength(4);
    expect(queryLog[3].query).toEqual({
      kind: "announcementAudience",
      scope: "project",
      project: PROJECT_BETA_ID,
    });

    // Beta fails with 403 first
    queryLog[3].d.resolve(
      makeResponse(403, {
        ok: false,
        error: {
          code: "permission-denied",
          message: "project announcements require current authority for that active project",
          retryable: false,
        },
      }),
    );
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));

    // Late out-of-order Alpha response (#2) resolves AFTER Beta failed -> MUST be ignored!
    queryLog[2].d.resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 2,
            recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
          },
          warnings: [],
        },
      }),
    );
    await Promise.resolve();
    expect(card).toHaveAttribute("data-preview-status", "error");
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();
    expect(within(card).queryByText(/Reviewed Audience/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // Retry Beta -> succeeds populated with Beta's epoch (5) and recipient (SimWorker)
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    expect(queryLog).toHaveLength(5);
    expect(queryLog[4].query.project).toBe(PROJECT_BETA_ID);

    queryLog[4].d.resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_BETA_ID,
            project_epoch: 5,
            recipients: [{ agent_id: WORKER_ID, name: "SimWorker" }],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("Reviewed Audience (Epoch 5)")).toBeInTheDocument();
    expect(within(card).getByText("SimWorker")).toBeInTheDocument();
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();

    // Fill title/body and double-click Send rapidly -> must send exact Beta epoch & recipients ONCE
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Beta Rollout" } });
    fireEvent.change(screen.getByLabelText("Body (Markdown)"), {
      target: { value: "Confirm Beta readiness." },
    });

    const sendBtn = screen.getByRole("button", { name: /Send to 1 recipient$/i });
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);

    expect(sendMutations).toHaveLength(1);
    expect(sendMutations[0]).toEqual({
      scope: "project",
      project_id: PROJECT_BETA_ID,
      project_epoch: 5,
      kind: "request",
      title: "Beta Rollout",
      body: "Confirm Beta readiness.",
      recipient_ids: [WORKER_ID],
      attachment_ids: [],
    });

    sendDeferred.resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            id: "announcement_1",
            scope: "project",
            project_id: PROJECT_BETA_ID,
            kind: "request",
            created_at: 1797620600,
            deliveries: [{ agent_id: WORKER_ID, message_id: "message_1" }],
          },
          warnings: [],
        },
        proposal: {
          id: "ui_ann_send_1",
          state: "accepted",
          result: { id: "announcement_1" },
          warnings: [],
        },
        snapshot,
      }),
    );

    await waitFor(() => {
      expect(screen.queryByTestId("announcement-audience-card")).not.toBeInTheDocument();
    });
    expect(sendMutations).toHaveLength(1);
  }, 15_000);

  it("does not reuse recipients when closing and reopening on another project and invalidates stale preview on send conflict", async () => {
    let audienceCall = 0;
    const sendPayloads: Array<Record<string, unknown>> = [];
    const snapshot = buildConnectedSnapshot();

    setupConnectedHarness({
      onAudienceQuery: async (query) => {
        audienceCall += 1;
        if (query.scope === "project" && query.project === PROJECT_ALPHA_ID) {
          return makeResponse(200, {
            ok: true,
            response: {
              data: {
                actor_id: FOUNDER_ID,
                scope: "project",
                project_id: PROJECT_ALPHA_ID,
                project_epoch: 2,
                recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
              },
              warnings: [],
            },
          });
        }
        if (query.scope === "project" && query.project === PROJECT_BETA_ID) {
          return makeResponse(200, {
            ok: true,
            response: {
              data: {
                actor_id: FOUNDER_ID,
                scope: "project",
                project_id: PROJECT_BETA_ID,
                project_epoch: 5,
                recipients: [],
              },
              warnings: [],
            },
          });
        }
        // Global scope: first call has 2 recipients, second call after conflict has 1 recipient
        return makeResponse(200, {
          ok: true,
          response: {
            data: {
              actor_id: FOUNDER_ID,
              scope: "global",
              project_id: "",
              project_epoch: 0,
              recipients:
                audienceCall === 3
                  ? [
                      { agent_id: DELEGATE_ID, name: "SimDelegate" },
                      { agent_id: WORKER_ID, name: "SimWorker" },
                    ]
                  : [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
            },
            warnings: [],
          },
        });
      },
      onMutate: async (payload) => {
        if (payload.mutation.kind === "announcementSend") {
          sendPayloads.push(payload.mutation.body ?? {});
          if (sendPayloads.length === 1) {
            return makeResponse(400, {
              ok: false,
              error: {
                code: "conflict",
                message:
                  "announcement audience or project epoch changed; review the current recipients before a new proposal",
                retryable: false,
              },
            });
          }
          return makeResponse(200, {
            ok: true,
            response: {
              data: {
                id: "announcement_global_1",
                scope: "global",
                kind: "notice",
                created_at: 1797620700,
                deliveries: [{ agent_id: DELEGATE_ID, message_id: "message_g1" }],
              },
              warnings: [],
            },
            proposal: {
              id: "ui_ann_global_1",
              state: "accepted",
              result: { id: "announcement_global_1" },
              warnings: [],
            },
            snapshot,
          });
        }
        return makeResponse(200, {
          ok: true,
          response: { data: { ok: true }, warnings: [] },
          proposal: { id: "ui_other", state: "accepted", result: { ok: true }, warnings: [] },
          snapshot,
        });
      },
    });

    render(<App />);

    // Open Alpha project modal -> populated
    fireEvent.click(await screen.findByRole("button", { name: /Manage projects/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Announce to project/i }));
    let card = await screen.findByTestId("announcement-audience-card");
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("SimDelegate")).toBeInTheDocument();

    // Close Alpha modal, switch to Beta in Projects sidebar, open Beta modal -> empty, zero Alpha recipients
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByText("Beta Project"));
    fireEvent.click(await screen.findByRole("button", { name: /Announce to project/i }));
    card = await screen.findByTestId("announcement-audience-card");
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "empty"));
    expect(within(card).getByText("Reviewed Audience (Epoch 5)")).toBeInTheDocument();
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Open Global announcement from Agents view -> conflict invalidates stale preview -> retry -> send once
    fireEvent.click(screen.getByTestId("sidebar-agents"));
    fireEvent.click(await screen.findByRole("button", { name: /^Announce$/i }));
    card = await screen.findByTestId("announcement-audience-card");
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("Reviewed Audience (Global)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Informational notice" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Global Maintenance" } });
    fireEvent.change(screen.getByLabelText("Body (Markdown)"), {
      target: { value: "Read-only maintenance window." },
    });

    fireEvent.click(screen.getByRole("button", { name: /Send to 2 recipients/i }));

    // Conflict invalidates reviewed state immediately; Send disabled until retry
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(
      /announcement audience or project epoch changed/i,
    );
    expect(within(card).queryByText("SimWorker")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // Retry refreshes global audience -> now 1 recipient -> send succeeds with epoch 0
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("SimDelegate")).toBeInTheDocument();
    expect(within(card).queryByText("SimWorker")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Send to 1 recipient$/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("announcement-audience-card")).not.toBeInTheDocument();
    });

    expect(sendPayloads).toHaveLength(2);
    expect(sendPayloads[1]).toEqual({
      scope: "global",
      project_id: "",
      project_epoch: 0,
      kind: "notice",
      title: "Global Maintenance",
      body: "Read-only maintenance window.",
      recipient_ids: [DELEGATE_ID],
      attachment_ids: [],
    });
  }, 15_000);

  it("treats malformed or mismatched audience responses as errors instead of empty reviewed audiences", async () => {
    setupConnectedHarness({
      onAudienceQuery: async () =>
        makeResponse(200, {
          ok: true,
          response: {
            data: {
              actor_id: FOUNDER_ID,
              scope: "project",
              project_id: PROJECT_ALPHA_ID,
              project_epoch: 0,
              recipients: [],
            },
            warnings: [],
          },
        }),
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /Manage projects/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Announce to project/i }));

    const card = await screen.findByTestId("announcement-audience-card");
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/invalid project epoch/i);
    expect(within(card).queryByText(/Reviewed Audience/i)).not.toBeInTheDocument();
    expect(within(card).queryByText(/No active recipients resolved/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();
  }, 15_000);

  it("allows an active project delegate to preview authorized projects and shows 403 without leaking recipients on unauthorized projects", async () => {
    setupConnectedHarness({
      actor: { id: DELEGATE_ID, name: "SimDelegate", founder: false },
      onAudienceQuery: async (query) => {
        if (query.scope === "project" && query.project === PROJECT_ALPHA_ID) {
          return makeResponse(200, {
            ok: true,
            response: {
              data: {
                actor_id: DELEGATE_ID,
                scope: "project",
                project_id: PROJECT_ALPHA_ID,
                project_epoch: 2,
                recipients: [
                  { agent_id: FOUNDER_ID, name: "SimFounder" },
                  { agent_id: WORKER_ID, name: "SimWorker" },
                ],
              },
              warnings: [],
            },
          });
        }
        return makeResponse(403, {
          ok: false,
          error: {
            code: "permission-denied",
            message: "project announcements require current authority for that active project",
            retryable: false,
          },
        });
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /Manage projects/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Announce to project/i }));

    const card = await screen.findByTestId("announcement-audience-card");
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("SimFounder")).toBeInTheDocument();
    expect(within(card).getByText("SimWorker")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send to 2 recipients/i })).toBeEnabled();

    // Switching to unauthorized Beta project clears old recipients and shows 403
    fireEvent.change(screen.getByLabelText("Project"), { target: { value: PROJECT_BETA_ID } });
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/HTTP 403/i);
    expect(within(card).getByRole("alert")).toHaveTextContent(
      /project announcements require current authority for that active project/i,
    );
    expect(within(card).queryByText("SimFounder")).not.toBeInTheDocument();
    expect(within(card).queryByText("SimWorker")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();
  }, 15_000);

  it("rejects announcement previews for another actor or missing actor and keeps Send disabled until a matching preview succeeds", async () => {
    let callCount = 0;
    setupConnectedHarness({
      onAudienceQuery: async (query) => {
        callCount += 1;
        if (query.scope === "project") {
          if (callCount === 1) {
            // Different actor at current epoch 2 -> must be rejected
            return makeResponse(200, {
              ok: true,
              response: {
                data: {
                  actor_id: DELEGATE_ID,
                  scope: "project",
                  project_id: PROJECT_ALPHA_ID,
                  project_epoch: 2,
                  recipients: [{ agent_id: WORKER_ID, name: "SimWorker" }],
                },
                warnings: [],
              },
            });
          }
          if (callCount === 2) {
            // Missing actor_id -> must be rejected
            return makeResponse(200, {
              ok: true,
              response: {
                data: {
                  scope: "project",
                  project_id: PROJECT_ALPHA_ID,
                  project_epoch: 2,
                  recipients: [{ agent_id: WORKER_ID, name: "SimWorker" }],
                },
                warnings: [],
              },
            });
          }
          return makeResponse(200, {
            ok: true,
            response: {
              data: {
                actor_id: FOUNDER_ID,
                scope: "project",
                project_id: PROJECT_ALPHA_ID,
                project_epoch: 2,
                recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
              },
              warnings: [],
            },
          });
        }
        // Global scope: first response for another actor, second for active binding
        if (callCount === 4) {
          return makeResponse(200, {
            ok: true,
            response: {
              data: {
                actor_id: DELEGATE_ID,
                scope: "global",
                project_id: "",
                project_epoch: 0,
                recipients: [{ agent_id: WORKER_ID, name: "SimWorker" }],
              },
              warnings: [],
            },
          });
        }
        return makeResponse(200, {
          ok: true,
          response: {
            data: {
              actor_id: FOUNDER_ID,
              scope: "global",
              project_id: "",
              project_epoch: 0,
              recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
            },
            warnings: [],
          },
        });
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /Manage projects/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Announce to project/i }));

    let card = await screen.findByTestId("announcement-audience-card");
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/different actor/i);
    expect(within(card).queryByText(/Reviewed Audience/i)).not.toBeInTheDocument();
    expect(within(card).queryByText("SimWorker")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // Retry returns missing actor_id -> still error, Send disabled
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/did not include an actor ID/i);
    expect(within(card).queryByText("SimWorker")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // Retry returns active actor -> populated and Send enabled
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("Reviewed Audience (Epoch 2)")).toBeInTheDocument();
    expect(within(card).getByText("SimDelegate")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send to 1 recipient$/i })).toBeEnabled();

    // Global scope also rejects mismatched actor until a valid retry succeeds
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByTestId("sidebar-agents"));
    fireEvent.click(await screen.findByRole("button", { name: /^Announce$/i }));
    card = await screen.findByTestId("announcement-audience-card");
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/different actor/i);
    expect(within(card).queryByText("SimWorker")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("Reviewed Audience (Global)")).toBeInTheDocument();
    expect(within(card).getByText("SimDelegate")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send to 1 recipient$/i })).toBeEnabled();
  }, 15_000);

  it("rejects previews older than the known project epoch and invalidates reviewed recipients when the epoch advances", async () => {
    const queryLog: Array<Deferred<ReturnType<typeof makeResponse>>> = [];
    const sendPayloads: Array<Record<string, unknown>> = [];
    const harness = setupConnectedHarness({
      onAudienceQuery: () => {
        const d = deferred<ReturnType<typeof makeResponse>>();
        queryLog.push(d);
        return d.promise;
      },
      onMutate: async (payload) => {
        if (payload.mutation.kind === "announcementSend") {
          sendPayloads.push(payload.mutation.body ?? {});
        }
        return makeResponse(200, {
          ok: true,
          response: {
            data: {
              id: "announcement_epoch_4",
              scope: "project",
              project_id: PROJECT_ALPHA_ID,
              kind: "notice",
              created_at: 1797646100,
              deliveries: [{ agent_id: WORKER_ID, message_id: "message_e4" }],
            },
            warnings: [],
          },
          proposal: {
            id: "ui_ann_epoch_4",
            state: "accepted",
            result: { id: "announcement_epoch_4" },
            warnings: [],
          },
          snapshot: harness.snapshot,
        });
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /Manage projects/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Announce to project/i }));

    const card = await screen.findByTestId("announcement-audience-card");
    expect(queryLog).toHaveLength(1);

    // 1. Alpha is already at epoch 2, so an epoch 1 preview must be rejected and Send disabled
    queryLog[0].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 1,
            recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/stale project epoch 1.*2/i);
    expect(within(card).queryByText(/Reviewed Audience/i)).not.toBeInTheDocument();
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // 2. Retry succeeds with current epoch 2 -> reviewed and Send enabled
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    expect(queryLog).toHaveLength(2);
    queryLog[1].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 2,
            recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("Reviewed Audience (Epoch 2)")).toBeInTheDocument();
    expect(within(card).getByText("SimDelegate")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send to 1 recipient$/i })).toBeEnabled();

    // 3. Known project epoch advances to 3 via live projects observation -> immediately invalidates reviewed recipients
    harness.emitWs({
      type: "observation",
      event: {
        type: "snapshot",
        queryKey: queryKey({ kind: "projects" }),
        query: { kind: "projects" },
        response: {
          data: {
            items: harness.projects.map((p) =>
              p.id === PROJECT_ALPHA_ID ? { ...p, epoch: 3, revision: 3 } : p,
            ),
          },
          warnings: [],
        },
      },
    });

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/Project epoch advanced from 2 to 3/i);
    expect(within(card).queryByText(/Reviewed Audience/i)).not.toBeInTheDocument();
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // 4. Retry returning stale epoch 2 is still rejected while known epoch is 3
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    expect(queryLog).toHaveLength(3);
    queryLog[2].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 2,
            recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/stale project epoch 2.*3/i);
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // 5. While retry #4 is in flight, single-project observation advances Alpha to epoch 4;
    // resolving #4 with epoch 3 must be rejected
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    expect(queryLog).toHaveLength(4);
    expect(card).toHaveAttribute("data-preview-status", "loading");

    harness.emitWs({
      type: "observation",
      event: {
        type: "snapshot",
        queryKey: queryKey({ kind: "project", id: PROJECT_ALPHA_ID }),
        query: { kind: "project", id: PROJECT_ALPHA_ID },
        response: {
          data: { ...harness.projects[0], epoch: 4, revision: 4 },
          warnings: [],
        },
      },
    });

    queryLog[3].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 3,
            recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/stale project epoch 3.*4/i);
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // 6. Fresh retry returns epoch 4 with updated recipient -> re-enables Send and sends epoch 4 once
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    expect(queryLog).toHaveLength(5);
    queryLog[4].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 4,
            recipients: [{ agent_id: WORKER_ID, name: "SimWorker" }],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("Reviewed Audience (Epoch 4)")).toBeInTheDocument();
    expect(within(card).getByText("SimWorker")).toBeInTheDocument();
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Informational notice" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Epoch 4 Update" } });
    fireEvent.change(screen.getByLabelText("Body (Markdown)"), {
      target: { value: "Updated audience reviewed at epoch 4." },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send to 1 recipient$/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("announcement-audience-card")).not.toBeInTheDocument();
    });
    expect(sendPayloads).toEqual([
      {
        scope: "project",
        project_id: PROJECT_ALPHA_ID,
        project_epoch: 4,
        kind: "notice",
        title: "Epoch 4 Update",
        body: "Updated audience reviewed at epoch 4.",
        recipient_ids: [WORKER_ID],
        attachment_ids: [],
      },
    ]);
  }, 15_000);

  it("invalidates empty reviewed audiences on epoch advance and re-validates when active binding changes", async () => {
    const queryLog: Array<Deferred<ReturnType<typeof makeResponse>>> = [];
    const harness = setupConnectedHarness({
      onAudienceQuery: () => {
        const d = deferred<ReturnType<typeof makeResponse>>();
        queryLog.push(d);
        return d.promise;
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: /Manage projects/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Announce to project/i }));

    const card = await screen.findByTestId("announcement-audience-card");
    expect(queryLog).toHaveLength(1);

    // 1. Empty reviewed audience at epoch 2
    queryLog[0].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 2,
            recipients: [],
          },
          warnings: [],
        },
      }),
    );

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "empty"));
    expect(within(card).getByText("Reviewed Audience (Epoch 2)")).toBeInTheDocument();
    expect(within(card).getByText("No active recipients resolved.")).toBeInTheDocument();

    // 2. Project epoch advances to 3 -> stale empty preview is invalidated too
    harness.emitWs({
      type: "observation",
      event: {
        type: "snapshot",
        queryKey: queryKey({ kind: "projects" }),
        query: { kind: "projects" },
        response: {
          data: {
            items: harness.projects.map((p) =>
              p.id === PROJECT_ALPHA_ID ? { ...p, epoch: 3, revision: 3 } : p,
            ),
          },
          warnings: [],
        },
      },
    });

    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).queryByText(/Reviewed Audience/i)).not.toBeInTheDocument();
    expect(within(card).queryByText(/No active recipients resolved/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // 3. Retry at epoch 3 succeeds populated for FOUNDER_ID
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    expect(queryLog).toHaveLength(2);
    queryLog[1].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 3,
            recipients: [{ agent_id: DELEGATE_ID, name: "SimDelegate" }],
          },
          warnings: [],
        },
      }),
    );
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(screen.getByRole("button", { name: /Send to 1 recipient$/i })).toBeEnabled();

    // 4. Active binding switches to DELEGATE_ID -> immediately clears FOUNDER_ID preview and refetches
    harness.emitWs({
      type: "connection_snapshot",
      snapshot: buildConnectedSnapshot({ id: DELEGATE_ID, name: "SimDelegate", founder: false }),
    });

    await waitFor(() => expect(queryLog).toHaveLength(3));
    expect(card).toHaveAttribute("data-preview-status", "loading");
    expect(within(card).queryByText("SimDelegate")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // Stale response still tagged for FOUNDER_ID must be rejected under DELEGATE_ID binding
    queryLog[2].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: FOUNDER_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 3,
            recipients: [{ agent_id: WORKER_ID, name: "SimWorker" }],
          },
          warnings: [],
        },
      }),
    );
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "error"));
    expect(within(card).getByRole("alert")).toHaveTextContent(/different actor/i);
    expect(within(card).queryByText("SimWorker")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send announcement/i })).toBeDisabled();

    // Retry returning DELEGATE_ID at epoch 3 succeeds
    fireEvent.click(within(card).getByRole("button", { name: /Retry preview/i }));
    expect(queryLog).toHaveLength(4);
    queryLog[3].resolve(
      makeResponse(200, {
        ok: true,
        response: {
          data: {
            actor_id: DELEGATE_ID,
            scope: "project",
            project_id: PROJECT_ALPHA_ID,
            project_epoch: 3,
            recipients: [{ agent_id: WORKER_ID, name: "SimWorker" }],
          },
          warnings: [],
        },
      }),
    );
    await waitFor(() => expect(card).toHaveAttribute("data-preview-status", "populated"));
    expect(within(card).getByText("Reviewed Audience (Epoch 3)")).toBeInTheDocument();
    expect(within(card).getByText("SimWorker")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Send to 1 recipient$/i })).toBeEnabled();
  }, 15_000);
});
