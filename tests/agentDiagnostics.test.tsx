import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  collectTargetOperations,
  isAgentOperationFailure,
  isAgentOperationSuccess,
  isAgentOperationTerminal,
  mergeAgentOperation,
  parseAgentOperation,
} from "../shared/agentOperations";
import type { JSONObject, Mutation, ProposalRecord, ReadQuery } from "../shared/types";
import { App } from "../src/App";

const FIXTURE_FOUNDER = {
  id: "agent_fixture_founder",
  name: "FixtureFounder",
  mode: "manual",
  revision: 1,
  founder: true,
  active: true,
};

const FIXTURE_ALPHA = {
  id: "agent_fixture_alpha",
  name: "InertAlpha",
  mode: "ai",
  revision: 1,
  founder: false,
  active: true,
};

const FIXTURE_BETA = {
  id: "agent_fixture_beta",
  name: "InertBeta",
  mode: "ai",
  revision: 1,
  founder: false,
  active: true,
};

const FIXTURE_BINDING = {
  instance_id: "instance_fixture",
  agent_id: FIXTURE_FOUNDER.id,
  device_id: "device_fixture",
  generation: 1,
};

function makeSnapshot(unresolvedCount = 0) {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "/tmp/fixture-agent.json" },
    binding: FIXTURE_BINDING,
    actor: { raw: FIXTURE_FOUNDER, ...FIXTURE_FOUNDER },
    availableCommands: ["agent"],
    unresolvedCount,
  };
}

function makeDiagnosticsPayload(agent: typeof FIXTURE_ALPHA, extra?: JSONObject): JSONObject {
  return {
    agent_id: agent.id,
    name: agent.name,
    mode: agent.mode,
    state: "healthy",
    last_seen: 1797650000,
    observed_at: 1797650010,
    stale: false,
    pending_replies: 0,
    reason: `Inert fixture diagnostics for ${agent.name}`,
    next_action: "No action required.",
    ...(extra ?? {}),
  };
}

function makeAgentOp(overrides: Partial<JSONObject> & { id: string; target_id: string; kind: string; state: string }): JSONObject {
  return {
    version: 1,
    revision: 1,
    requester_id: FIXTURE_FOUNDER.id,
    requester_generation: 1,
    target_generation: 1,
    reason: "Fixture operation",
    created_at: 1797650100,
    expires_at: 1797651000,
    server_observed_at: 1797650100,
    ...overrides,
  };
}

interface MockBackendOptions {
  diagnosticsExtras?: Record<string, JSONObject>;
  onMutate: (req: { mutation: Mutation; operationId?: string }) => Promise<{
    status: number;
    body: Record<string, unknown>;
  }>;
  onOperationLookup: (id: string) => Promise<{
    status: number;
    body: Record<string, unknown>;
  }>;
  proposals?: ProposalRecord[];
}

