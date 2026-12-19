import type { JSONObject, JSONValue, Mutation } from "./types.js";
import { asBool, asNumber, asObject, asString, isOutcomeUnknown } from "./types.js";

export const VALID_OPERATION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const CANONICAL_SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const MAX_OPERATION_REASON_BYTES = 8192;

export const TERMINAL_SESSION_STATES = new Set([
  "closed",
  "expired",
  "denied",
  "revoked",
  "failed",
]);

export const ACTIVE_SESSION_STATES = new Set([
  "requested",
  "consented",
  "active",
]);

const ALLOWED_SESSION_REPAIR_BODY_KEYS = new Set([
  "session_id",
  "expected_fence",
  "reason",
]);

export function isValidOperationId(value: string | undefined): value is string {
  return typeof value === "string" && VALID_OPERATION_PATTERN.test(value);
}

export function isCanonicalSha256(value: string | undefined): value is string {
  return typeof value === "string" && CANONICAL_SHA256_PATTERN.test(value);
}

export function isTerminalSessionState(state: string | undefined): boolean {
  return typeof state === "string" && TERMINAL_SESSION_STATES.has(state);
}

export function isActiveSessionState(state: string | undefined): boolean {
  return typeof state === "string" && ACTIVE_SESSION_STATES.has(state);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function isPositiveSafeInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

export interface SessionRepairBody {
  session_id: string;
  expected_fence: string;
  reason: string;
}

export type SessionRepairPayloadValidation =
  | { ok: true; target: string; body: SessionRepairBody }
  | { ok: false; code: "invalid"; reason: string };

export function validateSessionRepairPayload(mutation: Mutation): SessionRepairPayloadValidation {
  if (mutation.kind !== "sessionRepair") {
    return { ok: false, code: "invalid", reason: "Mutation is not a session repair request." };
  }
  const target = mutation.target;
  if (!isValidOperationId(target)) {
    return {
      ok: false,
      code: "invalid",
      reason: "Session repair requires a valid target agent ID.",
    };
  }
  const body = asObject(mutation.body);
  if (!body) {
    return {
      ok: false,
      code: "invalid",
      reason: "Session repair requires session_id, canonical expected_fence, and reason.",
    };
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_SESSION_REPAIR_BODY_KEYS.has(key)) {
      return {
        ok: false,
        code: "invalid",
        reason: `Session repair does not accept unsupported field '${key}'.`,
      };
    }
  }
  const sessionId = asString(body.session_id);
  if (!isValidOperationId(sessionId)) {
    return {
      ok: false,
      code: "invalid",
      reason: "Session repair requires an exact valid session_id from fresh diagnostics.",
    };
  }
  const expectedFence = asString(body.expected_fence);
  if (!isCanonicalSha256(expectedFence)) {
    return {
      ok: false,
      code: "invalid",
      reason: "Session repair requires a canonical lowercase 64-character SHA256 expected_fence.",
    };
  }
  const rawReason = asString(body.reason);
  if (rawReason === undefined || rawReason.includes("\0")) {
    return {
      ok: false,
      code: "invalid",
      reason: "Session repair requires a non-secret reason without NUL bytes.",
    };
  }
  const trimmedReason = rawReason.trim();
  if (!trimmedReason) {
    return {
      ok: false,
      code: "invalid",
      reason: "Session repair requires a non-empty reason.",
    };
  }
  if (utf8ByteLength(trimmedReason) > MAX_OPERATION_REASON_BYTES) {
    return {
      ok: false,
      code: "invalid",
      reason: `Session repair reason exceeds the ${MAX_OPERATION_REASON_BYTES}-byte limit.`,
    };
  }
  return {
    ok: true,
    target,
    body: {
      session_id: sessionId,
      expected_fence: expectedFence,
      reason: trimmedReason,
    },
  };
}

export interface ParsedSessionFenceObservation {
  sessionId?: string;
  fingerprint?: string;
  cleanupProven?: boolean;
  sessionState?: string;
  recoveryState?: string;
}

