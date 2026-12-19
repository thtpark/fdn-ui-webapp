import { describe, expect, it, vi } from "vitest";
import { buildMutationArguments } from "../shared/commands";
import {
  describeRepairOperationOutcome,
  evaluateFenceRepairEvidence,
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

    expect(cli.mutate).not.toHaveBeenCalled();
  });
});
