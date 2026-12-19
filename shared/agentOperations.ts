import type { JSONObject, JSONValue, Mutation, MutationKind, ProposalRecord } from "./types.js";
import { asBool, asNumber, asObject, asString } from "./types.js";

export const AGENT_OPERATION_MUTATION_KINDS = new Set<MutationKind>([
  "diagnosticRefresh",
  "runtimeReset",
  "sessionRepair",
  "nativeRestart",
  "localModelInit",
]);

export const AGENT_OPERATION_KIND_MAP: Partial<Record<MutationKind, string>> = {
  diagnosticRefresh: "diagnostics",
  runtimeReset: "runtime-reset",
  sessionRepair: "session-recovery",
  nativeRestart: "native-restart",
  localModelInit: "local-model-init",
};

export const TERMINAL_SUCCESS_OPERATION_STATES = new Set<string>([
  "refreshed",
  "reset",
  "recovered",
  "restarted",
  "initialized",
  "completed",
]);

export const TERMINAL_FAILURE_OPERATION_STATES = new Set<string>([
  "rejected",
  "operator-required",
  "expired",
  "failed",
]);

export type AgentOperationSource = "dispatch" | "proposal" | "lookup";

export interface TrackedAgentOperation {
  id: string;
  targetId: string;
  kind: string;
  state: string;
  reason: string;
  revision: number;
  createdAt?: number;
  expiresAt?: number;
  startedAt?: number;
  finishedAt?: number;
  serverObservedAt?: number;
  resultCode?: string;
  modeAtCheck?: string;
  automationMayResume?: boolean;
  workSlot?: string;
  providerSummary?: string;
  raw: JSONObject;
  source: AgentOperationSource;
}

export function isAgentOperationMutationKind(kind: MutationKind): boolean {
  return AGENT_OPERATION_MUTATION_KINDS.has(kind);
}

export function isAgentOperationSuccess(state: string): boolean {
  return TERMINAL_SUCCESS_OPERATION_STATES.has(state.toLowerCase());
}

export function isAgentOperationFailure(state: string): boolean {
  return TERMINAL_FAILURE_OPERATION_STATES.has(state.toLowerCase());
}

export function isAgentOperationTerminal(state: string): boolean {
  return isAgentOperationSuccess(state) || isAgentOperationFailure(state);
}

export function agentOperationStateRank(state: string): number {
  const lower = state.toLowerCase();
  if (isAgentOperationTerminal(lower)) return 2;
  if (lower === "checking") return 1;
  return 0;
}

export function agentOperationKindLabel(kind: string): string {
  switch (kind) {
    case "diagnostics":
    case "diagnosticRefresh":
      return "Diagnostic refresh";
    case "runtime-reset":
    case "runtimeReset":
      return "Runtime reset";
    case "session-recovery":
    case "sessionRepair":
      return "Session recovery";
    case "native-restart":
    case "nativeRestart":
      return "Native restart";
    case "local-model-init":
    case "localModelInit":
      return "Local model init";
    default:
      return kind || "Agent operation";
  }
}

export function parseAgentOperation(
  value: JSONValue | undefined,
  fallbackTargetId?: string,
  fallbackKind?: string,
  source: AgentOperationSource = "lookup",
): TrackedAgentOperation | null {
  const obj = asObject(value);
  if (!obj) return null;
  const id = asString(obj.id)?.trim();
  const state = asString(obj.state)?.trim();
  if (!id || !state) return null;

  const targetId =
    asString(obj.target_id)?.trim() ||
    asString(obj.agent_id)?.trim() ||
    fallbackTargetId?.trim() ||
    "";
  const kind = asString(obj.kind)?.trim() || fallbackKind?.trim() || "operation";
  const reason = asString(obj.reason) ?? "";
  const revision = asNumber(obj.revision) ?? 0;

  const resultObj = asObject(obj.result);
  const resultCode = asString(resultObj?.code) ?? asString(obj.result_code);
  const modeAtCheck = asString(resultObj?.mode_at_check);
  const automationMayResume = asBool(resultObj?.automation_may_resume);
  const obsObj = asObject(resultObj?.observation);
  const workSlot = asString(obsObj?.work_slot);
  const provObj = asObject(obsObj?.provider);
  let providerSummary: string | undefined;
  if (provObj) {
    const provider = asString(provObj.provider) ?? "provider";
    const auth = asString(provObj.authentication) ?? "unknown";
    const problem = asString(provObj.problem_code);
    providerSummary = problem ? `${provider} (${auth}, ${problem})` : `${provider} (${auth})`;
  }

  return {
    id,
    targetId,
    kind,
    state,
    reason,
    revision,
    createdAt: asNumber(obj.created_at),
    expiresAt: asNumber(obj.expires_at),
    startedAt: asNumber(obj.started_at),
    finishedAt: asNumber(obj.finished_at),
    serverObservedAt: asNumber(obj.server_observed_at),
    resultCode,
    modeAtCheck,
    automationMayResume,
    workSlot,
    providerSummary,
    raw: obj,
    source,
  };
}

function sourcePriority(source: AgentOperationSource): number {
  if (source === "lookup") return 2;
  if (source === "dispatch") return 1;
  return 0;
}