export interface ParsedDiagnosticOperationSummary {
  id?: string;
  kind?: string;
  targetId?: string;
  requesterId?: string;
  state?: string;
  resultCode?: string;
  createdAt?: number;
  expiresAt?: number;
  capturedAt?: number;
  finishedAt?: number;
  serverObservedAt?: number;
  effectiveServerNow?: number;
  remainingSeconds?: number;
  workSlot?: string;
  modeAtCheck?: string;
}

export interface EligibleFenceRepairEvidence {
  operationId: string;
  targetId: string;
  requesterId?: string;
  sessionId: string;
  expectedFence: string;
  sessionState: string;
  recoveryState: "recoverable";
  cleanupProven: true;
  workSlot: "free";
  createdAt: number;
  capturedAt: number;
  expiresAt: number;
  serverObservedAt: number;
  remainingSeconds: number;
  modeAtCheck: string;
}

export type FenceRepairIneligibleCode =
  | "missing"
  | "pending"
  | "stale"
  | "failed"
  | "mismatched"
  | "no-fence"
  | "active-session"
  | "non-terminal-session"
  | "cleanup-unproven"
  | "slot-occupied"
  | "not-recoverable"
  | "invalid"
  | "inactive-target"
  | "consumed";

export type FenceRepairEvaluation =
  | {
      eligible: true;
      code: "eligible";
      evidence: EligibleFenceRepairEvidence;
      operationSummary: ParsedDiagnosticOperationSummary;
      observedFence: ParsedSessionFenceObservation;
    }
  | {
      eligible: false;
      code: FenceRepairIneligibleCode;
      reason: string;
      operationSummary?: ParsedDiagnosticOperationSummary;
      observedFence?: ParsedSessionFenceObservation;
    };

export interface FenceRepairEvidenceInput {
  targetAgentId: string;
  actorId?: string;
  diagnosticOperation?: JSONValue;
  fetchedAtMs?: number;
  nowMs?: number;
  passiveDiagnostics?: JSONValue;
  supersededOperationIds?: readonly string[];
}

function parseSessionFence(raw: JSONObject | undefined): ParsedSessionFenceObservation | undefined {
  if (!raw) return undefined;
  return {
    sessionId: asString(raw.session_id),
    fingerprint: asString(raw.fingerprint),
    cleanupProven: asBool(raw.cleanup_proven),
    sessionState: asString(raw.session_state),
    recoveryState: asString(raw.recovery_state),
  };
}

