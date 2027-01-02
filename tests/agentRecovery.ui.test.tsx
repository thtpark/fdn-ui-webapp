import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRecoveryReceipt, selectRetainedRecoveryProposal } from "../shared/agentRecovery";
import { buildMutationArguments } from "../shared/commands";
import { classifyChatAction } from "../shared/chatCommandPolicy";
import { checkWritePolicy } from "../shared/writePolicy";
import { PREVIEW_IDS, PreviewCLIEngine } from "../shared/previewData";
import type { AgentSnapshot, JSONObject, Mutation, ReadQuery, ResourceState } from "../shared/types";
import { AgentDiagnosticsView } from "../src/workspaces/AgentDiagnosticsView";
import { useApp, type AppContextValue } from "../src/state/AppContext";

vi.mock("../src/state/AppContext", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/state/AppContext")>(),
  useApp: vi.fn(),
}));

const founder: AgentSnapshot = {
  id: PREVIEW_IDS.mira, name: "Founder", mode: "ai", active: true, founder: true, revision: 1, raw: {},
};
const target = PREVIEW_IDS.atlas;
const reason = "Resolve a stalled operation";
const mutation: Mutation = { kind: "agentRecovery", target, body: { reason } };

afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); });

describe("Agent recovery contract", () => {
  it("maps the one reason-only control and always requires Founder confirmation", () => {
    const args = ["agent", "recover-work", target];
    const wrapped: Mutation = { kind: "cliCommand", body: { arguments: args, input: { reason } } };
    for (const action of [wrapped, mutation]) {
      expect(buildMutationArguments(action)).toEqual({ args: [...args, "--input", "-"], usesStdin: true });
      expect(classifyChatAction({ type: "mutate", mutation: action }).decision).toBe("confirm");
      expect(checkWritePolicy(founder, action).allowed).toBe(true);
      expect(checkWritePolicy({ ...founder, founder: false, mode: "manual" }, action).allowed).toBe(false);
    }
    expect(classifyChatAction({ type: "cli", arguments: args }).decision).toBe("confirm");
    expect(classifyChatAction({ type: "shell", command: "agent-cli " + args.join(" ") }).decision).toBe("confirm");
    expect(checkWritePolicy(founder, { ...mutation, target: founder.id }).allowed).toBe(false);
    const invalid: Partial<Mutation>[] = [{ revision: 1 }, { target: "--config" }, { body: {} },
      { body: { reason: " " } }, { body: { reason: "界".repeat(3000) } }, { body: { reason, force: true } },
      { body: { reason, expected_fence: "f".repeat(64) } }];
    for (const change of invalid) {
      expect(() => buildMutationArguments({ ...mutation, ...change })).toThrow();
    }
  });

  it("rejects mismatched targets, action evidence, state, generations and receipts", () => {
    const cli = new PreviewCLIEngine();
    const queued = cli.mutate(mutation, "ui_read_test").data as JSONObject;
    const original = readRecoveryReceipt(queued, founder.id, target, reason)!;
    expect(original.pending).toBe(true);
    const completed = cli.query({ kind: "operation", id: original.id }).data as JSONObject;
    const parse = (op: JSONObject) => readRecoveryReceipt(op, founder.id, target, reason, original);
    const completedReceipt = parse(completed);
    expect(completedReceipt).toMatchObject({ state: "recovered", pending: false });
    expect(readRecoveryReceipt(
      { ...completed, revision: 3, state: "queued", result: null, finished_at: null },
      founder.id, target, reason, completedReceipt,
    )).toBeUndefined();
    expect(readRecoveryReceipt(
      { ...completed, revision: 3, state: "checking", result: null, finished_at: null },
      founder.id, target, reason, completedReceipt,
    )).toBeUndefined();
    const result = completed.result as JSONObject;
    expect(parse({ ...completed, result: { ...result, code: "review-authorized" } })?.detail)
      .toContain("Fresh AI review authorized");
    expect(parse({ ...completed, state: "operator-required", result: { ...result, code: "slot-occupied" } })?.state)
      .toBe("operator-required");
    const mismatches: JSONObject[] = [
      { result: { ...result, observation: { work_slot: "occupied" } } },
      { result: { ...result, mode_at_check: "manual" } },
      { id: "agent_operation_unrelated" }, { target_id: PREVIEW_IDS.ember }, { reason: "other" },
      { target_generation: 7 }, { expected_fence: "x".repeat(64) }, { session_id: "session_x" },
      { state: "queued" }, { state: "reset" }, { result: null }, { kind: "unknown" },
    ];
    for (const change of mismatches) expect(parse({ ...completed, ...change })).toBeUndefined();
    const read = (kind: string, fields: JSONObject) =>
      readRecoveryReceipt({ ...queued, kind, ...fields }, founder.id, target, reason);
    expect(read("runtime-reset", {})).toBeUndefined();
    const idleReset = read("idle-reset", {});
    expect(idleReset?.pending).toBe(true);
    expect(read("idle-reset", { expected_fence: "" })).toBeUndefined();
    expect(read("idle-reset", { session_id: "session_x" })).toBeUndefined();
    const reset = { ...completed, kind: "idle-reset", state: "reset", result: { ...result, code: "runtime-reset" } };
    const verifyReset = (op: JSONObject) => readRecoveryReceipt(op, founder.id, target, reason, idleReset);
    expect(verifyReset(reset)).toMatchObject({ state: "reset", pending: false });
    expect(verifyReset({ ...reset, kind: "runtime-reset" })).toBeUndefined();
    expect(verifyReset({ ...reset, expected_fence: "b".repeat(64) })).toBeUndefined();
    expect(verifyReset({ ...reset, result: { ...reset.result, mode_at_check: "manual" } })).toBeUndefined();
    expect(verifyReset({ ...reset, result: { ...reset.result, code: "work-rechecked" } })).toBeUndefined();
    expect(read("session-recovery", {})).toBeUndefined();
    expect(read("session-recovery", { session_id: "session_x" })?.pending).toBe(true);
    delete queued.expected_fence;
    expect(read("runtime-reset", {})).toBeUndefined();
    expect(read("idle-reset", {})).toBeUndefined();
    expect(read("native-restart", {})?.pending).toBe(true);
    expect(read("diagnostics", {})?.pending).toBe(true);
  });

  it("prioritizes unresolved recovery proposals over historical accepted proposals on tied timestamps", () => {
    const binding = { instance_id: "instance", agent_id: founder.id, device_id: "device", generation: 1 };
    const otherBinding = { ...binding, generation: 2 };
    const settings = { executable: "/tmp/cli", configuration: "" };
    const accepted = {
      id: "ui_accepted_hist", binding, mutation, state: "accepted" as const, createdAt: 100,
      updatedAt: 100, warnings: [], settings,
    };
    const uncertain = {
      id: "ui_uncertain_active", binding, mutation: { ...mutation, body: { reason: "Original uncertain" } },
      state: "uncertain" as const, createdAt: 100, updatedAt: 100, warnings: [], settings,
    };
    const sending = {
      id: "ui_sending_active", binding, mutation: { ...mutation, body: { reason: "Original sending" } },
      state: "sending" as const, createdAt: 100, updatedAt: 100, warnings: [], settings,
    };
    const otherTarget = {
      ...uncertain, id: "ui_other_target", updatedAt: 200,
      mutation: { ...mutation, target: PREVIEW_IDS.ember },
    };
    const foreignBinding = { ...uncertain, id: "ui_other_binding", updatedAt: 200, binding: otherBinding };

    expect(selectRetainedRecoveryProposal([accepted, uncertain, otherTarget, foreignBinding], binding, target)?.id)
      .toBe("ui_uncertain_active");
    expect(selectRetainedRecoveryProposal([uncertain, accepted, otherTarget, foreignBinding], binding, target)?.id)
      .toBe("ui_uncertain_active");
    expect(selectRetainedRecoveryProposal([accepted, sending], binding, target)?.id)
      .toBe("ui_sending_active");
    expect(selectRetainedRecoveryProposal([sending, accepted], binding, target)?.id)
      .toBe("ui_sending_active");
  });
});

