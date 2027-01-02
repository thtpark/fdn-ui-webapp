import type { IdentityBinding, JSONValue, JSONObject, ProposalRecord, ProposalState } from "./types.js";
import { asNumber, asObject, asString, identityBindingsEqual } from "./types.js";

// The server chooses the action. Never infer success from the proposal's "accepted" state.
const actions = {
  diagnostics: "Inspection",
  "session-recovery": "Closed session recovery",
  "idle-reset": "Idle runtime reset",
  "native-restart": "Service restart",
  "work-recovery": "Work recovery",
};

const outcomes = new Map([
  ["diagnostics/refreshed/observations-collected", "Inspection finished. Review the updated diagnostics."],
  ["session-recovery/recovered/session-recovered", "Closed session recovered."],
  ["idle-reset/reset/runtime-reset", "Idle runtime reset confirmed."],
  ["native-restart/restarted/native-services-restarted", "Service restart confirmed."],
  ["work-recovery/recovered/work-rechecked", "Work eligibility rechecked."],
  ["work-recovery/recovered/review-authorized", "Fresh AI review authorized. Check progress in diagnostics."],
]);

export interface RecoveryReceipt {
  id: string;
  action: string;
  state: string;
  pending: boolean;
  detail: string;
  raw: JSONObject;
}

export function isUnresolvedRecoveryState(state: ProposalState | undefined): boolean {
  return state === "uncertain" || state === "sending";
}

export function selectRetainedRecoveryProposal(
  proposals: readonly ProposalRecord[],
  binding: IdentityBinding | undefined,
  target: string,
  preferredId?: string,
): ProposalRecord | undefined {
  if (!binding || !target) return undefined;
  let best: ProposalRecord | undefined;
  for (const proposal of proposals) {
    if (
      proposal.mutation.kind !== "agentRecovery" ||
      proposal.mutation.target !== target ||
      !identityBindingsEqual(binding, proposal.binding)
    ) {
      continue;
    }
    if (!best) {
      best = proposal;
      continue;
    }
    if (proposal.updatedAt !== best.updatedAt) {
      if (proposal.updatedAt > best.updatedAt) best = proposal;
      continue;
    }
    const proposalUnresolved = isUnresolvedRecoveryState(proposal.state);
    const bestUnresolved = isUnresolvedRecoveryState(best.state);
    if (proposalUnresolved !== bestUnresolved) {
      if (proposalUnresolved) best = proposal;
      continue;
    }
    if (proposal.createdAt !== best.createdAt) {
      if (proposal.createdAt > best.createdAt) best = proposal;
      continue;
    }
    if (preferredId && proposal.id === preferredId && best.id !== preferredId) {
      best = proposal;
    }
  }
  return best;
}

const positive = (value: JSONValue | undefined): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function hasRecoveryEvidence(op: JSONObject, result: JSONObject): boolean {
  const inspection = asObject(result.observation);
  const fence = asObject(inspection?.session_fence);
  switch (op.kind) {
    case "diagnostics":
      return !!(asObject(inspection?.health) || asObject(inspection?.provider));
    case "native-restart":
      return asObject(result.native_runtime)?.services_running === true;
    case "idle-reset":
    case "work-recovery":
      return result.mode_at_check === "ai" && positive(result.captured_at) &&
        inspection?.work_slot === "free" && inspection.session_fence == null;
    case "session-recovery":
      return inspection?.work_slot === "free" && fence?.cleanup_proven === true &&
        fence.recovery_state === "recoverable" && fence.session_id === op.session_id &&
        fence.fingerprint === op.expected_fence;
    default:
      return false;
  }
}

export function readRecoveryReceipt(
  value: JSONValue | undefined,
  requester: string,
  target: string,
  reason: string,
  original?: RecoveryReceipt,
): RecoveryReceipt | undefined {
  const op = asObject(value);
  const id = asString(op?.id);
  const kind = asString(op?.kind);
  const state = asString(op?.state);
  if (
    !op || op.version !== 1 || !id || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id) ||
    !state || !kind || !Object.hasOwn(actions, kind) ||
    op.target_id !== target || op.requester_id !== requester || op.reason !== reason ||
    !positive(op.target_generation) || !positive(op.requester_generation) ||
    !positive(op.revision) || !positive(op.created_at) || !positive(op.server_observed_at) ||
    !positive(op.expires_at) || op.expires_at - op.created_at !== 900 || op.local_model != null
  ) return;
  const hasFence = kind === "work-recovery" || kind === "session-recovery" || kind === "idle-reset";
  if (hasFence ? !/^[a-f0-9]{64}$/.test(asString(op.expected_fence) ?? "") : !!op.expected_fence) return;
  if (kind === "session-recovery" ? !asString(op.session_id) : !!op.session_id) return;
  if (original && (
    ["id", "kind", "session_id", "expected_fence", "requester_generation", "target_generation",
      "created_at", "expires_at"].some((key) => original.raw[key] !== op[key]) ||
    Number(op.revision) < Number(original.raw.revision) ||
    (original.state === "checking" && state === "queued") ||
    (!original.pending && (state === "queued" || state === "checking"))
  )) return;

  const action = actions[kind as keyof typeof actions];
  const pending = state === "queued" || state === "checking";
  if (pending) {
    if (op.result != null || op.finished_at) return;
    return { id, action, state, pending, detail: "Waiting for a verified result.", raw: op };
  }

  const result = asObject(op.result);
  const code = asString(result?.code);
  if (!result || !code || !["manual", "ai"].includes(asString(result.mode_at_check) ?? "") ||
    typeof result.automation_may_resume !== "boolean" || (asNumber(result.captured_at) ?? -1) < 0 ||
    !positive(op.finished_at) || op.finished_at < op.created_at) return;
  let detail = outcomes.get([kind, state, code].join("/"));
  if (detail && !hasRecoveryEvidence(op, result)) return;
  if (!detail && ["operator-required", "rejected", "expired"].includes(state)) {
    detail = "Check diagnostics before retrying (" + code + ").";
  }
  if (!detail) return;
  return { id, action, state, pending, detail, raw: op };
}