export function evaluateFenceRepairEvidence(
  input: FenceRepairEvidenceInput,
): FenceRepairEvaluation {
  const { targetAgentId, actorId } = input;
  if (!isValidOperationId(targetAgentId)) {
    return {
      eligible: false,
      code: "missing",
      reason: "Select a valid target agent before inspecting or repairing a session fence.",
    };
  }

  const passiveObj = asObject(input.passiveDiagnostics);
  const passiveMatchesTarget =
    passiveObj !== undefined && asString(passiveObj.agent_id) === targetAgentId;
  const passiveServerNow = passiveMatchesTarget
    ? (asNumber(passiveObj.observed_at) ?? asNumber(passiveObj.server_time))
    : undefined;

  const op = asObject(input.diagnosticOperation);
  if (!op) {
    if (passiveMatchesTarget && asString(passiveObj.state) === "inactive") {
      return {
        eligible: false,
        code: "inactive-target",
        reason: "Target identity is inactive; explicit identity authority is required.",
      };
    }
    return {
      eligible: false,
      code: "missing",
      reason: "Request a fresh diagnostic inspection for this target before recovering a fence.",
    };
  }

  const version = asNumber(op.version);
  const opId = asString(op.id);
  const kind = asString(op.kind);
  const opTargetId = asString(op.target_id);
  const requesterId = asString(op.requester_id);
  const state = asString(op.state);
  const createdAt = asNumber(op.created_at);
  const expiresAt = asNumber(op.expires_at);
  const finishedAt = asNumber(op.finished_at);
  const serverObservedAt = asNumber(op.server_observed_at);

  const resultObj = asObject(op.result);
  const resultCode = asString(resultObj?.code);
  const capturedAt = asNumber(resultObj?.captured_at);
  const modeAtCheck = asString(resultObj?.mode_at_check);
  const observationObj = asObject(resultObj?.observation);
  const workSlot = asString(observationObj?.work_slot);
  const observedFence = parseSessionFence(asObject(observationObj?.session_fence));

  const nowMs = input.nowMs ?? Date.now();
  const hasValidServerObservedAt = isPositiveSafeInteger(serverObservedAt);
  let effectiveServerNow: number | undefined;
  if (hasValidServerObservedAt) {
    const elapsedSec =
      input.fetchedAtMs !== undefined && Number.isFinite(input.fetchedAtMs)
        ? Math.max(0, Math.floor((nowMs - input.fetchedAtMs) / 1000))
        : 0;
    effectiveServerNow = serverObservedAt + elapsedSec;
    if (isPositiveSafeInteger(passiveServerNow) && passiveServerNow > effectiveServerNow) {
      effectiveServerNow = passiveServerNow;
    }
  }

  const remainingSeconds =
    isPositiveSafeInteger(expiresAt) && effectiveServerNow !== undefined
      ? Math.max(0, expiresAt - effectiveServerNow)
      : undefined;

  const operationSummary: ParsedDiagnosticOperationSummary = {
    id: opId,
    kind,
    targetId: opTargetId,
    requesterId,
    state,
    resultCode,
    createdAt,
    expiresAt,
    capturedAt,
    finishedAt,
    serverObservedAt,
    effectiveServerNow,
    remainingSeconds,
    workSlot,
    modeAtCheck,
  };

  if (passiveMatchesTarget && asString(passiveObj.state) === "inactive") {
    return {
      eligible: false,
      code: "inactive-target",
      reason: "Target identity is inactive; explicit identity authority is required.",
      operationSummary,
      observedFence,
    };
  }

  if (version !== undefined && version !== 1) {
    return {
      eligible: false,
      code: "invalid",
      reason: `Unsupported diagnostic operation version (${version}).`,
      operationSummary,
      observedFence,
    };
  }

  if (!isValidOperationId(opId)) {
    return {
      eligible: false,
      code: "invalid",
      reason: "Diagnostic operation is missing a valid operation ID.",
      operationSummary,
      observedFence,
    };
  }

  if (kind !== "diagnostics") {
    return {
      eligible: false,
      code: "mismatched",
      reason: `Operation ${opId} has kind '${kind ?? "unknown"}'; only a diagnostic refresh can authorize fence repair.`,
      operationSummary,
      observedFence,
    };
  }

  if (opTargetId !== targetAgentId) {
    return {
      eligible: false,
      code: "mismatched",
      reason: `Diagnostic result ${opId} belongs to target '${opTargetId ?? "unknown"}', not the selected target '${targetAgentId}'.`,
      operationSummary,
      observedFence,
    };
  }

  if (actorId && requesterId && requesterId !== actorId) {
    return {
      eligible: false,
      code: "mismatched",
      reason: `Diagnostic result ${opId} was requested by a different actor.`,
      operationSummary,
      observedFence,
    };
  }

  if (state === "queued" || state === "checking") {
    return {
      eligible: false,
      code: "pending",
      reason: `Fresh diagnostic inspection is still ${state}; wait for a refreshed result before repairing a fence.`,
      operationSummary,
      observedFence,
    };
  }

  if (state === "expired") {
    return {
      eligible: false,
      code: "stale",
      reason: "Diagnostic inspection expired; request a fresh inspection before repairing a fence.",
      operationSummary,
      observedFence,
    };
  }

  if (state === "rejected" || state === "operator-required") {
    return {
      eligible: false,
      code: "failed",
      reason: `Diagnostic inspection ended as ${state}${resultCode ? ` (${resultCode})` : ""}; resolve the blocker or request a fresh inspection.`,
      operationSummary,
      observedFence,
    };
  }

  if (state !== "refreshed") {
    return {
      eligible: false,
      code: "invalid",
      reason: `Diagnostic inspection state '${state ?? "unknown"}' is not a refreshed result.`,
      operationSummary,
      observedFence,
    };
  }

  if (!resultObj || resultCode !== "observations-collected") {
    return {
      eligible: false,
      code: "invalid",
      reason: `Diagnostic inspection result code '${resultCode ?? "missing"}' did not confirm collected observations.`,
      operationSummary,
      observedFence,
    };
  }

  if (
    !isPositiveSafeInteger(createdAt) ||
    !isPositiveSafeInteger(expiresAt) ||
    expiresAt <= createdAt ||
    !isPositiveSafeInteger(capturedAt) ||
    capturedAt < createdAt ||
    !hasValidServerObservedAt ||
    effectiveServerNow === undefined ||
    serverObservedAt < createdAt ||
    (finishedAt !== undefined &&
      (!Number.isSafeInteger(finishedAt) ||
        finishedAt < 0 ||
        (finishedAt > 0 && finishedAt < createdAt)))
  ) {
    return {
      eligible: false,
      code: "invalid",
      reason:
        "Diagnostic inspection is missing valid server-clock evidence (server_observed_at, created_at, captured_at, or expires_at); cannot verify freshness.",
      operationSummary,
      observedFence,
    };
  }

  if (
    capturedAt >= expiresAt ||
    (finishedAt !== undefined && finishedAt > 0 && finishedAt >= expiresAt) ||
    effectiveServerNow >= expiresAt
  ) {
    return {
      eligible: false,
      code: "stale",
      reason:
        "Diagnostic inspection expired on the server clock; request a fresh inspection before repairing a fence.",
      operationSummary,
      observedFence,
    };
  }

  if (input.supersededOperationIds?.includes(opId)) {
    return {
      eligible: false,
      code: "consumed",
      reason:
        "This diagnostic result was already superseded by a repair outcome; request a fresh inspection before repairing again.",
      operationSummary,
      observedFence,
    };
  }

  if (!observationObj) {
    return {
      eligible: false,
      code: "invalid",
      reason: "Diagnostic inspection did not return an observation payload.",
      operationSummary,
      observedFence,
    };
  }

  if (!observedFence) {
    return {
      eligible: false,
      code: "no-fence",
      reason: "Fresh diagnostics reported no active session fence for this target.",
      operationSummary,
    };
  }

  if (!isValidOperationId(observedFence.sessionId)) {
    return {
      eligible: false,
      code: "invalid",
      reason: "Fresh diagnostics reported a missing or invalid session_id.",
      operationSummary,
      observedFence,
    };
  }

  if (!isCanonicalSha256(observedFence.fingerprint)) {
    return {
      eligible: false,
      code: "invalid",
      reason: "Fresh diagnostics reported a non-canonical expected_fence SHA256 fingerprint.",
      operationSummary,
      observedFence,
    };
  }

  if (
    observedFence.recoveryState === "session-live" ||
    isActiveSessionState(observedFence.sessionState)
  ) {
    return {
      eligible: false,
      code: "active-session",
      reason: `Observed session ${observedFence.sessionId} is still active (${observedFence.sessionState ?? "live"}); only a closed/terminal session fence can be repaired.`,
      operationSummary,
      observedFence,
    };
  }

  if (!isTerminalSessionState(observedFence.sessionState)) {
    return {
      eligible: false,
      code: "non-terminal-session",
      reason: `Observed session ${observedFence.sessionId} is '${observedFence.sessionState ?? "unknown"}', not a confirmed closed/terminal session.`,
      operationSummary,
      observedFence,
    };
  }

  if (observedFence.recoveryState === "slot-occupied" || workSlot === "occupied") {
    return {
      eligible: false,
      code: "slot-occupied",
      reason: "Target work slot is occupied; wait for it to clear and request fresh diagnostics.",
      operationSummary,
      observedFence,
    };
  }

  if (workSlot !== "free") {
    return {
      eligible: false,
      code: "invalid",
      reason: `Target work slot state '${workSlot ?? "unknown"}' is not confirmed free.`,
      operationSummary,
      observedFence,
    };
  }

  if (observedFence.cleanupProven !== true || observedFence.recoveryState === "cleanup-unproven") {
    return {
      eligible: false,
      code: "cleanup-unproven",
      reason:
        "Durable native cleanup proof is missing (cleanup-unproven); native operator inspection is required — remote repair cannot force-clear this fence.",
      operationSummary,
      observedFence,
    };
  }

  if (observedFence.recoveryState !== "recoverable") {
    return {
      eligible: false,
      code: "not-recoverable",
      reason: `Observed session fence is not eligible for remote repair (${observedFence.recoveryState ?? "unknown"}).`,
      operationSummary,
      observedFence,
    };
  }

  return {
    eligible: true,
    code: "eligible",
    evidence: {
      operationId: opId,
      targetId: targetAgentId,
      requesterId,
      sessionId: observedFence.sessionId,
      expectedFence: observedFence.fingerprint,
      sessionState: observedFence.sessionState!,
      recoveryState: "recoverable",
      cleanupProven: true,
      workSlot: "free",
      createdAt,
      capturedAt,
      expiresAt,
      serverObservedAt: effectiveServerNow,
      remainingSeconds: Math.max(0, expiresAt - effectiveServerNow),
      modeAtCheck: modeAtCheck ?? "unknown",
    },
    operationSummary,
    observedFence,
  };
}

