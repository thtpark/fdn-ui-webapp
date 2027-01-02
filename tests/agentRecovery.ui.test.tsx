import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRecoveryReceipt } from "../shared/agentRecovery";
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

afterEach(() => { cleanup(); vi.resetAllMocks(); });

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
    expect(parse(completed)).toMatchObject({ state: "recovered", pending: false });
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
});

function setup() {
  const cli = new PreviewCLIEngine();
  const binding = { instance_id: "instance", agent_id: founder.id, device_id: "device", generation: 1 };
  const worker = { id: target, name: "Worker", active: true, mode: "ai", founder: false };
  const resources = new Map<string, ResourceState>();
  const executeMutation = vi.fn(async (m: Mutation, opts: { operationId: string }) => ({
    ok: true, result: cli.mutate(m, opts.operationId).data, operationId: opts.operationId,
  }));
  const loadResource = vi.fn(async (q: ReadQuery) => {
    const state = { loading: false, value: cli.query(q).data, warnings: [] };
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
  return { app, executeMutation, loadResource, worker, refresh: () => view.rerender(<AgentDiagnosticsView />) };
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
    expect(opts.operationId).toMatch(/^ui_/);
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
});