function setup() {
  const cli = new PreviewCLIEngine();
  const binding = { instance_id: "instance", agent_id: founder.id, device_id: "device", generation: 1 };
  const worker = { id: target, name: "Worker", active: true, mode: "ai", founder: false };
  const resources = new Map<string, ResourceState>();
  const executeMutation = vi.fn<AppContextValue["executeMutation"]>(async (m, opts) => ({
    ok: true, result: cli.mutate(m, opts?.operationId ?? "ui_test").data, operationId: opts?.operationId,
  }));
  const loadResource = vi.fn<AppContextValue["loadResource"]>(async (q) => {
    const state: ResourceState = { loading: false, value: cli.query(q).data, warnings: [] };
    resources.set(q.id!, state);
    return state;
  });
  const app = {
    isFounder: true, agents: [worker, { ...worker, id: PREVIEW_IDS.ember }], diagnosticsAgentId: target,
    snapshot: { actor: founder, connected: true, binding, availableCommands: ["agent recover-work"] },
    writing: false, proposals: [], executeMutation, loadResource,
    getResource: (q: ReadQuery) => resources.get(q.id!) ?? { loading: false, warnings: [] },
  } as unknown as AppContextValue;
  vi.mocked(useApp).mockReturnValue(app);
  const view = render(<AgentDiagnosticsView />);
  return {
    app, cli, resources, executeMutation, loadResource, worker,
    refresh: () => view.rerender(<AgentDiagnosticsView />),
    unmount: () => view.unmount(),
  };
}