export type SessionRepairDiagnosticCheck =
  | { ok: true; sanitizedMutation: Mutation; evidence: EligibleFenceRepairEvidence }
  | { ok: false; code: "invalid" | "prerequisite"; reason: string };

export function validateSessionRepairAgainstDiagnostics(params: {
  mutation: Mutation;
  actorId?: string;
  diagnosticOperation?: JSONValue;
  fetchedAtMs?: number;
  nowMs?: number;
  passiveDiagnostics?: JSONValue;
}): SessionRepairDiagnosticCheck {
  const payload = validateSessionRepairPayload(params.mutation);
  if (!payload.ok) {
    return payload;
  }

  const inspectionID = params.mutation.inspectionID;
  if (!isValidOperationId(inspectionID)) {
    return {
      ok: false,
      code: "prerequisite",
      reason: "Session repair requires a fresh matching diagnostic inspection ID.",
    };
  }

  const evaluation = evaluateFenceRepairEvidence({
    targetAgentId: payload.target,
    actorId: params.actorId,
    diagnosticOperation: params.diagnosticOperation,
    fetchedAtMs: params.fetchedAtMs,
    nowMs: params.nowMs,
    passiveDiagnostics: params.passiveDiagnostics,
  });

  if (!evaluation.eligible) {
    return {
      ok: false,
      code: evaluation.code === "invalid" ? "invalid" : "prerequisite",
      reason: evaluation.reason,
    };
  }

  if (evaluation.evidence.operationId !== inspectionID) {
    return {
      ok: false,
      code: "invalid",
      reason: `Diagnostic operation '${evaluation.evidence.operationId}' does not match requested inspection '${inspectionID}'.`,
    };
  }

  if (payload.body.session_id !== evaluation.evidence.sessionId) {
    return {
      ok: false,
      code: "invalid",
      reason: `Repair session_id '${payload.body.session_id}' does not match fresh diagnostic session '${evaluation.evidence.sessionId}'.`,
    };
  }

  if (payload.body.expected_fence !== evaluation.evidence.expectedFence) {
    return {
      ok: false,
      code: "invalid",
      reason: "Repair expected_fence does not match the fresh diagnostic fence fingerprint.",
    };
  }

  return {
    ok: true,
    sanitizedMutation: {
      ...params.mutation,
      target: payload.target,
      inspectionID: evaluation.evidence.operationId,
      body: {
        session_id: payload.body.session_id,
        expected_fence: payload.body.expected_fence,
        reason: payload.body.reason,
      },
    },
    evidence: evaluation.evidence,
  };
}

