import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../src/state/AppContext";
import { AgentDiagnosticsView } from "../src/workspaces/AgentDiagnosticsView";
import type { JSONObject, Mutation, ProposalRecord } from "../shared/types";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const WORKER_A = "agent_22222222222222222222222222222222";
const WORKER_B = "agent_33333333333333333333333333333333";
const SESSION_CLOSED = "session_aaaa1111bbbb2222cccc3333dddd4444";
const FENCE_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeSnapshot(founder = true) {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_test",
      agent_id: FOUNDER_ID,
      device_id: "dev_test",
      generation: 1,
    },
    actor: {
      raw: {},
      id: FOUNDER_ID,
      name: "SimFounder",
      mode: "manual" as const,
      revision: 1,
      founder,
      active: true,
    },
    availableCommands: ["agent", "status"],
    unresolvedCount: 0,
  };
}

function makeDiagOperation(overrides: {
  id?: string;
  targetId?: string;
  state?: string;
  nowSec?: number;
  serverObservedAt?: number;
  fence?: JSONObject | null;
  workSlot?: string;
  resultCode?: string;
} = {}): JSONObject {
  const nowSec = overrides.nowSec ?? Math.floor(Date.now() / 1000);
  const state = overrides.state ?? "refreshed";
  const fence =
    overrides.fence === undefined
      ? {
          session_id: SESSION_CLOSED,
          fingerprint: FENCE_SHA,
          cleanup_proven: true,
          session_state: "closed",
          recovery_state: "recoverable",
        }
      : overrides.fence;

  return {
    version: 1,
    id: overrides.id ?? "agent_operation_diag_01",
    revision: state === "queued" ? 1 : 3,
    kind: "diagnostics",
    requester_id: FOUNDER_ID,
    target_id: overrides.targetId ?? WORKER_A,
    requester_generation: 1,
    target_generation: 1,
    state,
    reason: "Founder requested fresh diagnostics",
    created_at: nowSec - 5,
    expires_at: nowSec + 895,
    started_at: state === "queued" ? 0 : nowSec - 4,
    finished_at: state === "queued" || state === "checking" ? 0 : nowSec - 2,
    server_observed_at: overrides.serverObservedAt ?? nowSec,
    ...(state === "queued" || state === "checking"
      ? {}
      : {
          result: {
            code: overrides.resultCode ?? "observations-collected",
            captured_at: nowSec - 2,
            mode_at_check: "manual",
            automation_may_resume: false,
            observation: {
              observed_at: nowSec - 2,
              work_slot: overrides.workSlot ?? "free",
              session_fence: fence,
            },
          },
        }),
  };
}

interface HarnessOptions {
  operations?: Record<string, JSONObject>;
  proposals?: ProposalRecord[];
  onDiagnosticRefresh?: (target: string) => JSONObject;
  onSessionRepair?: (
    mutation: Mutation,
    operationId?: string,
  ) =>
    | { ok: true; data: JSONObject; operationId?: string }
    | {
        ok: false;
        status?: number;
        code: string;
        message: string;
        retryable?: boolean;
        proposal?: ProposalRecord;
      }
    | { networkError: string };
}

