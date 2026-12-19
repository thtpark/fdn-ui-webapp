import { describe, expect, it, vi } from "vitest";
import { buildMutationArguments } from "../shared/commands";
import {
  describeRepairDispatchFailure,
  describeRepairOperationOutcome,
  evaluateFenceRepairEvidence,
  evaluateFenceRepairReconciliation,
  matchesExactSessionRepairRequest,
  validateSessionRepairAgainstDiagnostics,
  validateSessionRepairPayload,
} from "../shared/fenceRepair";
import { verifySessionRepairBeforeMutate } from "../server/sessionRepairGate";
import type { AgentCLIAdapter } from "../server/cliClient";
import type { AgentSnapshot, JSONObject } from "../shared/types";

const TARGET_A = "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TARGET_B = "agent_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const FOUNDER_ID = "agent_ffffffffffffffffffffffffffffffff";
const SESSION_CLOSED = "session_11111111111111111111111111111111";
const FENCE_SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const DIAG_OP_ID = "agent_operation_11111111111111111111111111111111";

function makeRefreshedDiagnostic(overrides: {
  op?: Partial<JSONObject>;
  result?: Partial<JSONObject>;
  observation?: Partial<JSONObject>;
  fence?: Partial<JSONObject> | null;
} = {}): JSONObject {
  const baseNow = 1797600000;
  const fence =
    overrides.fence === null
      ? null
      : {
          session_id: SESSION_CLOSED,
          fingerprint: FENCE_SHA,
          cleanup_proven: true,
          session_state: "closed",
          recovery_state: "recoverable",
          ...(overrides.fence ?? {}),
        };
  return {
    version: 1,
    id: DIAG_OP_ID,
    revision: 3,
    kind: "diagnostics",
    requester_id: FOUNDER_ID,
    target_id: TARGET_A,
    requester_generation: 1,
    target_generation: 1,
    state: "refreshed",
    reason: "Founder requested fresh diagnostics",
    created_at: baseNow,
    expires_at: baseNow + 900,
    started_at: baseNow + 1,
    finished_at: baseNow + 2,
    server_observed_at: baseNow + 10,
    result: {
      code: "observations-collected",
      captured_at: baseNow + 2,
      mode_at_check: "manual",
      automation_may_resume: false,
      observation: {
        observed_at: baseNow + 2,
        work_slot: "free",
        session_fence: fence,
        ...(overrides.observation ?? {}),
      },
      ...(overrides.result ?? {}),
    },
    ...(overrides.op ?? {}),
  };
}