export function matchesExactSessionRepairRequest(existing: Mutation, candidate: Mutation): boolean {
  const existingPayload = validateSessionRepairPayload(existing);
  const candidatePayload = validateSessionRepairPayload(candidate);
  if (!existingPayload.ok || !candidatePayload.ok) {
    return false;
  }
  return (
    existingPayload.target === candidatePayload.target &&
    existingPayload.body.session_id === candidatePayload.body.session_id &&
    existingPayload.body.expected_fence === candidatePayload.body.expected_fence &&
    existingPayload.body.reason === candidatePayload.body.reason
  );
}

export type FenceRepairReconciliationCheck =
  | { ok: true; evidence: EligibleFenceRepairEvidence; mutationToDispatch: Mutation }
  | { ok: false; code: FenceRepairIneligibleCode | "invalid" | "mismatched"; reason: string };

export function evaluateFenceRepairReconciliation(params: {
  pendingMutation: Mutation;
  evaluation: FenceRepairEvaluation;
}): FenceRepairReconciliationCheck {
  const payload = validateSessionRepairPayload(params.pendingMutation);
  if (!payload.ok) {
    return { ok: false, code: "invalid", reason: payload.reason };
  }

  if (!params.evaluation.eligible) {
    return {
      ok: false,
      code: params.evaluation.code,
      reason: params.evaluation.reason,
    };
  }

  const { evidence } = params.evaluation;
  if (evidence.targetId !== payload.target) {
    return {
      ok: false,
      code: "mismatched",
      reason: `Fresh diagnostic result ${evidence.operationId} belongs to target '${evidence.targetId}', not preserved repair target '${payload.target}'.`,
    };
  }

  if (evidence.sessionId !== payload.body.session_id) {
    return {
      ok: false,
      code: "mismatched",
      reason: `Fresh diagnostic session '${evidence.sessionId}' does not match preserved repair session '${payload.body.session_id}'.`,
    };
  }

  if (evidence.expectedFence !== payload.body.expected_fence) {
    return {
      ok: false,
      code: "mismatched",
      reason: "Fresh diagnostic expected_fence does not match the preserved repair fence fingerprint.",
    };
  }

  return {
    ok: true,
    evidence,
    mutationToDispatch: {
      ...params.pendingMutation,
      target: payload.target,
      inspectionID: evidence.operationId,
      body: {
        session_id: payload.body.session_id,
        expected_fence: payload.body.expected_fence,
        reason: payload.body.reason,
      },
    },
  };
}