function setupMockApi(options: HarnessOptions = {}) {
  const operations: Record<string, JSONObject> = { ...(options.operations ?? {}) };
  const proposals: ProposalRecord[] = [...(options.proposals ?? [])];
  const mutateCalls: Array<{ mutation: Mutation; operationId?: string }> = [];
  const snapshot = makeSnapshot(true);

  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );

  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const respond = (status: number, payload: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    });

    if (url === "/api/connection") {
      return respond(200, { ok: true, snapshot });
    }
    if (url === "/api/proposals") {
      return respond(200, { ok: true, items: [...proposals] });
    }
    if (url === "/api/saved-filters" || url === "/api/chat/conversations") {
      return respond(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return respond(200, { ok: true, providers: [] });
    }
    if (url === "/api/subscriptions") {
      return respond(200, { ok: true });
    }
    if (url === "/api/query") {
      const kind = String(body.kind ?? "");
      if (kind === "agents") {
        return respond(200, {
          ok: true,
          response: {
            data: {
              items: [
                { id: WORKER_A, name: "WorkerA", mode: "manual", active: true, founder: false },
                { id: WORKER_B, name: "WorkerB", mode: "ai", active: true, founder: false },
              ],
            },
            warnings: [],
          },
        });
      }
      if (kind === "diagnostics") {
        const id = String(body.id ?? WORKER_A);
        return respond(200, {
          ok: true,
          response: {
            data: {
              agent_id: id,
              name: id === WORKER_A ? "WorkerA" : "WorkerB",
              mode: id === WORKER_A ? "manual" : "ai",
              state: "healthy",
              stale: false,
              observed_at: Math.floor(Date.now() / 1000),
              reason: "Passive diagnostics only",
            },
            warnings: [],
          },
        });
      }
      if (kind === "operation") {
        const opId = String(body.id ?? "");
        const op = operations[opId];
        if (!op) {
          return respond(404, {
            ok: false,
            error: { code: "not-found", message: `Operation ${opId} not found`, retryable: false },
          });
        }
        return respond(200, {
          ok: true,
          response: { data: op, warnings: [] },
        });
      }
      return respond(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
    }
    if (url === "/api/mutate") {
      const mutation = body.mutation as Mutation;
      const requestedOpId = typeof body.operationId === "string" ? body.operationId : undefined;
      mutateCalls.push({ mutation, operationId: requestedOpId });
      if (mutation.kind === "diagnosticRefresh") {
        const target = mutation.target ?? WORKER_A;
        const created = options.onDiagnosticRefresh
          ? options.onDiagnosticRefresh(target)
          : makeDiagOperation({ id: "agent_operation_diag_01", targetId: target, state: "queued" });
        operations[String(created.id)] = created;
        return respond(200, {
          ok: true,
          response: { data: created, operation_id: "ui_diag", warnings: [] },
          proposal: { id: "ui_diag", state: "accepted", result: created },
          snapshot,
        });
      }
      if (mutation.kind === "sessionRepair") {
        const custom = options.onSessionRepair?.(mutation, requestedOpId);
        if (custom && "networkError" in custom) {
          throw new Error(custom.networkError);
        }
        if (custom && !custom.ok) {
          if (custom.proposal) {
            const idx = proposals.findIndex((p) => p.id === custom.proposal!.id);
            if (idx >= 0) proposals[idx] = custom.proposal;
            else proposals.push(custom.proposal);
          }
          return respond(custom.status ?? 400, {
            ok: false,
            error: {
              code: custom.code,
              message: custom.message,
              retryable: custom.retryable ?? false,
            },
            ...(custom.proposal ? { proposal: custom.proposal } : {}),
            snapshot,
          });
        }
        const repairOp: JSONObject = custom?.data ?? {
          version: 1,
          id: "agent_operation_repair_01",
          revision: 1,
          kind: "session-recovery",
          requester_id: FOUNDER_ID,
          target_id: mutation.target ?? WORKER_A,
          state: "queued",
          session_id: String(mutation.body?.session_id ?? ""),
          expected_fence: String(mutation.body?.expected_fence ?? ""),
          reason: String(mutation.body?.reason ?? ""),
          created_at: Math.floor(Date.now() / 1000),
          expires_at: Math.floor(Date.now() / 1000) + 900,
          server_observed_at: Math.floor(Date.now() / 1000),
        };
        const resolvedOpId = custom?.operationId ?? requestedOpId ?? "ui_repair";
        const idx = proposals.findIndex((p) => p.id === resolvedOpId);
        if (idx >= 0) {
          proposals[idx] = {
            ...proposals[idx],
            state: "accepted",
            result: repairOp,
            failure: undefined,
          };
        }
        operations[String(repairOp.id)] = repairOp;
        return respond(200, {
          ok: true,
          response: { data: repairOp, operation_id: resolvedOpId, warnings: [] },
          proposal: { id: resolvedOpId, state: "accepted", result: repairOp },
          snapshot,
        });
      }
      return respond(200, {
        ok: true,
        response: { data: { ok: true }, operation_id: "ui_other", warnings: [] },
        proposal: { id: "ui_other", state: "accepted", result: { ok: true } },
        snapshot,
      });
    }
    return respond(404, { ok: false, error: { code: "not-found", message: url } });
  });

  vi.stubGlobal("fetch", fetchMock);
  return { operations, mutateCalls, fetchMock };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AgentDiagnosticsView fence repair binding", () => {
  it("disables Recover fence without fresh diagnostics, enables after fresh matching closed-session inspection, and sends exact session_id, canonical expected_fence, and reason", async () => {
    const harness = setupMockApi();

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    const gateReason = await screen.findByTestId("repair-gate-reason");
    const recoverBtn = screen.getByRole("button", { name: /Recover fence/i });
    expect(recoverBtn).toBeDisabled();
    expect(gateReason).toHaveTextContent(/Request a fresh diagnostic inspection/i);

    // Request fresh inspection -> starts as queued -> Recover fence stays disabled
    fireEvent.click(screen.getByRole("button", { name: /Request fresh inspection/i }));
    await waitFor(() => {
      expect(screen.getByTestId("repair-gate-reason")).toHaveTextContent(/still queued/i);
    });
    expect(screen.getByRole("button", { name: /Recover fence/i })).toBeDisabled();

    // Worker finishes diagnostic refresh with an inert closed recoverable fence
    harness.operations["agent_operation_diag_01"] = makeDiagOperation({
      id: "agent_operation_diag_01",
      targetId: WORKER_A,
      state: "refreshed",
    });

    fireEvent.click(screen.getByRole("button", { name: /Check inspection/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeEnabled();
    });

    // Open confirmation card and verify bound session_id + expected_fence are displayed
    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    const boundBox = screen.getByTestId("repair-bound-evidence");
    expect(boundBox).toHaveTextContent(SESSION_CLOSED);
    expect(boundBox).toHaveTextContent(FENCE_SHA);

    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Recover exact inert closed session" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));

    await waitFor(() => {
      const repairs = harness.mutateCalls
        .map((c) => c.mutation)
        .filter((m) => m.kind === "sessionRepair");
      expect(repairs).toHaveLength(1);
      expect(repairs[0]).toEqual({
        kind: "sessionRepair",
        target: WORKER_A,
        inspectionID: "agent_operation_diag_01",
        body: {
          session_id: SESSION_CLOSED,
          expected_fence: FENCE_SHA,
          reason: "Recover exact inert closed session",
        },
      });
    });

    // Queued repair state explicitly notes no cleanup has occurred yet
    await waitFor(() => {
      expect(screen.getByTestId("repair-operation-status")).toHaveTextContent(
        /no cleanup has occurred/i,
      );
    });
  });

  it("blocks Recover fence for active session, unproven cleanup, expired, no-fence, and wrong-target diagnostics with zero repair calls", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const harness = setupMockApi({
      operations: {
        agent_operation_active: makeDiagOperation({
          id: "agent_operation_active",
          targetId: WORKER_A,
          fence: {
            session_id: SESSION_CLOSED,
            fingerprint: FENCE_SHA,
            cleanup_proven: false,
            session_state: "active",
            recovery_state: "session-live",
          },
        }),
        agent_operation_unproven: makeDiagOperation({
          id: "agent_operation_unproven",
          targetId: WORKER_A,
          fence: {
            session_id: SESSION_CLOSED,
            fingerprint: FENCE_SHA,
            cleanup_proven: false,
            session_state: "closed",
            recovery_state: "cleanup-unproven",
          },
        }),
        agent_operation_expired: makeDiagOperation({
          id: "agent_operation_expired",
          targetId: WORKER_A,
          nowSec,
          serverObservedAt: nowSec + 901,
        }),
        agent_operation_nofence: makeDiagOperation({
          id: "agent_operation_nofence",
          targetId: WORKER_A,
          fence: null,
        }),
        agent_operation_wrong_target: makeDiagOperation({
          id: "agent_operation_wrong_target",
          targetId: WORKER_B,
        }),
      },
    });

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    const lookupInput = await screen.findByLabelText(/Diagnostic inspection operation ID/i);
    const loadBtn = screen.getByRole("button", { name: /Load inspection/i });

    const cases: Array<[string, RegExp]> = [
      ["agent_operation_active", /still active/i],
      ["agent_operation_unproven", /cleanup-unproven/i],
      ["agent_operation_expired", /expired on the server clock/i],
      ["agent_operation_nofence", /no active session fence/i],
      ["agent_operation_wrong_target", /belongs to target/i],
    ];

    for (const [opId, expectedText] of cases) {
      fireEvent.change(lookupInput, { target: { value: opId } });
      fireEvent.click(loadBtn);
      await waitFor(() => {
        expect(screen.getByTestId("repair-gate-reason")).toHaveTextContent(expectedText);
      });
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeDisabled();
    }

    expect(harness.mutateCalls.filter((c) => c.mutation.kind === "sessionRepair")).toHaveLength(0);
  });

  it("closes the confirmation panel and isolates evidence when switching targets", async () => {
    const harness = setupMockApi({
      onDiagnosticRefresh: (target) =>
        makeDiagOperation({ id: `agent_operation_diag_${target}`, targetId: target, state: "refreshed" }),
    });

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    // Get fresh eligible diagnostic for WorkerA and open Recover fence form
    const refreshBtn = await screen.findByRole("button", { name: /Request fresh inspection/i });
    await waitFor(() => expect(refreshBtn).toBeEnabled());
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeEnabled();
    });
    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    expect(screen.getByTestId("repair-bound-evidence")).toBeInTheDocument();

    // Switch target to WorkerB -> form closes immediately and Recover fence is disabled for WorkerB
    fireEvent.change(screen.getByLabelText(/Diagnostics target agent/i), {
      target: { value: WORKER_B },
    });

    await waitFor(() => {
      expect(screen.queryByTestId("repair-bound-evidence")).not.toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /Recover fence/i })).toBeDisabled();
    expect(harness.mutateCalls.filter((c) => c.mutation.kind === "sessionRepair")).toHaveLength(0);
  });

  it("shows server rejection and terminal rejected repair outcomes clearly without implying cleanup", async () => {
    let attempt = 0;
    const harness = setupMockApi({
      onDiagnosticRefresh: (target) =>
        makeDiagOperation({
          id: "agent_operation_diag_rej",
          targetId: target,
          state: "refreshed",
        }),
      onSessionRepair: (mutation) => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            status: 400,
            code: "prerequisite",
            message: "runtime recovery requires an already terminal session",
          };
        }
        return {
          ok: true,
          data: {
            version: 1,
            id: "agent_operation_repair_rej",
            revision: 3,
            kind: "session-recovery",
            requester_id: FOUNDER_ID,
            target_id: mutation.target ?? WORKER_A,
            state: "rejected",
            session_id: String(mutation.body?.session_id ?? ""),
            expected_fence: String(mutation.body?.expected_fence ?? ""),
            reason: String(mutation.body?.reason ?? ""),
            created_at: Math.floor(Date.now() / 1000),
            expires_at: Math.floor(Date.now() / 1000) + 900,
            finished_at: Math.floor(Date.now() / 1000),
            server_observed_at: Math.floor(Date.now() / 1000),
            result: {
              code: "fence-mismatch",
              captured_at: Math.floor(Date.now() / 1000),
              mode_at_check: "manual",
              automation_may_resume: false,
            },
          },
        };
      },
    });

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    const refreshBtn = await screen.findByRole("button", { name: /Request fresh inspection/i });
    await waitFor(() => expect(refreshBtn).toBeEnabled());
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeEnabled();
    });

    // Attempt 1: immediate HTTP 400 rejection from server
    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "First repair attempt" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));

    await waitFor(() => {
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(/Fence repair rejected/i);
      expect(alert).toHaveTextContent(/runtime recovery requires an already terminal session/i);
      expect(alert).toHaveTextContent(/No session fence cleanup or clearance occurred/i);
    });

    // Attempt 2: operation accepted then settles as terminal rejected (fence-mismatch)
    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Second repair attempt" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));
    });

    await waitFor(() => {
      const statusBox = screen.getByTestId("repair-operation-status");
      expect(statusBox).toHaveTextContent(/Fence repair rejected \(fence-mismatch\)/i);
      expect(statusBox).toHaveTextContent(/No session fence cleanup or clearance occurred/i);
    });

    // Consumed diagnostic is invalidated until a fresh inspection runs
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeDisabled();
      expect(screen.getByTestId("repair-gate-reason")).toHaveTextContent(/already superseded/i);
    });
    expect(harness.mutateCalls.filter((c) => c.mutation.kind === "sessionRepair")).toHaveLength(2);
  });

  it("blocks dispatch when the bound diagnostic expires while the confirmation panel is open", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const harness = setupMockApi({
      onDiagnosticRefresh: (target) =>
        makeDiagOperation({
          id: "agent_operation_diag_expiring",
          targetId: target,
          state: "refreshed",
          nowSec,
          serverObservedAt: nowSec + 894,
        }),
    });

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    const refreshBtn = await screen.findByRole("button", { name: /Request fresh inspection/i });
    await waitFor(() => expect(refreshBtn).toBeEnabled());
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Expiring before click" },
    });
    fireEvent.click(screen.getByRole("checkbox"));

    // Wait just over 1 second for server_observed_at (894) + elapsed (>= 1) >= expires_at (895)
    await waitFor(
      () => {
        expect(screen.getByRole("button", { name: /Confirm & dispatch/i })).toBeDisabled();
        expect(screen.getByRole("alert")).toHaveTextContent(/expired on the server clock/i);
      },
      { timeout: 3500 },
    );

    expect(harness.mutateCalls.filter((c) => c.mutation.kind === "sessionRepair")).toHaveLength(0);
  });

  it("blocks Recover fence when server_observed_at is missing even if local clock lags behind expires_at", async () => {
    const futureSec = Math.floor(Date.now() / 1000) + 7200;
    const missingClockOp = makeDiagOperation({
      id: "agent_operation_no_server_clock",
      targetId: WORKER_A,
      nowSec: futureSec,
    });
    delete missingClockOp.server_observed_at;

    const harness = setupMockApi({
      operations: {
        agent_operation_no_server_clock: missingClockOp,
      },
    });

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    const lookupInput = await screen.findByLabelText(/Diagnostic inspection operation ID/i);
    fireEvent.change(lookupInput, { target: { value: "agent_operation_no_server_clock" } });
    fireEvent.click(screen.getByRole("button", { name: /Load inspection/i }));

    await waitFor(() => {
      expect(screen.getByTestId("repair-gate-reason")).toHaveTextContent(
        /missing valid server-clock evidence/i,
      );
    });
    expect(screen.getByRole("button", { name: /Recover fence/i })).toBeDisabled();
    expect(harness.mutateCalls.filter((c) => c.mutation.kind === "sessionRepair")).toHaveLength(0);
  });

  it("distinguishes uncertain dispatch timeout from confirmed rejection without claiming no cleanup, blocks duplicates, and reconciles exact op", async () => {
    let attempts = 0;
    const preservedOpId = "ui_repair_timeout_exact_01";
    const harness = setupMockApi({
      onDiagnosticRefresh: (target) =>
        makeDiagOperation({
          id: "agent_operation_diag_timeout",
          targetId: target,
          state: "refreshed",
        }),
      onSessionRepair: (mutation, operationId) => {
        attempts += 1;
        if (attempts === 1) {
          const proposal: ProposalRecord = {
            id: preservedOpId,
            binding: makeSnapshot(true).binding,
            settings: makeSnapshot(true).settings,
            mutation,
            createdAt: Math.floor(Date.now() / 1000),
            updatedAt: Math.floor(Date.now() / 1000),
            state: "uncertain",
            failure: {
              code: "unavailable",
              message: "CLI command timed out. Preserve any operation proposal for reconciliation.",
              retryable: true,
            },
            warnings: [],
          };
          return {
            ok: false,
            status: 400,
            code: "unavailable",
            message: "CLI command timed out. Preserve any operation proposal for reconciliation.",
            retryable: true,
            proposal,
          };
        }
        // Second call must replay the exact preserved operation ID
        expect(operationId).toBe(preservedOpId);
        return {
          ok: true,
          operationId: preservedOpId,
          data: {
            version: 1,
            id: "agent_operation_repair_reconciled",
            revision: 3,
            kind: "session-recovery",
            requester_id: FOUNDER_ID,
            target_id: mutation.target ?? WORKER_A,
            state: "recovered",
            session_id: String(mutation.body?.session_id ?? ""),
            expected_fence: String(mutation.body?.expected_fence ?? ""),
            reason: String(mutation.body?.reason ?? ""),
            created_at: Math.floor(Date.now() / 1000),
            expires_at: Math.floor(Date.now() / 1000) + 900,
            finished_at: Math.floor(Date.now() / 1000),
            server_observed_at: Math.floor(Date.now() / 1000),
            result: {
              code: "session-recovered",
              captured_at: Math.floor(Date.now() / 1000),
              mode_at_check: "manual",
              automation_may_resume: false,
            },
          },
        };
      },
    });

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    const refreshBtn = await screen.findByRole("button", { name: /Request fresh inspection/i });
    await waitFor(() => expect(refreshBtn).toBeEnabled());
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Recover inert closed fence (timeout case)" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));

    // Timeout surfaces as uncertain — NEVER as a confirmed rejection claiming no cleanup occurred
    await waitFor(() => {
      const uncertainAlert = screen.getByTestId("repair-dispatch-uncertain");
      expect(uncertainAlert).toHaveAttribute("role", "alert");
      expect(uncertainAlert).toHaveTextContent(/uncertain/i);
      expect(uncertainAlert).toHaveTextContent(preservedOpId);
      expect(uncertainAlert).toHaveTextContent(/may have accepted/i);
      expect(uncertainAlert).not.toHaveTextContent(/rejected/i);
      expect(uncertainAlert).not.toHaveTextContent(/no (?:session )?fence cleanup|no cleanup occurred/i);
    });

    // Duplicate Recover fence dispatch stays blocked while uncertain proposal is unresolved
    expect(screen.getByRole("button", { name: /Recover fence/i })).toBeDisabled();
    expect(screen.getByTestId("repair-gate-reason")).toHaveTextContent(/uncertain outcome/i);

    // Switching target isolates the uncertain notice to WorkerA
    fireEvent.change(screen.getByLabelText(/Diagnostics target agent/i), {
      target: { value: WORKER_B },
    });
    await waitFor(() => {
      expect(screen.queryByTestId("repair-dispatch-uncertain")).not.toBeInTheDocument();
    });

    // Switching back to WorkerA preserves the uncertain reconciliation prompt
    fireEvent.change(screen.getByLabelText(/Diagnostics target agent/i), {
      target: { value: WORKER_A },
    });
    await waitFor(() => {
      expect(screen.getByTestId("repair-dispatch-uncertain")).toBeInTheDocument();
    });

    // Reconciling the exact preserved proposal resolves to the actual server outcome
    fireEvent.click(screen.getByRole("button", { name: /Reconcile exact repair op/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("repair-dispatch-uncertain")).not.toBeInTheDocument();
      expect(screen.getByTestId("repair-operation-status")).toHaveTextContent(
        /Closed-session fence retired/i,
      );
    });

    const repairCalls = harness.mutateCalls.filter((c) => c.mutation.kind === "sessionRepair");
    expect(repairCalls).toHaveLength(2);
    expect(repairCalls[0].operationId).toBeUndefined();
    expect(repairCalls[1].operationId).toBe(preservedOpId);
  });

  it("treats network/transport failure during sessionRepair dispatch as uncertain without claiming no cleanup occurred", async () => {
    setupMockApi({
      onDiagnosticRefresh: (target) =>
        makeDiagOperation({
          id: "agent_operation_diag_neterr",
          targetId: target,
          state: "refreshed",
        }),
      onSessionRepair: () => ({ networkError: "Failed to fetch: connection reset" }),
    });

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    const refreshBtn = await screen.findByRole("button", { name: /Request fresh inspection/i });
    await waitFor(() => expect(refreshBtn).toBeEnabled());
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Recover inert closed fence (transport drop)" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));

    await waitFor(() => {
      const uncertainAlert = screen.getByTestId("repair-dispatch-uncertain");
      expect(uncertainAlert).toHaveTextContent(/uncertain/i);
      expect(uncertainAlert).toHaveTextContent(/connection reset/i);
      expect(uncertainAlert).not.toHaveTextContent(/rejected/i);
      expect(uncertainAlert).not.toHaveTextContent(/no (?:session )?fence cleanup|no cleanup occurred/i);
    });
    expect(screen.getByRole("button", { name: /Recover fence/i })).toBeDisabled();
  });

  it("blocks reconciliation after diagnostics expire on timeout-before-acceptance, preserves uncertain op ID, and re-enables only after fresh matching diagnostics", async () => {
    const preservedOpId = "ui_timeout_before_accept_01";
    let diagRefreshCount = 0;
    let repairAttempts = 0;
    const nowSec = Math.floor(Date.now() / 1000);

    const harness = setupMockApi({
      onDiagnosticRefresh: (target) => {
        diagRefreshCount += 1;
        if (diagRefreshCount === 1) {
          return makeDiagOperation({
            id: "agent_operation_diag_initial_01",
            targetId: target,
            state: "refreshed",
            nowSec,
          });
        }
        if (diagRefreshCount === 2) {
          // Fresh inspection shows no fence — must keep reconcile disabled
          return makeDiagOperation({
            id: "agent_operation_diag_nofence_02",
            targetId: target,
            state: "refreshed",
            nowSec: nowSec + 5,
            fence: null,
          });
        }
        // Fresh inspection confirms the exact same closed-session fence
        return makeDiagOperation({
          id: "agent_operation_diag_rematch_03",
          targetId: target,
          state: "refreshed",
          nowSec: nowSec + 10,
        });
      },
      onSessionRepair: (mutation, operationId) => {
        repairAttempts += 1;
        if (repairAttempts === 1) {
          // Simulate timeout before acceptance on Foundation
          const proposal: ProposalRecord = {
            id: preservedOpId,
            binding: makeSnapshot(true).binding,
            settings: makeSnapshot(true).settings,
            mutation,
            createdAt: nowSec,
            updatedAt: nowSec,
            state: "uncertain",
            failure: {
              code: "unavailable",
              message: "CLI command timed out before acceptance. Preserve proposal for reconciliation.",
              retryable: true,
            },
            warnings: [],
          };
          return {
            ok: false,
            status: 400,
            code: "unavailable",
            message: "CLI command timed out before acceptance. Preserve proposal for reconciliation.",
            retryable: true,
            proposal,
          };
        }
        expect(operationId).toBe(preservedOpId);
        expect(mutation.inspectionID).toBe("agent_operation_diag_rematch_03");
        return {
          ok: true,
          operationId: preservedOpId,
          data: {
            version: 1,
            id: "agent_operation_repair_after_fresh_recheck",
            revision: 3,
            kind: "session-recovery",
            requester_id: FOUNDER_ID,
            target_id: mutation.target ?? WORKER_A,
            state: "recovered",
            session_id: String(mutation.body?.session_id ?? ""),
            expected_fence: String(mutation.body?.expected_fence ?? ""),
            reason: String(mutation.body?.reason ?? ""),
            created_at: nowSec + 10,
            expires_at: nowSec + 910,
            finished_at: nowSec + 11,
            server_observed_at: nowSec + 11,
            result: {
              code: "session-recovered",
              captured_at: nowSec + 11,
              mode_at_check: "manual",
              automation_may_resume: false,
            },
          },
        };
      },
    });

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    const refreshBtn = await screen.findByRole("button", { name: /Request fresh inspection/i });
    await waitFor(() => expect(refreshBtn).toBeEnabled());
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeEnabled();
    });

    // Dispatch repair -> timeout before acceptance -> uncertain
    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Recover inert closed fence (timeout before accept)" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));

    await waitFor(() => {
      expect(screen.getByTestId("repair-dispatch-uncertain")).toHaveTextContent(preservedOpId);
    });

    // Expire initial diagnostic on server clock and refresh it
    harness.operations["agent_operation_diag_initial_01"] = makeDiagOperation({
      id: "agent_operation_diag_initial_01",
      targetId: WORKER_A,
      state: "expired",
      nowSec,
      serverObservedAt: nowSec + 905,
      resultCode: "operation-expired",
    });
    fireEvent.click(screen.getByRole("button", { name: /Check inspection/i }));

    // Reconcile button must disable while preserving original op ID and uncertain state
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Reconcile exact repair op/i })).toBeDisabled();
      expect(screen.getByTestId("repair-reconcile-gate-reason")).toHaveTextContent(
        /fresh matching diagnostics/i,
      );
      expect(screen.getByTestId("repair-reconcile-gate-reason")).toHaveTextContent(preservedOpId);
      expect(screen.getByTestId("repair-reconcile-gate-reason")).toHaveTextContent(/remains uncertain/i);
    });
    const uncertainAlert = screen.getByTestId("repair-dispatch-uncertain");
    expect(uncertainAlert).toHaveTextContent(preservedOpId);
    expect(uncertainAlert).not.toHaveTextContent(/rejected/i);
    expect(uncertainAlert).not.toHaveTextContent(/no (?:session )?fence cleanup|no cleanup occurred/i);
    expect(screen.getByRole("button", { name: /Recover fence/i })).toBeDisabled();
    expect(harness.mutateCalls.filter((c) => c.mutation.kind === "sessionRepair")).toHaveLength(1);

    // Fresh inspection with no fence keeps reconcile disabled and uncertain op preserved
    fireEvent.click(screen.getByRole("button", { name: /Request fresh inspection/i }));
    await waitFor(() => {
      expect(screen.getByTestId("repair-reconcile-gate-reason")).toHaveTextContent(/no active session fence/i);
    });
    expect(screen.getByRole("button", { name: /Reconcile exact repair op/i })).toBeDisabled();
    expect(screen.getByTestId("repair-dispatch-uncertain")).toHaveTextContent(preservedOpId);
    expect(harness.mutateCalls.filter((c) => c.mutation.kind === "sessionRepair")).toHaveLength(1);

    // Fresh matching inspection re-enables reconcile with exact preserved operation ID
    fireEvent.click(screen.getByRole("button", { name: /Request fresh inspection/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Reconcile exact repair op/i })).toBeEnabled();
    });
    expect(screen.getByRole("button", { name: /Recover fence/i })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /Reconcile exact repair op/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("repair-dispatch-uncertain")).not.toBeInTheDocument();
      expect(screen.getByTestId("repair-operation-status")).toHaveTextContent(
        /Closed-session fence retired/i,
      );
    });

    const repairCalls = harness.mutateCalls.filter((c) => c.mutation.kind === "sessionRepair");
    expect(repairCalls).toHaveLength(2);
    expect(repairCalls[0].operationId).toBeUndefined();
    expect(repairCalls[0].mutation.inspectionID).toBe("agent_operation_diag_initial_01");
    expect(repairCalls[1].operationId).toBe(preservedOpId);
    expect(repairCalls[1].mutation.inspectionID).toBe("agent_operation_diag_rematch_03");
  });

  it("preserves original operation ID and uncertain state when server blocks reconciliation on newly expired diagnostics", async () => {
    const preservedOpId = "ui_timeout_server_race_01";
    const nowSec = Math.floor(Date.now() / 1000);
    let repairAttempts = 0;

    const harness = setupMockApi({
      onDiagnosticRefresh: (target) =>
        makeDiagOperation({
          id: "agent_operation_diag_race_01",
          targetId: target,
          state: "refreshed",
          nowSec,
        }),
      onSessionRepair: (mutation, operationId) => {
        repairAttempts += 1;
        const proposal: ProposalRecord = {
          id: preservedOpId,
          binding: makeSnapshot(true).binding,
          settings: makeSnapshot(true).settings,
          mutation,
          createdAt: nowSec,
          updatedAt: nowSec,
          state: "uncertain",
          failure: {
            code: "unavailable",
            message: "CLI command timed out. Preserve any operation proposal for reconciliation.",
            retryable: true,
          },
          warnings: [],
        };
        if (repairAttempts === 1) {
          return {
            ok: false,
            status: 400,
            code: "unavailable",
            message: "CLI command timed out. Preserve any operation proposal for reconciliation.",
            retryable: true,
            proposal,
          };
        }
        expect(operationId).toBe(preservedOpId);
        // Simulate diagnostic having expired on Foundation right before server checked it
        harness.operations["agent_operation_diag_race_01"] = makeDiagOperation({
          id: "agent_operation_diag_race_01",
          targetId: WORKER_A,
          state: "expired",
          nowSec,
          serverObservedAt: nowSec + 905,
          resultCode: "operation-expired",
        });
        return {
          ok: false,
          status: 400,
          code: "prerequisite",
          message: `Reconciliation redispatch blocked: Diagnostic inspection expired; request a fresh inspection before repairing a fence. No new repair request was sent; original operation '${preservedOpId}' remains uncertain.`,
          retryable: false,
          proposal,
        };
      },
    });

    render(
      <AppProvider>
        <AgentDiagnosticsView />
      </AppProvider>,
    );

    const refreshBtn = await screen.findByRole("button", { name: /Request fresh inspection/i });
    await waitFor(() => expect(refreshBtn).toBeEnabled());
    fireEvent.click(refreshBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Recover fence/i })).toBeEnabled();
    });

    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Recover inert closed fence (server race)" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Reconcile exact repair op/i })).toBeEnabled();
    });

    // Click Reconcile while UI still thinks diag is fresh; server blocks on newly expired diag
    fireEvent.click(screen.getByRole("button", { name: /Reconcile exact repair op/i }));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Reconcile exact repair op/i })).toBeDisabled();
      expect(screen.getByTestId("repair-reconcile-gate-reason")).toHaveTextContent(/expired/i);
    });

    // Original operation ID and uncertain state MUST stay preserved; never downgraded to rejected
    const uncertainAlert = screen.getByTestId("repair-dispatch-uncertain");
    expect(uncertainAlert).toHaveTextContent(preservedOpId);
    expect(uncertainAlert).toHaveTextContent(/uncertain/i);
    expect(uncertainAlert).not.toHaveTextContent(/Fence repair rejected/i);
    expect(uncertainAlert).not.toHaveTextContent(/no (?:session )?fence cleanup|no cleanup occurred/i);
  });
});