describe("fenceRepair validation & fresh-diagnostic binding", () => {
  it("validates exact session_id, canonical lowercase SHA256 expected_fence, and reason", () => {
    const valid = validateSessionRepairPayload({
      kind: "sessionRepair",
      target: TARGET_A,
      body: {
        session_id: SESSION_CLOSED,
        expected_fence: FENCE_SHA,
        reason: "  Recover exact observed closed session  ",
      },
    });
    expect(valid).toEqual({
      ok: true,
      target: TARGET_A,
      body: {
        session_id: SESSION_CLOSED,
        expected_fence: FENCE_SHA,
        reason: "Recover exact observed closed session",
      },
    });

    // Reason-only payload is rejected
    expect(
      validateSessionRepairPayload({
        kind: "sessionRepair",
        target: TARGET_A,
        body: { reason: "Recover fence" },
      }).ok,
    ).toBe(false);

    // Non-canonical uppercase SHA256 is rejected
    expect(
      validateSessionRepairPayload({
        kind: "sessionRepair",
        target: TARGET_A,
        body: {
          session_id: SESSION_CLOSED,
          expected_fence: FENCE_SHA.toUpperCase(),
          reason: "Recover fence",
        },
      }).ok,
    ).toBe(false);

    // Extra forbidden fields are rejected
    expect(
      validateSessionRepairPayload({
        kind: "sessionRepair",
        target: TARGET_A,
        body: {
          session_id: SESSION_CLOSED,
          expected_fence: FENCE_SHA,
          reason: "Recover fence",
          cleanup_proven: true,
        },
      }).ok,
    ).toBe(false);

    // buildMutationArguments enforces payload schema
    expect(() =>
      buildMutationArguments({
        kind: "sessionRepair",
        target: TARGET_A,
        body: { reason: "Only reason" },
      }),
    ).toThrow(/session_id/i);

    expect(
      buildMutationArguments({
        kind: "sessionRepair",
        target: TARGET_A,
        body: {
          session_id: SESSION_CLOSED,
          expected_fence: FENCE_SHA,
          reason: "Recover closed fence",
        },
      }),
    ).toEqual({
      args: ["agent", "repair", TARGET_A, "--input", "-"],
      usesStdin: true,
    });
  });

  it("allows repair only for fresh matching diagnostics with a closed recoverable fence", () => {
    const fresh = makeRefreshedDiagnostic();
    const res = evaluateFenceRepairEvidence({
      targetAgentId: TARGET_A,
      actorId: FOUNDER_ID,
      diagnosticOperation: fresh,
      fetchedAtMs: 1_000_000,
      nowMs: 1_005_000,
    });
    expect(res.eligible).toBe(true);
    if (res.eligible) {
      expect(res.evidence.operationId).toBe(DIAG_OP_ID);
      expect(res.evidence.sessionId).toBe(SESSION_CLOSED);
      expect(res.evidence.expectedFence).toBe(FENCE_SHA);
      expect(res.evidence.sessionState).toBe("closed");
      expect(res.evidence.remainingSeconds).toBe(885);
    }

    // Target clock skew (+/- 1 hour) must NOT reject fresh server-clock diagnostics
    for (const skew of [-3600, 3600]) {
      const skewed = makeRefreshedDiagnostic({
        observation: { observed_at: 1797600002 + skew },
      });
      const skewedRes = evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        actorId: FOUNDER_ID,
        diagnosticOperation: skewed,
        fetchedAtMs: 1_000_000,
        nowMs: 1_000_000,
      });
      expect(skewedRes.eligible).toBe(true);
    }
  });

  it("rejects missing, pending, stale/expired, active, unproven, occupied, and mismatched evidence", () => {
    // Missing
    expect(evaluateFenceRepairEvidence({ targetAgentId: TARGET_A })).toMatchObject({
      eligible: false,
      code: "missing",
    });

    // Queued / checking
    for (const pendingState of ["queued", "checking"]) {
      expect(
        evaluateFenceRepairEvidence({
          targetAgentId: TARGET_A,
          diagnosticOperation: makeRefreshedDiagnostic({
            op: { state: pendingState, result: null },
          }),
        }),
      ).toMatchObject({ eligible: false, code: "pending" });
    }

    // Expired state
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic({
          op: { state: "expired" },
        }),
      }),
    ).toMatchObject({ eligible: false, code: "stale" });

    // Server observed_at >= expires_at
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic({
          op: { server_observed_at: 1797600900 },
        }),
      }),
    ).toMatchObject({ eligible: false, code: "stale" });

    // Local elapsed time after fetch crosses expires_at
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic(),
        fetchedAtMs: 1_000_000,
        nowMs: 1_000_000 + 895_000,
      }),
    ).toMatchObject({ eligible: false, code: "stale" });

    // Passive AgentDiagnostics server clock advances past expires_at
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic(),
        fetchedAtMs: 1_000_000,
        nowMs: 1_000_000,
        passiveDiagnostics: {
          agent_id: TARGET_A,
          state: "healthy",
          observed_at: 1797600905,
        },
      }),
    ).toMatchObject({ eligible: false, code: "stale" });

    // Target mismatch
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_B,
        diagnosticOperation: makeRefreshedDiagnostic(),
      }),
    ).toMatchObject({ eligible: false, code: "mismatched" });

    // Wrong operation kind
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic({
          op: { kind: "runtime-reset" },
        }),
      }),
    ).toMatchObject({ eligible: false, code: "mismatched" });

    // No session fence
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic({ fence: null }),
      }),
    ).toMatchObject({ eligible: false, code: "no-fence" });

    // Active / live sessions
    for (const activeState of ["requested", "consented", "active"]) {
      expect(
        evaluateFenceRepairEvidence({
          targetAgentId: TARGET_A,
          diagnosticOperation: makeRefreshedDiagnostic({
            fence: { session_state: activeState, recovery_state: "session-live" },
          }),
        }),
      ).toMatchObject({ eligible: false, code: "active-session" });
    }

    // Unknown session state
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic({
          fence: { session_state: "unknown", recovery_state: "session-unavailable" },
        }),
      }),
    ).toMatchObject({ eligible: false, code: "non-terminal-session" });

    // Unproven cleanup
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic({
          fence: { cleanup_proven: false, recovery_state: "cleanup-unproven" },
        }),
      }),
    ).toMatchObject({ eligible: false, code: "cleanup-unproven" });

    // Work slot occupied
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic({
          observation: { work_slot: "occupied" },
          fence: { recovery_state: "slot-occupied" },
        }),
      }),
    ).toMatchObject({ eligible: false, code: "slot-occupied" });

    // Non-canonical uppercase fingerprint
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic({
          fence: { fingerprint: FENCE_SHA.toUpperCase() },
        }),
      }),
    ).toMatchObject({ eligible: false, code: "invalid" });

    // Consumed / superseded diagnostic ID
    expect(
      evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        diagnosticOperation: makeRefreshedDiagnostic(),
        supersededOperationIds: [DIAG_OP_ID],
      }),
    ).toMatchObject({ eligible: false, code: "consumed" });
  });

  it("cross-checks repair payload against the exact diagnostic session and fence", () => {
    const diag = makeRefreshedDiagnostic();
    const okCheck = validateSessionRepairAgainstDiagnostics({
      mutation: {
        kind: "sessionRepair",
        target: TARGET_A,
        inspectionID: DIAG_OP_ID,
        body: {
          session_id: SESSION_CLOSED,
          expected_fence: FENCE_SHA,
          reason: "Exact match",
        },
      },
      actorId: FOUNDER_ID,
      diagnosticOperation: diag,
    });
    expect(okCheck.ok).toBe(true);

    // Mismatched session_id
    const wrongSession = validateSessionRepairAgainstDiagnostics({
      mutation: {
        kind: "sessionRepair",
        target: TARGET_A,
        inspectionID: DIAG_OP_ID,
        body: {
          session_id: "session_99999999999999999999999999999999",
          expected_fence: FENCE_SHA,
          reason: "Wrong session",
        },
      },
      actorId: FOUNDER_ID,
      diagnosticOperation: diag,
    });
    expect(wrongSession.ok).toBe(false);

    // Mismatched expected_fence
    const wrongFence = validateSessionRepairAgainstDiagnostics({
      mutation: {
        kind: "sessionRepair",
        target: TARGET_A,
        inspectionID: DIAG_OP_ID,
        body: {
          session_id: SESSION_CLOSED,
          expected_fence: "f".repeat(64),
          reason: "Wrong fence",
        },
      },
      actorId: FOUNDER_ID,
      diagnosticOperation: diag,
    });
    expect(wrongFence.ok).toBe(false);
  });

  it("describes repair rejections and non-recovered states without implying cleanup", () => {
    const rejected = describeRepairOperationOutcome({
      id: "agent_operation_repair_1",
      target_id: TARGET_A,
      state: "rejected",
      session_id: SESSION_CLOSED,
      expected_fence: FENCE_SHA,
      result: { code: "fence-mismatch", mode_at_check: "manual", automation_may_resume: false },
    });
    expect(rejected).not.toBeNull();
    expect(rejected?.cleanupOccurred).toBe(false);
    expect(rejected?.invalidatesDiagnostic).toBe(true);
    expect(rejected?.tone).toBe("rejected");
    expect(rejected?.detail).toMatch(/No session fence cleanup or clearance occurred/i);

    const operatorRequired = describeRepairOperationOutcome({
      id: "agent_operation_repair_2",
      target_id: TARGET_A,
      state: "operator-required",
      session_id: SESSION_CLOSED,
      expected_fence: FENCE_SHA,
      result: { code: "cleanup-unproven", mode_at_check: "manual", automation_may_resume: false },
    });
    expect(operatorRequired?.cleanupOccurred).toBe(false);
    expect(operatorRequired?.invalidatesDiagnostic).toBe(true);
    expect(operatorRequired?.detail).toMatch(/No session fence cleanup or clearance occurred/i);

    const queued = describeRepairOperationOutcome({
      id: "agent_operation_repair_3",
      target_id: TARGET_A,
      state: "queued",
      session_id: SESSION_CLOSED,
      expected_fence: FENCE_SHA,
    });
    expect(queued?.cleanupOccurred).toBe(false);
    expect(queued?.isPending).toBe(true);
    expect(queued?.detail).toMatch(/no cleanup has occurred/i);

    const recovered = describeRepairOperationOutcome({
      id: "agent_operation_repair_4",
      target_id: TARGET_A,
      state: "recovered",
      session_id: SESSION_CLOSED,
      expected_fence: FENCE_SHA,
      result: { code: "session-recovered", mode_at_check: "manual", automation_may_resume: false },
    });
    expect(recovered?.cleanupOccurred).toBe(true);
    expect(recovered?.invalidatesDiagnostic).toBe(true);
    expect(recovered?.tone).toBe("success");
  });

  it("blocks server-side sessionRepair gate before invoking CLI when diagnostics are missing, stale, active, or mismatched", async () => {
    const actor: AgentSnapshot = {
      raw: {},
      id: FOUNDER_ID,
      name: "Founder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    };

    let currentOp: JSONObject = makeRefreshedDiagnostic();
    const cli: AgentCLIAdapter = {
      query: vi.fn(async () => ({ data: currentOp, operation_id: null, warnings: [] })),
      mutate: vi.fn(async () => ({ data: {}, operation_id: "op_1", warnings: [] })),
      setSubscriptions: vi.fn(async () => {}),
      onObservation: vi.fn(() => () => {}),
      close: vi.fn(async () => {}),
    };

    // Valid matching fresh diagnostic passes
    const pass = await verifySessionRepairBeforeMutate(cli, actor, {
      kind: "sessionRepair",
      target: TARGET_A,
      inspectionID: DIAG_OP_ID,
      body: {
        session_id: SESSION_CLOSED,
        expected_fence: FENCE_SHA,
        reason: "Recover inert closed fence",
      },
    });
    expect(pass.ok).toBe(true);

    // Missing inspectionID blocked before querying
    const missingInspection = await verifySessionRepairBeforeMutate(cli, actor, {
      kind: "sessionRepair",
      target: TARGET_A,
      body: {
        session_id: SESSION_CLOSED,
        expected_fence: FENCE_SHA,
        reason: "No inspection ID",
      },
    });
    expect(missingInspection.ok).toBe(false);
    if (!missingInspection.ok) {
      expect(missingInspection.message).toMatch(/no fence cleanup occurred/i);
    }

    // Active session blocked
    currentOp = makeRefreshedDiagnostic({
      fence: { session_state: "active", recovery_state: "session-live" },
    });
    const activeBlocked = await verifySessionRepairBeforeMutate(cli, actor, {
      kind: "sessionRepair",
      target: TARGET_A,
      inspectionID: DIAG_OP_ID,
      body: {
        session_id: SESSION_CLOSED,
        expected_fence: FENCE_SHA,
        reason: "Attempt against active session",
      },
    });
    expect(activeBlocked.ok).toBe(false);

    // Expired diagnostic blocked
    currentOp = makeRefreshedDiagnostic({ op: { server_observed_at: 1797600999 } });
    const expiredBlocked = await verifySessionRepairBeforeMutate(cli, actor, {
      kind: "sessionRepair",
      target: TARGET_A,
      inspectionID: DIAG_OP_ID,
      body: {
        session_id: SESSION_CLOSED,
        expected_fence: FENCE_SHA,
        reason: "Attempt against expired diagnostic",
      },
    });
    expect(expiredBlocked.ok).toBe(false);

    // Diagnostic missing server_observed_at is blocked even when local clock lags behind expires_at
    const futureBase = Math.floor(Date.now() / 1000) + 7200;
    const missingServerClock = makeRefreshedDiagnostic({
      op: {
        created_at: futureBase,
        expires_at: futureBase + 900,
        started_at: futureBase + 1,
        finished_at: futureBase + 2,
      },
      result: { captured_at: futureBase + 2 },
      observation: { observed_at: futureBase + 2 },
    });
    delete missingServerClock.server_observed_at;
    currentOp = missingServerClock;
    const missingClockBlocked = await verifySessionRepairBeforeMutate(cli, actor, {
      kind: "sessionRepair",
      target: TARGET_A,
      inspectionID: DIAG_OP_ID,
      body: {
        session_id: SESSION_CLOSED,
        expected_fence: FENCE_SHA,
        reason: "Attempt without server_observed_at",
      },
    });
    expect(missingClockBlocked.ok).toBe(false);
    if (!missingClockBlocked.ok) {
      expect(missingClockBlocked.code).toBe("invalid");
      expect(missingClockBlocked.message).toMatch(/server-clock|server_observed_at/i);
      expect(missingClockBlocked.message).toMatch(/no fence cleanup occurred/i);
    }

    expect(cli.mutate).not.toHaveBeenCalled();
  });

  it("rejects diagnostics missing or invalid server_observed_at without falling back to local clock", () => {
    const baseNow = 1797600000;
    // Simulate an expired server inspection whose server_observed_at is omitted while local clock lags behind expires_at
    const omittedServerClock = makeRefreshedDiagnostic({
      op: {
        created_at: baseNow,
        expires_at: baseNow + 900,
        started_at: baseNow + 1,
        finished_at: baseNow + 2,
      },
      result: { captured_at: baseNow + 2 },
    });
    delete omittedServerClock.server_observed_at;

    const laggingLocalNowMs = (baseNow - 3600) * 1000;
    const evalOmitted = evaluateFenceRepairEvidence({
      targetAgentId: TARGET_A,
      actorId: FOUNDER_ID,
      diagnosticOperation: omittedServerClock,
      fetchedAtMs: laggingLocalNowMs,
      nowMs: laggingLocalNowMs,
      // Even a separate passive diagnostics timestamp before expires_at must not substitute for op.server_observed_at
      passiveDiagnostics: {
        agent_id: TARGET_A,
        state: "healthy",
        observed_at: baseNow + 5,
      },
    });
    expect(evalOmitted).toMatchObject({
      eligible: false,
      code: "invalid",
    });
    expect(evalOmitted.operationSummary?.effectiveServerNow).toBeUndefined();
    expect(evalOmitted.operationSummary?.remainingSeconds).toBeUndefined();

    // Also reject zero, negative, non-integer, null, and pre-creation server_observed_at values
    for (const badServerObservedAt of [0, -10, 1797600010.5, baseNow - 1, null]) {
      const badOp = makeRefreshedDiagnostic({
        op: { server_observed_at: badServerObservedAt },
      });
      const res = evaluateFenceRepairEvidence({
        targetAgentId: TARGET_A,
        actorId: FOUNDER_ID,
        diagnosticOperation: badOp,
        fetchedAtMs: laggingLocalNowMs,
        nowMs: laggingLocalNowMs,
      });
      expect(res).toMatchObject({
        eligible: false,
        code: "invalid",
      });
    }

    // Reject captured_at that precedes created_at
    const preCreationCapture = evaluateFenceRepairEvidence({
      targetAgentId: TARGET_A,
      actorId: FOUNDER_ID,
      diagnosticOperation: makeRefreshedDiagnostic({
        result: { captured_at: baseNow - 1 },
      }),
      fetchedAtMs: laggingLocalNowMs,
      nowMs: laggingLocalNowMs,
    });
    expect(preCreationCapture).toMatchObject({
      eligible: false,
      code: "invalid",
    });

    // Cross-check validation also rejects missing server_observed_at even with lagging local clock
    const crossCheck = validateSessionRepairAgainstDiagnostics({
      mutation: {
        kind: "sessionRepair",
        target: TARGET_A,
        inspectionID: DIAG_OP_ID,
        body: {
          session_id: SESSION_CLOSED,
          expected_fence: FENCE_SHA,
          reason: "Should fail without server_observed_at",
        },
      },
      actorId: FOUNDER_ID,
      diagnosticOperation: omittedServerClock,
      fetchedAtMs: laggingLocalNowMs,
      nowMs: laggingLocalNowMs,
    });
    expect(crossCheck.ok).toBe(false);
    if (!crossCheck.ok) {
      expect(crossCheck.code).toBe("invalid");
    }
  });

  it("distinguishes uncertain dispatch failures from confirmed rejections without claiming no cleanup on timeout", () => {
    const timedOut = describeRepairDispatchFailure({
      error: "CLI command timed out. Preserve any operation proposal for reconciliation.",
      errorCode: "unavailable",
      uncertain: true,
      proposalState: "uncertain",
      operationId: "ui_timeout_01",
    });
    expect(timedOut.outcome).toBe("uncertain");
    expect(timedOut.headline).toMatch(/uncertain/i);
    expect(timedOut.message).toMatch(/uncertain/i);
    expect(timedOut.message).toMatch(/ui_timeout_01/);
    expect(timedOut.message).toMatch(/may have accepted/i);
    expect(timedOut.message).not.toMatch(/rejected/i);
    expect(timedOut.message).not.toMatch(/no (?:session )?fence cleanup|no cleanup occurred/i);

    for (const unknownCode of ["unavailable", "transport", "internal", "incompatible", "cancelled"]) {
      const res = describeRepairDispatchFailure({
        error: `Failure (${unknownCode})`,
        errorCode: unknownCode,
      });
      expect(res.outcome).toBe("uncertain");
      expect(res.message).not.toMatch(/rejected/i);
      expect(res.message).not.toMatch(/no (?:session )?fence cleanup|no cleanup occurred/i);
    }

    // Confirmed server rejections still explicitly state no cleanup occurred
    for (const confirmedCode of ["invalid", "prerequisite", "permission-denied", "conflict", "not-found"]) {
      const res = describeRepairDispatchFailure({
        error: "runtime recovery requires an already terminal session",
        errorCode: confirmedCode,
        uncertain: false,
        proposalState: "rejected",
      });
      expect(res.outcome).toBe("rejected");
      expect(res.message).toMatch(/Fence repair rejected/i);
      expect(res.message).toMatch(/No session fence cleanup or clearance occurred/i);
    }
  });

  it("gates reconciliation on fresh matching diagnostics while preserving exact repair payload", () => {
    const baseNow = 1797600000;
    const pendingMutation = {
      kind: "sessionRepair" as const,
      target: TARGET_A,
      inspectionID: DIAG_OP_ID,
      body: {
        session_id: SESSION_CLOSED,
        expected_fence: FENCE_SHA,
        reason: "Recover closed inert session",
      },
    };

    // Exact request matching allows a fresh replacement inspectionID while rejecting payload drift
    expect(
      matchesExactSessionRepairRequest(pendingMutation, {
        ...pendingMutation,
        inspectionID: "agent_operation_22222222222222222222222222222222",
      }),
    ).toBe(true);
    expect(
      matchesExactSessionRepairRequest(pendingMutation, {
        ...pendingMutation,
        body: { ...pendingMutation.body, reason: "Different reason" },
      }),
    ).toBe(false);
    expect(
      matchesExactSessionRepairRequest(pendingMutation, {
        ...pendingMutation,
        target: TARGET_B,
      }),
    ).toBe(false);

    // Expired diagnostic blocks reconciliation
    const expiredEval = evaluateFenceRepairEvidence({
      targetAgentId: TARGET_A,
      actorId: FOUNDER_ID,
      diagnosticOperation: makeRefreshedDiagnostic({
        op: { state: "expired", server_observed_at: baseNow + 901 },
      }),
      fetchedAtMs: (baseNow + 901) * 1000,
      nowMs: (baseNow + 901) * 1000,
    });
    const expiredRec = evaluateFenceRepairReconciliation({
      pendingMutation,
      evaluation: expiredEval,
    });
    expect(expiredRec.ok).toBe(false);
    if (!expiredRec.ok) {
      expect(expiredRec.code).toBe("stale");
    }

    // Missing server_observed_at blocks reconciliation
    const missingClockOp = makeRefreshedDiagnostic();
    delete missingClockOp.server_observed_at;
    const missingClockEval = evaluateFenceRepairEvidence({
      targetAgentId: TARGET_A,
      actorId: FOUNDER_ID,
      diagnosticOperation: missingClockOp,
    });
    expect(
      evaluateFenceRepairReconciliation({
        pendingMutation,
        evaluation: missingClockEval,
      }),
    ).toMatchObject({ ok: false, code: "invalid" });

    // No-fence fresh inspection blocks reconciliation
    const noFenceEval = evaluateFenceRepairEvidence({
      targetAgentId: TARGET_A,
      actorId: FOUNDER_ID,
      diagnosticOperation: makeRefreshedDiagnostic({
        op: { id: "agent_operation_33333333333333333333333333333333" },
        fence: null,
      }),
      fetchedAtMs: (baseNow + 10) * 1000,
      nowMs: (baseNow + 10) * 1000,
    });
    expect(
      evaluateFenceRepairReconciliation({
        pendingMutation,
        evaluation: noFenceEval,
      }),
    ).toMatchObject({ ok: false, code: "no-fence" });

    // Fresh inspection with changed fence fingerprint blocks reconciliation
    const changedFenceEval = evaluateFenceRepairEvidence({
      targetAgentId: TARGET_A,
      actorId: FOUNDER_ID,
      diagnosticOperation: makeRefreshedDiagnostic({
        op: { id: "agent_operation_44444444444444444444444444444444" },
        fence: {
          fingerprint: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
        },
      }),
      fetchedAtMs: (baseNow + 10) * 1000,
      nowMs: (baseNow + 10) * 1000,
    });
    expect(
      evaluateFenceRepairReconciliation({
        pendingMutation,
        evaluation: changedFenceEval,
      }),
    ).toMatchObject({ ok: false, code: "mismatched" });

    // Fresh matching replacement diagnostic re-enables reconciliation with the exact same payload
    const replacementDiagId = "agent_operation_55555555555555555555555555555555";
    const freshReplacementEval = evaluateFenceRepairEvidence({
      targetAgentId: TARGET_A,
      actorId: FOUNDER_ID,
      diagnosticOperation: makeRefreshedDiagnostic({
        op: { id: replacementDiagId },
      }),
      fetchedAtMs: (baseNow + 10) * 1000,
      nowMs: (baseNow + 10) * 1000,
    });
    const okRec = evaluateFenceRepairReconciliation({
      pendingMutation,
      evaluation: freshReplacementEval,
    });
    expect(okRec.ok).toBe(true);
    if (okRec.ok) {
      expect(okRec.evidence.operationId).toBe(replacementDiagId);
      expect(okRec.mutationToDispatch).toEqual({
        kind: "sessionRepair",
        target: TARGET_A,
        inspectionID: replacementDiagId,
        body: {
          session_id: SESSION_CLOSED,
          expected_fence: FENCE_SHA,
          reason: "Recover closed inert session",
        },
      });
    }
  });
});