function installMockBackend(opts: MockBackendOptions) {
  const proposals: ProposalRecord[] = [...(opts.proposals ?? [])];
  const mutateCalls: Array<{ mutation: Mutation; operationId?: string }> = [];
  const operationLookupCalls: string[] = [];
  const diagnosticsCalls: string[] = [];

  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

    const jsonRes = (status: number, payload: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    });

    if (url === "/api/connection") {
      return jsonRes(200, { ok: true, snapshot: makeSnapshot(proposals.filter((p) => p.state === "uncertain").length) });
    }
    if (url === "/api/proposals") {
      return jsonRes(200, { ok: true, items: proposals });
    }
    if (url === "/api/subscriptions") {
      return jsonRes(200, { ok: true });
    }
    if (url === "/api/saved-filters" || url === "/api/chat/conversations") {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return jsonRes(200, { ok: true, providers: [] });
    }
    if (url === "/api/query") {
      const q = body as unknown as ReadQuery;
      switch (q.kind) {
        case "agents":
          return jsonRes(200, { ok: true, response: { data: [FIXTURE_ALPHA, FIXTURE_BETA, FIXTURE_FOUNDER], warnings: [] } });
        case "diagnostics": {
          const aid = q.id ?? FIXTURE_ALPHA.id;
          diagnosticsCalls.push(aid);
          const agent = [FIXTURE_ALPHA, FIXTURE_BETA, FIXTURE_FOUNDER].find((a) => a.id === aid) ?? FIXTURE_ALPHA;
          return jsonRes(200, {
            ok: true,
            response: {
              data: makeDiagnosticsPayload(agent, opts.diagnosticsExtras?.[aid]),
              warnings: [],
            },
          });
        }
        case "operation": {
          const opId = q.id ?? "";
          operationLookupCalls.push(opId);
          const result = await opts.onOperationLookup(opId);
          return jsonRes(result.status, result.body);
        }
        case "doctor":
          return jsonRes(200, { ok: true, response: { data: { healthy: true, checks: [] }, warnings: [] } });
        case "configuration":
          return jsonRes(200, { ok: true, response: { data: { api_version: 2 }, warnings: [] } });
        case "retention":
          return jsonRes(200, { ok: true, response: { data: { message_retention_days: 365 }, warnings: [] } });
        default:
          return jsonRes(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
      }
    }
    if (url === "/api/mutate") {
      const req = body as { mutation: Mutation; operationId?: string };
      mutateCalls.push(req);
      const result = await opts.onMutate(req);
      const proposal = result.body.proposal as ProposalRecord | undefined;
      if (proposal) {
        const idx = proposals.findIndex((p) => p.id === proposal.id);
        if (idx >= 0) proposals[idx] = proposal;
        else proposals.unshift(proposal);
      }
      return jsonRes(result.status, result.body);
    }
    return jsonRes(200, { ok: true });
  });

  vi.stubGlobal("fetch", fetchMock);
  return { proposals, mutateCalls, operationLookupCalls, diagnosticsCalls };
}