function makeNativeRestartOp(
  overrides: Partial<JSONObject> = {},
): JSONObject {
  const now = 1798878000;
  return {
    id: "agent_operation_restart_1",
    version: 1,
    revision: 1,
    requester_id: founder.id,
    requester_generation: 1,
    target_id: target,
    target_generation: 1,
    kind: "native-restart",
    state: "queued",
    reason: "Recover the selected agent using current diagnostic evidence.",
    created_at: now,
    expires_at: now + 900,
    server_observed_at: now,
    ...overrides,
  };
}

function makeWorkRecoveryOp(
  overrides: Partial<JSONObject> = {},
): JSONObject {
  const now = 1798878000;
  return {
    id: "agent_operation_work_1",
    version: 1,
    revision: 1,
    requester_id: founder.id,
    requester_generation: 1,
    target_id: target,
    target_generation: 1,
    kind: "work-recovery",
    expected_fence: "a".repeat(64),
    state: "queued",
    reason: "Recover the selected agent using current diagnostic evidence.",
    created_at: now,
    expires_at: now + 900,
    server_observed_at: now,
    ...overrides,
  };
}

describe("Recover Agent in diagnostics", () => {
  it("binds confirmation to one active worker and polls only its returned request", async () => {
    const { app, executeMutation, loadResource, refresh } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Recover Agent" }));
    expect(screen.getByText(/fresh AI review using credits/)).toBeInTheDocument();
    app.diagnosticsAgentId = PREVIEW_IDS.ember;
    refresh();
    expect(screen.queryByRole("button", { name: "Confirm recovery" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Recover Agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm recovery" }));
    await waitFor(() => expect(loadResource.mock.calls.some(([q]) => q.kind === "operation")).toBe(true));
    expect(executeMutation).toHaveBeenCalledTimes(1);
    const [sent, opts] = executeMutation.mock.calls[0];
    expect(sent).toEqual({ kind: "agentRecovery", target: PREVIEW_IDS.ember, body: { reason: expect.any(String) } });
    expect(opts?.operationId).toMatch(/^ui_/);
    expect(screen.getByText("Waiting for a verified result.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Recover Agent" })).toBeDisabled();
    refresh();
    expect(screen.getByText("Work eligibility rechecked.")).toBeInTheDocument();
    expect(executeMutation).toHaveBeenCalledTimes(1);
  });

  it("does not offer a new request if one is uncertain and replays the exact operation", async () => {
    const { app, executeMutation, refresh } = setup();
    app.proposals = [{
      id: "ui_original", binding: app.snapshot.binding!, mutation, state: "uncertain", createdAt: 1,
      updatedAt: 2, warnings: [], settings: { executable: "/tmp/cli", configuration: "" },
    }];
    refresh();
    expect(screen.queryByRole("button", { name: "Recover Agent" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reconcile original request" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm exact replay" }));
    await waitFor(() => expect(executeMutation).toHaveBeenCalledWith(mutation, { operationId: "ui_original" }));
  });

  it("fails closed for older installations, manual agents and non-Founders", () => {
    const { app, worker, refresh } = setup();
    app.snapshot.availableCommands = ["agent reset", "agent restart"];
    refresh();
    expect(screen.getByText(/Update the connected CLI/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Recover Agent" })).not.toBeInTheDocument();
    app.snapshot.availableCommands = ["agent recover-work"];
    worker.mode = "manual";
    refresh();
    expect(screen.queryByRole("button", { name: "Recover Agent" })).not.toBeInTheDocument();
    worker.mode = "ai";
    app.isFounder = false;
    refresh();
    expect(screen.queryByRole("button", { name: "Recover Agent" })).not.toBeInTheDocument();
  });

  it("reconciles a retained uncertain/sending request after native pause to Manual mode and across reconnect", async () => {
    const { app, resources, executeMutation, loadResource, worker, refresh, unmount } = setup();
    const queuedRestart = makeNativeRestartOp();
    const checkingRestart = makeNativeRestartOp({ revision: 2, state: "checking" });
    const completedRestart = makeNativeRestartOp({
      revision: 3,
      state: "restarted",
      finished_at: 1798878010,
      result: {
        code: "native-services-restarted",
        mode_at_check: "manual",
        captured_at: 1798878010,
        automation_may_resume: true,
        native_runtime: { services_running: true },
      },
    });
    const pollResponses = [checkingRestart, completedRestart];
    let pollIdx = 0;
    loadResource.mockImplementation(async (q: ReadQuery) => {
      if (q.kind === "operation") {
        const value = pollResponses[Math.min(pollIdx++, pollResponses.length - 1)];
        const state: ResourceState = { loading: false, value, warnings: [] };
        resources.set(q.id!, state);
        return state;
      }
      const state: ResourceState = { loading: false, value: { id: q.id ?? "" }, warnings: [] };
      resources.set(q.id!, state);
      return state;
    });

    // Initial submission commits native-restart (pausing worker to Manual) but its ack is lost.
    executeMutation.mockResolvedValueOnce({
      ok: false,
      code: "unavailable",
      error: "Connection dropped before acknowledgement.",
      retryable: true,
    });
    fireEvent.click(screen.getByRole("button", { name: "Recover Agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm recovery" }));
    await waitFor(() => expect(executeMutation).toHaveBeenCalledTimes(1));
    const [originalMutation, originalOpts] = executeMutation.mock.calls[0];
    const originalId = originalOpts?.operationId ?? "";
    expect(originalMutation.kind).toBe("agentRecovery");
    expect(originalMutation.target).toBe(target);
    expect(originalId).toMatch(/^ui_/);

    // Worker snapshot transitions to Manual mode while the request remains uncertain.
    worker.mode = "manual";
    app.proposals = [{
      id: originalId,
      binding: app.snapshot.binding!,
      mutation: originalMutation,
      state: "uncertain",
      createdAt: 100,
      updatedAt: 100,
      warnings: [],
      settings: { executable: "/tmp/cli", configuration: "" },
    }];
    refresh();
    expect(screen.getByRole("button", { name: "Reconcile original request" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Recover Agent" })).not.toBeInTheDocument();
    expect(screen.getByText("No confirmed receipt yet. Keep the original request.")).toBeInTheDocument();

    // Target isolation: another Manual worker has no retained request and cannot recover or reconcile.
    const otherWorker = app.agents[1];
    otherWorker.mode = "manual";
    app.diagnosticsAgentId = PREVIEW_IDS.ember;
    refresh();
    expect(screen.queryByRole("button", { name: "Reconcile original request" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Recover Agent" })).not.toBeInTheDocument();
    expect(screen.getByText("Recovery requires an active agent in AI mode.")).toBeInTheDocument();

    // Binding isolation: a different Founder binding cannot reconcile the retained request.
    app.diagnosticsAgentId = target;
    const originalBinding = app.snapshot.binding!;
    app.snapshot = { ...app.snapshot, binding: { ...originalBinding, generation: 2 } };
    refresh();
    expect(screen.queryByRole("button", { name: "Reconcile original request" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Recover Agent" })).not.toBeInTheDocument();

    // Simulate reconnect under the same authenticated Founder binding (fresh component mount).
    unmount();
    app.snapshot = { ...app.snapshot, binding: originalBinding };
    const remounted = render(<AgentDiagnosticsView />);

    // Both "sending" and "uncertain" retained requests remain reconcilable while target is Manual.
    app.proposals = [{ ...app.proposals[0], state: "sending" }];
    remounted.rerender(<AgentDiagnosticsView />);
    expect(screen.getByRole("button", { name: "Reconcile original request" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Recover Agent" })).not.toBeInTheDocument();

    app.proposals = [{ ...app.proposals[0], state: "uncertain" }];
    remounted.rerender(<AgentDiagnosticsView />);
    executeMutation.mockImplementationOnce(async (m, opts) => {
      app.proposals = [{
        ...app.proposals[0],
        mutation: m,
        state: "accepted",
        result: queuedRestart,
        updatedAt: 101,
      }];
      return { ok: true, operationId: opts?.operationId, result: queuedRestart };
    });

    fireEvent.click(screen.getByRole("button", { name: "Reconcile original request" }));
    expect(screen.getByText(/Resubmit only the original request for/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Confirm exact replay" }));

    await waitFor(() => expect(executeMutation).toHaveBeenCalledTimes(2));
    expect(executeMutation).toHaveBeenNthCalledWith(2, originalMutation, { operationId: originalId });
    expect(executeMutation.mock.calls.every(([m]) => m.kind === "agentRecovery")).toBe(true);

    // After exact replay succeeds while target is still Manual, no new recovery is offered,
    // and the original native-restart operation continues polling to completion.
    await waitFor(() => expect(loadResource.mock.calls.some(([q]) => q.kind === "operation")).toBe(true));
    remounted.rerender(<AgentDiagnosticsView />);
    expect(screen.queryByRole("button", { name: "Recover Agent" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reconcile original request" })).not.toBeInTheDocument();
    expect(screen.getByText("Service restart")).toBeInTheDocument();
    expect(screen.getByText("checking")).toBeInTheDocument();

    // Unsupported CLI blocks even retained reconciliation.
    app.proposals = [{ ...app.proposals[0], state: "uncertain", result: undefined }];
    app.snapshot = { ...app.snapshot, availableCommands: ["agent reset"] };
    remounted.rerender(<AgentDiagnosticsView />);
    expect(screen.getByText(/Update the connected CLI/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reconcile original request" })).not.toBeInTheDocument();
  });

  it("keeps an unresolved request selected over a historical accepted proposal on tied updatedAt in either order", async () => {
    const histReason = "Earlier completed recovery";
    const unresolvedReason = "Unresolved recovery awaiting replay";
    const histMutation: Mutation = { kind: "agentRecovery", target, body: { reason: histReason } };
    const unresolvedMutation: Mutation = { kind: "agentRecovery", target, body: { reason: unresolvedReason } };
    const histOp = makeWorkRecoveryOp({
      id: "agent_operation_hist",
      revision: 2,
      state: "recovered",
      reason: histReason,
      finished_at: 1798878005,
      result: {
        code: "work-rechecked",
        mode_at_check: "ai",
        captured_at: 1798878005,
        automation_may_resume: false,
        observation: { observed_at: 1798878005, work_slot: "free" },
      },
    });
    const settings = { executable: "/tmp/cli", configuration: "" };

    for (const unresolvedFirst of [false, true]) {
      cleanup();
      const { app, executeMutation, worker, refresh } = setup();
      worker.mode = "manual";
      const binding = app.snapshot.binding!;
      const acceptedProposal = {
        id: "ui_historical_accepted",
        binding,
        mutation: histMutation,
        state: "accepted" as const,
        result: histOp,
        createdAt: 100,
        updatedAt: 100,
        warnings: [],
        settings,
      };
      const unresolvedProposal = {
        id: "ui_unresolved_current",
        binding,
        mutation: unresolvedMutation,
        state: "uncertain" as const,
        createdAt: 100,
        updatedAt: 100,
        warnings: [],
        settings,
      };
      app.proposals = unresolvedFirst
        ? [unresolvedProposal, acceptedProposal]
        : [acceptedProposal, unresolvedProposal];
      refresh();

      expect(screen.queryByText("Work eligibility rechecked.")).not.toBeInTheDocument();
      expect(screen.getByText("No confirmed receipt yet. Keep the original request.")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Reconcile original request" }));
      fireEvent.click(screen.getByRole("button", { name: "Confirm exact replay" }));
      await waitFor(() =>
        expect(executeMutation).toHaveBeenCalledWith(unresolvedMutation, { operationId: "ui_unresolved_current" }),
      );
    }
  });

  it("tracks the highest verified polled receipt through valid completion across successive polls", async () => {
    vi.useFakeTimers();
    const { resources, executeMutation, loadResource, refresh } = setup();
    const queued = makeWorkRecoveryOp({ revision: 1, state: "queued" });
    const checking = makeWorkRecoveryOp({ revision: 2, state: "checking" });
    const completed = makeWorkRecoveryOp({
      revision: 3,
      state: "recovered",
      finished_at: 1798878020,
      result: {
        code: "work-rechecked",
        mode_at_check: "ai",
        captured_at: 1798878020,
        automation_may_resume: false,
        observation: { observed_at: 1798878020, work_slot: "free" },
      },
    });
    const polls = [checking, checking, completed];
    let pollIdx = 0;

    executeMutation.mockResolvedValueOnce({ ok: true, operationId: "ui_valid_seq", result: queued });
    loadResource.mockImplementation(async (q: ReadQuery) => {
      if (q.kind === "operation") {
        const value = polls[Math.min(pollIdx++, polls.length - 1)];
        const state: ResourceState = { loading: false, value, warnings: [] };
        resources.set(q.id!, state);
        return state;
      }
      const state: ResourceState = { loading: false, value: { id: q.id ?? "" }, warnings: [] };
      resources.set(q.id!, state);
      return state;
    });

    fireEvent.click(screen.getByRole("button", { name: "Recover Agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm recovery" }));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    refresh();
    expect(screen.getByText("checking")).toBeInTheDocument();
    expect(screen.getByText("Waiting for a verified result.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Second poll repeats checking at revision 2 (no regression).
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    refresh();
    expect(screen.getByText("checking")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Third poll reaches valid completion at revision 3.
    const diagCallsBeforeDone = loadResource.mock.calls.filter(([q]) => q.kind === "diagnostics").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    refresh();
    expect(screen.getByText("Work eligibility rechecked.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(executeMutation).toHaveBeenCalledTimes(1);
    expect(loadResource.mock.calls.filter(([q]) => q.kind === "diagnostics").length).toBeGreaterThan(diagCallsBeforeDone);

    // Polling stops after terminal completion.
    const opPollsAtDone = loadResource.mock.calls.filter(([q]) => q.kind === "operation").length;
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(loadResource.mock.calls.filter(([q]) => q.kind === "operation").length).toBe(opPollsAtDone);
  });

  it("fails closed on checking-to-queued and lower-revision poll regressions without claiming success or reissuing mutations", async () => {
    const regressions: Array<{ name: string; first: JSONObject; second: JSONObject }> = [
      {
        name: "checking-to-queued at same revision",
        first: makeWorkRecoveryOp({ revision: 2, state: "checking" }),
        second: makeWorkRecoveryOp({ revision: 2, state: "queued" }),
      },
      {
        name: "checking-to-queued even with higher revision",
        first: makeWorkRecoveryOp({ revision: 2, state: "checking" }),
        second: makeWorkRecoveryOp({ revision: 3, state: "queued" }),
      },
      {
        name: "lower revision while checking",
        first: makeWorkRecoveryOp({ revision: 3, state: "checking" }),
        second: makeWorkRecoveryOp({ revision: 2, state: "checking" }),
      },
      {
        name: "lower revision claiming terminal completion",
        first: makeWorkRecoveryOp({ revision: 3, state: "checking" }),
        second: makeWorkRecoveryOp({
          revision: 2,
          state: "recovered",
          finished_at: 1798878020,
          result: {
            code: "work-rechecked",
            mode_at_check: "ai",
            captured_at: 1798878020,
            automation_may_resume: false,
            observation: { observed_at: 1798878020, work_slot: "free" },
          },
        }),
      },
    ];

    for (const scenario of regressions) {
      cleanup();
      vi.useFakeTimers();
      const { resources, executeMutation, loadResource, refresh } = setup();
      const queued = makeWorkRecoveryOp({ revision: 1, state: "queued" });
      const polls = [scenario.first, scenario.second];
      let pollIdx = 0;

      executeMutation.mockResolvedValueOnce({ ok: true, operationId: "ui_reg_test", result: queued });
      loadResource.mockImplementation(async (q: ReadQuery) => {
        if (q.kind === "operation") {
          const value = polls[Math.min(pollIdx++, polls.length - 1)];
          const state: ResourceState = { loading: false, value, warnings: [] };
          resources.set(q.id!, state);
          return state;
        }
        const state: ResourceState = { loading: false, value: { id: q.id ?? "" }, warnings: [] };
        resources.set(q.id!, state);
        return state;
      });

      fireEvent.click(screen.getByRole("button", { name: "Recover Agent" }));
      fireEvent.click(screen.getByRole("button", { name: "Confirm recovery" }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      refresh();
      expect(screen.getByText("checking"), scenario.name).toBeInTheDocument();
      const diagCallsBeforeRegression = loadResource.mock.calls.filter(([q]) => q.kind === "diagnostics").length;

      // Second poll returns the regressed receipt.
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      refresh();

      expect(screen.getByRole("alert"), scenario.name).toHaveTextContent(/Recovery could not be verified/);
      expect(screen.queryByText("Work eligibility rechecked."), scenario.name).not.toBeInTheDocument();
      expect(screen.queryByText("Waiting for a verified result."), scenario.name).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Recover Agent" }), scenario.name).toBeDisabled();
      expect(executeMutation, scenario.name).toHaveBeenCalledTimes(1);
      expect(loadResource.mock.calls.filter(([q]) => q.kind === "diagnostics").length, scenario.name)
        .toBe(diagCallsBeforeRegression);

      // Polling stopped after verification failure.
      const opPollsAfterFailure = loadResource.mock.calls.filter(([q]) => q.kind === "operation").length;
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(loadResource.mock.calls.filter(([q]) => q.kind === "operation").length, scenario.name)
        .toBe(opPollsAfterFailure);
      vi.useRealTimers();
    }
  });
});