export function mergeAgentOperation(
  existing: TrackedAgentOperation,
  incoming: TrackedAgentOperation,
): TrackedAgentOperation {
  const rankDiff = agentOperationStateRank(incoming.state) - agentOperationStateRank(existing.state);
  let pickIncoming: boolean;
  if (rankDiff !== 0) {
    pickIncoming = rankDiff > 0;
  } else if (incoming.revision !== existing.revision) {
    pickIncoming = incoming.revision > existing.revision;
  } else if ((incoming.serverObservedAt ?? 0) !== (existing.serverObservedAt ?? 0)) {
    pickIncoming = (incoming.serverObservedAt ?? 0) > (existing.serverObservedAt ?? 0);
  } else if ((incoming.finishedAt ?? 0) !== (existing.finishedAt ?? 0)) {
    pickIncoming = (incoming.finishedAt ?? 0) > (existing.finishedAt ?? 0);
  } else if ((incoming.startedAt ?? 0) !== (existing.startedAt ?? 0)) {
    pickIncoming = (incoming.startedAt ?? 0) > (existing.startedAt ?? 0);
  } else {
    pickIncoming = sourcePriority(incoming.source) >= sourcePriority(existing.source);
  }

  const primary = pickIncoming ? incoming : existing;
  const secondary = pickIncoming ? existing : incoming;
  return {
    ...primary,
    targetId: primary.targetId || secondary.targetId,
    kind: primary.kind || secondary.kind,
    reason: primary.reason || secondary.reason,
    createdAt: primary.createdAt ?? secondary.createdAt,
    expiresAt: primary.expiresAt ?? secondary.expiresAt,
    startedAt: primary.startedAt ?? secondary.startedAt,
    finishedAt: primary.finishedAt ?? secondary.finishedAt,
  };
}

export function collectTargetOperations(params: {
  targetId: string;
  proposals: ProposalRecord[];
  sessionOperations?: Record<string, TrackedAgentOperation>;
  getLookupValue: (operationId: string) => JSONValue | undefined;
}): TrackedAgentOperation[] {
  const { targetId, proposals, sessionOperations = {}, getLookupValue } = params;
  if (!targetId) return [];

  const byId = new Map<string, TrackedAgentOperation>();
  const upsert = (op: TrackedAgentOperation) => {
    const prev = byId.get(op.id);
    byId.set(op.id, prev ? mergeAgentOperation(prev, op) : op);
  };

  for (const proposal of proposals) {
    if (proposal.state !== "accepted") continue;
    if (!isAgentOperationMutationKind(proposal.mutation.kind)) continue;
    const parsed = parseAgentOperation(
      proposal.result,
      proposal.mutation.target,
      AGENT_OPERATION_KIND_MAP[proposal.mutation.kind],
      "proposal",
    );
    if (parsed) upsert(parsed);
  }

  for (const op of Object.values(sessionOperations)) {
    upsert(op);
  }

  for (const [id, op] of Array.from(byId.entries())) {
    const lookupValue = getLookupValue(id);
    const looked = parseAgentOperation(lookupValue, op.targetId, op.kind, "lookup");
    if (looked && looked.id === id) {
      byId.set(id, mergeAgentOperation(op, looked));
    }
  }

  return Array.from(byId.values())
    .filter((op) => op.targetId === targetId)
    .sort((a, b) => {
      const timeDiff = (b.createdAt ?? 0) - (a.createdAt ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });
}

function canonicalizeValue(value: JSONValue | undefined): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeValue(item)).join(",")}]`;
  }
  const obj = value as JSONObject;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeValue(obj[k])}`).join(",")}}`;
}

export function sameMutationBody(a?: JSONObject, b?: JSONObject): boolean {
  return canonicalizeValue(a ?? {}) === canonicalizeValue(b ?? {});
}

export function sameMutation(a: Mutation, b: Mutation): boolean {
  return (
    a.kind === b.kind &&
    (a.target ?? "") === (b.target ?? "") &&
    a.revision === b.revision &&
    (a.localFilePath ?? "") === (b.localFilePath ?? "") &&
    (a.inspectionID ?? "") === (b.inspectionID ?? "") &&
    sameMutationBody(a.body, b.body)
  );
}

export function findProposalByIdForMutation(
  proposals: ProposalRecord[],
  operationId: string,
  mutation: Mutation,
): ProposalRecord | undefined {
  if (!operationId) return undefined;
  return proposals.find((p) => p.id === operationId && sameMutation(p.mutation, mutation));
}

export function findAcceptedProposalById(
  proposals: ProposalRecord[],
  operationId: string,
  mutation: Mutation,
): ProposalRecord | undefined {
  if (!operationId) return undefined;
  return proposals.find(
    (p) => p.id === operationId && p.state === "accepted" && sameMutation(p.mutation, mutation),
  );
}

export function findUncertainAgentOperationProposal(
  proposals: ProposalRecord[],
  targetId: string,
  kind: MutationKind,
  body?: JSONObject,
): ProposalRecord | undefined {
  if (!targetId || !isAgentOperationMutationKind(kind)) return undefined;
  return proposals.find(
    (p) =>
      (p.state === "uncertain" || p.state === "sending") &&
      p.mutation.kind === kind &&
      p.mutation.target === targetId &&
      sameMutationBody(p.mutation.body, body),
  );
}

export function createClientOperationId(): string {
  const uuid =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}_${Math.random().toString(16).slice(2, 10)}`;
  return `ui_${uuid}`;
}