async function openDiagnosticsWorkspace() {
  render(<App />);
  await screen.findByText("FixtureFounder");
  const accountBtn = await screen.findByTestId("sidebar-account-button");
  fireEvent.click(accountBtn);
  const diagBtn = await screen.findByRole("button", { name: /Diagnostics & maintenance/i });
  fireEvent.click(diagBtn);
  await screen.findByText("Per-agent diagnostics");
  await waitFor(() => {
    const sel = screen.getByLabelText("Diagnostics target agent") as HTMLSelectElement;
    expect(sel.value).toBe(FIXTURE_ALPHA.id);
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("shared/agentOperations helpers", () => {
  it("parses real fdn AgentOperation fields, deduplicates by ID, filters by target, and merges monotonically", () => {
    const queuedOp = makeAgentOp({
      id: "agent_operation_1",
      target_id: FIXTURE_ALPHA.id,
      kind: "diagnostics",
      state: "queued",
      revision: 1,
      server_observed_at: 100,
    });
    const expiredProjection = makeAgentOp({
      id: "agent_operation_1",
      target_id: FIXTURE_ALPHA.id,
      kind: "diagnostics",
      state: "expired",
      revision: 1, // projected expiry keeps revision=1 in fdn
      finished_at: 1000,
      server_observed_at: 1001,
      result: { code: "operation-expired", captured_at: 0, mode_at_check: "ai", automation_may_resume: false },
    });
    const betaOp = makeAgentOp({
      id: "agent_operation_2",
      target_id: FIXTURE_BETA.id,
      kind: "runtime-reset",
      state: "queued",
    });

    const parsedQueued = parseAgentOperation(queuedOp, undefined, undefined, "proposal")!;
    const parsedExpired = parseAgentOperation(expiredProjection, undefined, undefined, "lookup")!;
    const merged = mergeAgentOperation(parsedQueued, parsedExpired);
    expect(merged.state).toBe("expired");
    expect(merged.resultCode).toBe("operation-expired");
    expect(isAgentOperationTerminal(merged.state)).toBe(true);
    expect(isAgentOperationFailure(merged.state)).toBe(true);
    expect(isAgentOperationSuccess(merged.state)).toBe(false);

    // Merging stale queued snapshot after terminal lookup never regresses state
    const afterStale = mergeAgentOperation(merged, parsedQueued);
    expect(afterStale.state).toBe("expired");

    const proposals: ProposalRecord[] = [
      {
        id: "ui_1",
        binding: FIXTURE_BINDING,
        settings: { executable: "/usr/bin/agent-cli", configuration: "" },
        mutation: { kind: "diagnosticRefresh", target: FIXTURE_ALPHA.id },
        createdAt: 100,
        updatedAt: 100,
        state: "accepted",
        result: queuedOp,
        warnings: [],
      },
      {
        id: "ui_1_dup_ref",
        binding: FIXTURE_BINDING,
        settings: { executable: "/usr/bin/agent-cli", configuration: "" },
        mutation: { kind: "diagnosticRefresh", target: FIXTURE_ALPHA.id },
        createdAt: 101,
        updatedAt: 101,
        state: "accepted",
        result: queuedOp,
        warnings: [],
      },
      {
        id: "ui_2",
        binding: FIXTURE_BINDING,
        settings: { executable: "/usr/bin/agent-cli", configuration: "" },
        mutation: { kind: "runtimeReset", target: FIXTURE_BETA.id, body: { reason: "Beta reset" } },
        createdAt: 102,
        updatedAt: 102,
        state: "accepted",
        result: betaOp,
        warnings: [],
      },
    ];

    const alphaOps = collectTargetOperations({
      targetId: FIXTURE_ALPHA.id,
      proposals,
      sessionOperations: { [parsedQueued.id]: parsedQueued },
      getLookupValue: (id) => (id === "agent_operation_1" ? expiredProjection : undefined),
    });
    expect(alphaOps).toHaveLength(1);
    expect(alphaOps[0].id).toBe("agent_operation_1");
    expect(alphaOps[0].state).toBe("expired");
    expect(alphaOps[0].resultCode).toBe("operation-expired");
  });
});

describe("AgentDiagnosticsView queued operation tracking & status lookup", () => {
  it("ignores diagnostics.operations, clears obsolete error after rejection-then-success on refresh, shows queued ID, and updates to terminal refreshed on lookup", async () => {
    let refreshAttempt = 0;
    let opState: JSONObject = makeAgentOp({
      id: "agent_operation_diag_001",
      target_id: FIXTURE_ALPHA.id,
      kind: "diagnostics",
      state: "queued",
      reason: "Founder requested fresh diagnostics",
    });

    const backend = installMockBackend({
      diagnosticsExtras: {
        // Inject a bogus diagnostics.operations field to prove the UI never relies on it
        [FIXTURE_ALPHA.id]: {
          operations: [
            {
              id: "agent_operation_bogus_from_diagnostics",
              kind: "diagnostics",
              state: "queued",
              reason: "Must be ignored",
            },
          ],
        },
      },
      onMutate: async ({ mutation, operationId }) => {
        if (mutation.kind === "diagnosticRefresh") {
          refreshAttempt++;
          if (refreshAttempt === 1) {
            return {
              status: 400,
              body: {
                ok: false,
                error: { code: "prerequisite", message: "Simulated refresh rejection", retryable: false },
                proposal: {
                  id: operationId ?? "ui_reject_1",
                  binding: FIXTURE_BINDING,
                  settings: { executable: "/usr/bin/agent-cli", configuration: "" },
                  mutation,
                  createdAt: 1797650100,
                  updatedAt: 1797650100,
                  state: "rejected",
                  failure: { code: "prerequisite", message: "Simulated refresh rejection", retryable: false },
                  warnings: [],
                },
                snapshot: makeSnapshot(),
              },
            };
          }
          return {
            status: 200,
            body: {
              ok: true,
              response: { data: opState, operation_id: operationId ?? null, warnings: [] },
              proposal: {
                id: operationId ?? "ui_ok_1",
                binding: FIXTURE_BINDING,
                settings: { executable: "/usr/bin/agent-cli", configuration: "" },
                mutation,
                createdAt: 1797650101,
                updatedAt: 1797650101,
                state: "accepted",
                result: opState,
                warnings: [],
              },
              snapshot: makeSnapshot(),
            },
          };
        }
        return { status: 400, body: { ok: false, error: { code: "invalid", message: "Unexpected mutation" } } };
      },
      onOperationLookup: async (id) => {
        if (id === "agent_operation_diag_001") {
          return { status: 200, body: { ok: true, response: { data: opState, warnings: [] } } };
        }
        return { status: 404, body: { ok: false, error: { code: "not-found", message: "Not found" } } };
      },
    });

    await openDiagnosticsWorkspace();

    // Bogus diagnostics.operations entry must never render
    expect(screen.queryByText("agent_operation_bogus_from_diagnostics")).not.toBeInTheDocument();

    // 1. Rejection
    fireEvent.click(screen.getByRole("button", { name: /Request fresh inspection/i }));
    const errBox = await screen.findByTestId("diagnostics-control-error");
    expect(within(errBox).getByRole("alert")).toHaveTextContent("Simulated refresh rejection");

    // 2. Subsequent success clears obsolete error and shows returned ID + queued state
    fireEvent.click(screen.getByRole("button", { name: /Request fresh inspection/i }));
    const opCard = await screen.findByTestId("agent-operation-agent_operation_diag_001");
    expect(screen.queryByTestId("diagnostics-control-error")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(within(opCard).getByText("agent_operation_diag_001")).toBeInTheDocument();
    expect(within(opCard).getByText("queued")).toBeInTheDocument();

    await waitFor(() => {
      expect(backend.operationLookupCalls).toContain("agent_operation_diag_001");
    });

    // 3. Lookup transitions to actual terminal success (refreshed)
    const diagCallsBefore = backend.diagnosticsCalls.length;
    opState = makeAgentOp({
      id: "agent_operation_diag_001",
      target_id: FIXTURE_ALPHA.id,
      kind: "diagnostics",
      state: "refreshed",
      revision: 3,
      started_at: 1797650105,
      finished_at: 1797650110,
      server_observed_at: 1797650112,
      result: {
        code: "observations-collected",
        captured_at: 1797650109,
        mode_at_check: "ai",
        automation_may_resume: false,
        observation: {
          observed_at: 1797650109,
          work_slot: "free",
          provider: {
            provider: "antigravity",
            authentication: "authenticated",
            observed_at: 1797650109,
          },
        },
      },
    });

    fireEvent.click(within(opCard).getByRole("button", { name: /Check status/i }));
    await waitFor(() => {
      expect(within(opCard).getByText("refreshed")).toBeInTheDocument();
      expect(within(opCard).getByText(/observations-collected/)).toBeInTheDocument();
      expect(within(opCard).getByText(/slot: free/)).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(backend.diagnosticsCalls.length).toBeGreaterThan(diagCallsBefore);
    });
  });

  it("clears prior control error after reset succeeds and displays terminal failure from status lookup", async () => {
    let resetState: JSONObject = makeAgentOp({
      id: "agent_operation_reset_001",
      target_id: FIXTURE_ALPHA.id,
      kind: "runtime-reset",
      state: "queued",
      reason: "Inert fixture runtime reset",
    });

    installMockBackend({
      onMutate: async ({ mutation, operationId }) => {
        if (mutation.kind === "sessionRepair") {
          return {
            status: 400,
            body: {
              ok: false,
              error: {
                code: "invalid",
                message: "session recovery requires an exact session_id and canonical SHA256 expected_fence",
                retryable: false,
              },
              proposal: {
                id: operationId ?? "ui_repair_rej",
                binding: FIXTURE_BINDING,
                settings: { executable: "/usr/bin/agent-cli", configuration: "" },
                mutation,
                createdAt: 1797650200,
                updatedAt: 1797650200,
                state: "rejected",
                failure: {
                  code: "invalid",
                  message: "session recovery requires an exact session_id and canonical SHA256 expected_fence",
                  retryable: false,
                },
                warnings: [],
              },
              snapshot: makeSnapshot(),
            },
          };
        }
        if (mutation.kind === "runtimeReset") {
          return {
            status: 200,
            body: {
              ok: true,
              response: { data: resetState, operation_id: operationId ?? null, warnings: [] },
              proposal: {
                id: operationId ?? "ui_reset_ok",
                binding: FIXTURE_BINDING,
                settings: { executable: "/usr/bin/agent-cli", configuration: "" },
                mutation,
                createdAt: 1797650205,
                updatedAt: 1797650205,
                state: "accepted",
                result: resetState,
                warnings: [],
              },
              snapshot: makeSnapshot(),
            },
          };
        }
        return { status: 400, body: { ok: false, error: { code: "invalid", message: "Unexpected" } } };
      },
      onOperationLookup: async () => ({
        status: 200,
        body: { ok: true, response: { data: resetState, warnings: [] } },
      }),
    });

    await openDiagnosticsWorkspace();

    // 1. Trigger rejected Recover fence -> error appears
    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Reject first" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));
    const errBox = await screen.findByTestId("diagnostics-control-error");
    expect(within(errBox).getByRole("alert")).toHaveTextContent(/canonical SHA256 expected_fence/i);

    // 2. Dispatch Reset runtime -> obsolete fence error clears, queued reset ID renders
    fireEvent.click(screen.getByRole("button", { name: /Reset runtime/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Inert fixture runtime reset" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));

    const resetCard = await screen.findByTestId("agent-operation-agent_operation_reset_001");
    expect(screen.queryByTestId("diagnostics-control-error")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(within(resetCard).getByText("agent_operation_reset_001")).toBeInTheDocument();
    expect(within(resetCard).getByText("queued")).toBeInTheDocument();

    // 3. Lookup reports terminal failure (operator-required / slot-occupied)
    resetState = makeAgentOp({
      id: "agent_operation_reset_001",
      target_id: FIXTURE_ALPHA.id,
      kind: "runtime-reset",
      state: "operator-required",
      revision: 3,
      started_at: 1797650210,
      finished_at: 1797650215,
      server_observed_at: 1797650216,
      result: {
        code: "slot-occupied",
        captured_at: 1797650214,
        mode_at_check: "ai",
        automation_may_resume: false,
      },
    });

    fireEvent.click(within(resetCard).getByRole("button", { name: /Check status/i }));
    await waitFor(() => {
      expect(within(resetCard).getByText("operator-required")).toBeInTheDocument();
      expect(within(resetCard).getByTestId("agent-operation-failure-agent_operation_reset_001")).toHaveTextContent(
        "slot-occupied",
      );
    });
  });

  it("reuses exact client operationId on uncertain retry and never duplicates operations on replay", async () => {
    const receipts = new Map<string, JSONObject>();
    let seq = 0;
    let firstAttempt = true;

    const backend = installMockBackend({
      onMutate: async ({ mutation, operationId }) => {
        const opKey = operationId ?? "missing";
        if (firstAttempt) {
          firstAttempt = false;
          // Simulate server committing the op before a transport timeout returns uncertain
          const op = makeAgentOp({
            id: `agent_operation_replay_${++seq}`,
            target_id: mutation.target ?? FIXTURE_ALPHA.id,
            kind: "diagnostics",
            state: "queued",
          });
          receipts.set(opKey, op);
          return {
            status: 400,
            body: {
              ok: false,
              error: { code: "unavailable", message: "Transport timed out after send", retryable: true },
              proposal: {
                id: opKey,
                binding: FIXTURE_BINDING,
                settings: { executable: "/usr/bin/agent-cli", configuration: "" },
                mutation,
                createdAt: 1797650300,
                updatedAt: 1797650300,
                state: "uncertain",
                failure: { code: "unavailable", message: "Transport timed out after send", retryable: true },
                warnings: [],
              },
              snapshot: makeSnapshot(1),
            },
          };
        }

        // Exact replay must reuse the existing receipt without creating a second op!
        const existing = receipts.get(opKey);
        const op =
          existing ??
          makeAgentOp({
            id: `agent_operation_replay_${++seq}`,
            target_id: mutation.target ?? FIXTURE_ALPHA.id,
            kind: "diagnostics",
            state: "queued",
          });
        receipts.set(opKey, op);
        return {
          status: 200,
          body: {
            ok: true,
            response: { data: op, operation_id: opKey, warnings: existing ? ["Replayed exact receipt."] : [] },
            proposal: {
              id: opKey,
              binding: FIXTURE_BINDING,
              settings: { executable: "/usr/bin/agent-cli", configuration: "" },
              mutation,
              createdAt: 1797650300,
              updatedAt: 1797650305,
              state: "accepted",
              result: op,
              warnings: [],
            },
            snapshot: makeSnapshot(0),
          },
        };
      },
      onOperationLookup: async (id) => {
        const found = Array.from(receipts.values()).find((o) => o.id === id);
        return { status: 200, body: { ok: true, response: { data: found ?? null, warnings: [] } } };
      },
    });

    await openDiagnosticsWorkspace();

    // 1. Uncertain transport failure retains exact operationId and offers retry
    fireEvent.click(screen.getByRole("button", { name: /Request fresh inspection/i }));
    const errBox = await screen.findByTestId("diagnostics-control-error");
    expect(within(errBox).getByRole("alert")).toHaveTextContent("Transport timed out after send");
    const retryBtn = await within(errBox).findByRole("button", { name: /Retry exact operation/i });

    // 2. Retry exact operation replays the exact same operationId and yields 1 operation (not 2)
    fireEvent.click(retryBtn);
    await screen.findByTestId("agent-operation-agent_operation_replay_1");

    expect(screen.queryByTestId("diagnostics-control-error")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(backend.mutateCalls).toHaveLength(2);
    expect(backend.mutateCalls[0].operationId).toBeTruthy();
    expect(backend.mutateCalls[1].operationId).toBe(backend.mutateCalls[0].operationId);
    expect(seq).toBe(1);
    expect(screen.getAllByTestId(/^agent-operation-agent_operation_replay_/)).toHaveLength(1);
  });

  it("isolates errors, pending confirmation forms, tracked operations, and in-flight responses across inert target switches", async () => {
    let resolveDelayedAlpha: ((val: { status: number; body: Record<string, unknown> }) => void) | null = null;
    const opsById: Record<string, JSONObject> = {};

    installMockBackend({
      onMutate: async ({ mutation, operationId }) => {
        if (mutation.kind === "sessionRepair" && mutation.target === FIXTURE_ALPHA.id) {
          return {
            status: 400,
            body: {
              ok: false,
              error: { code: "invalid", message: "Alpha-only rejection error", retryable: false },
              proposal: {
                id: operationId ?? "ui_alpha_err",
                binding: FIXTURE_BINDING,
                settings: { executable: "/usr/bin/agent-cli", configuration: "" },
                mutation,
                createdAt: 1797650400,
                updatedAt: 1797650400,
                state: "rejected",
                failure: { code: "invalid", message: "Alpha-only rejection error", retryable: false },
                warnings: [],
              },
              snapshot: makeSnapshot(),
            },
          };
        }
        if (mutation.kind === "diagnosticRefresh" && mutation.target === FIXTURE_ALPHA.id) {
          return new Promise((resolve) => {
            resolveDelayedAlpha = resolve;
          });
        }
        if (mutation.kind === "runtimeReset" && mutation.target === FIXTURE_BETA.id) {
          const op = makeAgentOp({
            id: "agent_operation_beta_reset",
            target_id: FIXTURE_BETA.id,
            kind: "runtime-reset",
            state: "queued",
            reason: "InertBeta reset",
          });
          opsById[String(op.id)] = op;
          return {
            status: 200,
            body: {
              ok: true,
              response: { data: op, operation_id: operationId ?? null, warnings: [] },
              proposal: {
                id: operationId ?? "ui_beta_ok",
                binding: FIXTURE_BINDING,
                settings: { executable: "/usr/bin/agent-cli", configuration: "" },
                mutation,
                createdAt: 1797650410,
                updatedAt: 1797650410,
                state: "accepted",
                result: op,
                warnings: [],
              },
              snapshot: makeSnapshot(),
            },
          };
        }
        return { status: 400, body: { ok: false, error: { code: "invalid", message: "Unexpected" } } };
      },
      onOperationLookup: async (id) => ({
        status: 200,
        body: { ok: true, response: { data: opsById[id] ?? null, warnings: [] } },
      }),
    });

    await openDiagnosticsWorkspace();
    const targetSelect = screen.getByLabelText("Diagnostics target agent");

    // 1. Produce an error on InertAlpha and leave a Reset confirmation card open
    fireEvent.click(screen.getByRole("button", { name: /Recover fence/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Alpha failure" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));
    const errBox = await screen.findByTestId("diagnostics-control-error");
    expect(within(errBox).getByRole("alert")).toHaveTextContent("Alpha-only rejection error");

    // 2. Switch to InertBeta: Alpha's error and open confirmation card must disappear
    fireEvent.change(targetSelect, { target: { value: FIXTURE_BETA.id } });
    await waitFor(() => {
      expect(screen.getByText(/Inert fixture diagnostics for InertBeta/i)).toBeInTheDocument();
    });
    expect(screen.queryByTestId("diagnostics-control-error")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/Confirm Founder Control/i)).not.toBeInTheDocument();

    // 3. Dispatch Reset runtime on InertBeta -> shows only Beta's operation
    fireEvent.click(screen.getByRole("button", { name: /Reset runtime/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "InertBeta reset" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));
    await screen.findByTestId("agent-operation-agent_operation_beta_reset");

    // 4. Switch to InertAlpha, trigger slow refresh, switch back to InertBeta BEFORE it resolves
    fireEvent.change(targetSelect, { target: { value: FIXTURE_ALPHA.id } });
    await waitFor(() => {
      expect(screen.queryByTestId("agent-operation-agent_operation_beta_reset")).not.toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Request fresh inspection/i }));
    await waitFor(() => {
      expect(resolveDelayedAlpha).not.toBeNull();
    });

    fireEvent.change(targetSelect, { target: { value: FIXTURE_BETA.id } });
    await screen.findByTestId("agent-operation-agent_operation_beta_reset");

    // Now resolve Alpha's in-flight refresh while viewing InertBeta
    const alphaOp = makeAgentOp({
      id: "agent_operation_alpha_delayed",
      target_id: FIXTURE_ALPHA.id,
      kind: "diagnostics",
      state: "queued",
    });
    opsById[String(alphaOp.id)] = alphaOp;
    resolveDelayedAlpha!({
      status: 200,
      body: {
        ok: true,
        response: { data: alphaOp, operation_id: "ui_alpha_delayed", warnings: [] },
        proposal: {
          id: "ui_alpha_delayed",
          binding: FIXTURE_BINDING,
          settings: { executable: "/usr/bin/agent-cli", configuration: "" },
          mutation: { kind: "diagnosticRefresh", target: FIXTURE_ALPHA.id },
          createdAt: 1797650420,
          updatedAt: 1797650420,
          state: "accepted",
          result: alphaOp,
          warnings: [],
        },
        snapshot: makeSnapshot(),
      },
    });

    // InertBeta must NOT show InertAlpha's delayed operation
    await waitFor(() => {
      expect(screen.getByTestId("agent-operation-agent_operation_beta_reset")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("agent-operation-agent_operation_alpha_delayed")).not.toBeInTheDocument();

    // Switching back to InertAlpha shows InertAlpha's operation and NOT InertBeta's
    fireEvent.change(targetSelect, { target: { value: FIXTURE_ALPHA.id } });
    await screen.findByTestId("agent-operation-agent_operation_alpha_delayed");
    expect(screen.queryByTestId("agent-operation-agent_operation_beta_reset")).not.toBeInTheDocument();
  });

  it("recovers from transient status lookup failure and shows terminal reset success after retry", async () => {
    let resetAttempts = 0;
    let lookupAttempts = 0;
    let resetOp: JSONObject = makeAgentOp({
      id: "agent_operation_reset_recover",
      target_id: FIXTURE_ALPHA.id,
      kind: "runtime-reset",
      state: "queued",
      reason: "Reset after rejection",
    });

    installMockBackend({
      onMutate: async ({ mutation, operationId }) => {
        if (mutation.kind === "runtimeReset") {
          resetAttempts++;
          if (resetAttempts === 1) {
            return {
              status: 400,
              body: {
                ok: false,
                error: { code: "permission-denied", message: "Simulated reset rejection", retryable: false },
                proposal: {
                  id: operationId ?? "ui_reset_rej",
                  binding: FIXTURE_BINDING,
                  settings: { executable: "/usr/bin/agent-cli", configuration: "" },
                  mutation,
                  createdAt: 1797650500,
                  updatedAt: 1797650500,
                  state: "rejected",
                  failure: { code: "permission-denied", message: "Simulated reset rejection", retryable: false },
                  warnings: [],
                },
                snapshot: makeSnapshot(),
              },
            };
          }
          return {
            status: 200,
            body: {
              ok: true,
              response: { data: resetOp, operation_id: operationId ?? null, warnings: [] },
              proposal: {
                id: operationId ?? "ui_reset_ok2",
                binding: FIXTURE_BINDING,
                settings: { executable: "/usr/bin/agent-cli", configuration: "" },
                mutation,
                createdAt: 1797650505,
                updatedAt: 1797650505,
                state: "accepted",
                result: resetOp,
                warnings: [],
              },
              snapshot: makeSnapshot(),
            },
          };
        }
        return { status: 400, body: { ok: false, error: { code: "invalid", message: "Unexpected" } } };
      },
      onOperationLookup: async () => {
        lookupAttempts++;
        if (lookupAttempts === 1) {
          return {
            status: 500,
            body: { ok: false, error: { code: "unavailable", message: "Temporary lookup outage" } },
          };
        }
        return {
          status: 200,
          body: { ok: true, response: { data: resetOp, warnings: [] } },
        };
      },
    });

    await openDiagnosticsWorkspace();

    // 1. Reset rejected -> error appears and confirmation form stays open for retry
    fireEvent.click(screen.getByRole("button", { name: /Reset runtime/i }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why this recovery/i), {
      target: { value: "Reset after rejection" },
    });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));
    const errBox = await screen.findByTestId("diagnostics-control-error");
    expect(within(errBox).getByRole("alert")).toHaveTextContent("Simulated reset rejection");

    // 2. Retry Confirm & dispatch -> succeeds, obsolete rejection error clears, initial lookup error is shown alongside queued op
    fireEvent.click(screen.getByRole("button", { name: /Confirm & dispatch/i }));
    const card = await screen.findByTestId("agent-operation-agent_operation_reset_recover");
    expect(screen.queryByTestId("diagnostics-control-error")).not.toBeInTheDocument();
    expect(within(card).getByText("queued")).toBeInTheDocument();
    await waitFor(() => {
      expect(within(card).getByText(/Status lookup failed.*Temporary lookup outage/)).toBeInTheDocument();
    });

    // 3. Subsequent Check status succeeds with terminal reset state and clears lookup error
    resetOp = makeAgentOp({
      id: "agent_operation_reset_recover",
      target_id: FIXTURE_ALPHA.id,
      kind: "runtime-reset",
      state: "reset",
      revision: 3,
      started_at: 1797650510,
      finished_at: 1797650515,
      server_observed_at: 1797650516,
      result: {
        code: "runtime-reset",
        captured_at: 1797650514,
        mode_at_check: "ai",
        automation_may_resume: true,
        observation: {
          observed_at: 1797650514,
          work_slot: "free",
        },
      },
    });
    fireEvent.click(within(card).getByRole("button", { name: /Check status/i }));
    await waitFor(() => {
      expect(within(card).getByText("reset")).toBeInTheDocument();
      expect(within(card).getByText(/runtime-reset/)).toBeInTheDocument();
      expect(within(card).getByText(/automation may resume/)).toBeInTheDocument();
      expect(within(card).queryByText(/Temporary lookup outage/)).not.toBeInTheDocument();
    });
  });
});