export interface RepairOutcomePresentation {
  operationId: string;
  targetId?: string;
  state: string;
  resultCode?: string;
  sessionId?: string;
  expectedFence?: string;
  reason?: string;
  createdAt?: number;
  expiresAt?: number;
  capturedAt?: number;
  finishedAt?: number;
  modeAtCheck?: string;
  automationMayResume?: boolean;
  isPending: boolean;
  cleanupOccurred: boolean;
  invalidatesDiagnostic: boolean;
  tone: "pending" | "success" | "rejected" | "operator-required" | "expired";
  headline: string;
  detail: string;
}

export function describeRepairOperationOutcome(
  opValue: JSONValue | undefined,
): RepairOutcomePresentation | null {
  const op = asObject(opValue);
  if (!op) return null;
  const operationId = asString(op.id);
  if (!operationId) return null;

  const state = asString(op.state) ?? "queued";
  const resultObj = asObject(op.result);
  const resultCode = asString(resultObj?.code);
  const sessionId = asString(op.session_id);
  const expectedFence = asString(op.expected_fence);
  const reason = asString(op.reason);
  const modeAtCheck = asString(resultObj?.mode_at_check);
  const automationMayResume = asBool(resultObj?.automation_may_resume);
  const isPending = state === "queued" || state === "checking";
  const cleanupOccurred = state === "recovered" && resultCode === "session-recovered";
  const invalidatesDiagnostic =
    state === "recovered" || state === "rejected" || state === "operator-required";

  let tone: RepairOutcomePresentation["tone"] = "pending";
  let headline = `Fence repair ${state}`;
  let detail =
    state === "checking"
      ? "Target is verifying the exact closed-session fence. No cleanup is confirmed yet."
      : "Repair operation is queued. Target has not checked the fence yet — no cleanup has occurred.";

  if (cleanupOccurred) {
    tone = "success";
    headline = "Closed-session fence retired";
    detail = `Retired exact closed-session fence${sessionId ? ` for ${sessionId}` : ""} (mode at check: ${modeAtCheck ?? "unknown"}; automation may resume: ${automationMayResume ? "yes" : "no"}). Mode, approvals, and budgets were unchanged; inspect diagnostics to verify subsequent progress.`;
  } else if (state === "rejected") {
    tone = "rejected";
    headline = `Fence repair rejected${resultCode ? ` (${resultCode})` : ""}`;
    detail = `The repair request was rejected${resultCode ? ` with code '${resultCode}'` : ""}. No session fence cleanup or clearance occurred. Request a fresh diagnostic inspection before attempting repair again.`;
  } else if (state === "operator-required") {
    tone = "operator-required";
    headline = `Operator action required${resultCode ? ` (${resultCode})` : ""}`;
    detail = `Remote repair did not clear the fence${resultCode ? ` (${resultCode})` : ""}. No session fence cleanup or clearance occurred; retained fence evidence was preserved for operator inspection.`;
  } else if (state === "expired") {
    tone = "expired";
    headline = `Fence repair expired${resultCode ? ` (${resultCode})` : ""}`;
    detail =
      "The repair operation expired before completion. No session fence cleanup or clearance occurred.";
  } else if (!isPending) {
    tone = "rejected";
    headline = `Fence repair did not complete (${state})`;
    detail = `Unexpected terminal repair state '${state}'${resultCode ? ` (${resultCode})` : ""}. No session fence cleanup is confirmed.`;
  }

  return {
    operationId,
    targetId: asString(op.target_id),
    state,
    resultCode,
    sessionId,
    expectedFence,
    reason,
    createdAt: asNumber(op.created_at),
    expiresAt: asNumber(op.expires_at),
    capturedAt: asNumber(resultObj?.captured_at),
    finishedAt: asNumber(op.finished_at),
    modeAtCheck,
    automationMayResume,
    isPending,
    cleanupOccurred,
    invalidatesDiagnostic,
    tone,
    headline,
    detail,
  };
}

export interface RepairDispatchFailurePresentation {
  outcome: "rejected" | "uncertain";
  headline: string;
  message: string;
  operationId?: string;
  errorCode?: string;
}

export function describeRepairDispatchFailure(params: {
  error?: string;
  errorCode?: string;
  uncertain?: boolean;
  proposalState?: string;
  operationId?: string;
}): RepairDispatchFailurePresentation {
  const isUncertain =
    params.uncertain === true ||
    params.proposalState === "uncertain" ||
    params.proposalState === "sending" ||
    (params.errorCode !== undefined
      ? isOutcomeUnknown({
          code: params.errorCode,
          message: params.error ?? "",
          retryable: false,
        })
      : params.uncertain !== false);

  if (isUncertain) {
    const rawErr =
      params.error?.trim() || "Dispatch timed out or ended without a confirmed server response.";
    const punctuated = /[.!?]$/.test(rawErr) ? rawErr : `${rawErr}.`;
    const opLabel = params.operationId ? ` (operation ${params.operationId})` : "";
    return {
      outcome: "uncertain",
      headline: "Fence repair dispatch uncertain",
      message: `Fence repair dispatch outcome is uncertain${opLabel}: ${punctuated} Foundation may have accepted the request and fence state may still change or already have changed. Do not start a new repair; reconcile the preserved operation proposal or check fresh diagnostics to confirm actual server state.`,
      operationId: params.operationId,
      errorCode: params.errorCode,
    };
  }

  const rawErr = params.error?.trim() || "Fence repair request was rejected.";
  const punctuated = /[.!?]$/.test(rawErr) ? rawErr : `${rawErr}.`;
  const message = rawErr.toLowerCase().includes("no fence cleanup")
    ? rawErr
    : `Fence repair rejected: ${punctuated} No session fence cleanup or clearance occurred.`;
  return {
    outcome: "rejected",
    headline: "Fence repair rejected",
    message,
    operationId: params.operationId,
    errorCode: params.errorCode,
  };
}
