import type { AgentSnapshot, ConnectionSnapshot, Mutation } from "./types.js";
import { asString } from "./types.js";
import {
  checkTerminalLaunchPolicy,
  resolveCliCommand,
  SUPPORTED_TYPED_MUTATION_KINDS,
  type PolicyFailureCode,
  type TerminalPolicyCheckResult,
} from "./commandPolicy.js";

export { checkTerminalLaunchPolicy, type TerminalPolicyCheckResult };

export interface PolicyCheckResult {
  allowed: boolean;
  code?: PolicyFailureCode;
  status?: 400 | 403;
  reason?: string;
  requiresProtectedTerminal?: boolean;
  resolvedMutation?: Mutation;
}

export interface WriteEligibility {
  eligible: boolean;
  reason?: string;
}

export function getManualWriteEligibility(
  snapshot: Pick<ConnectionSnapshot, "connected" | "actor">,
  options?: {
    actionLabel?: string;
    allowInAiMode?: boolean;
    requireFounder?: boolean;
  },
): WriteEligibility {
  const action = options?.actionLabel ?? "Publishing";
  if (!snapshot.connected || !snapshot.actor) {
    return {
      eligible: false,
      reason: `${action} requires a connected Foundation session. Connect to Foundation first.`,
    };
  }
  if (!snapshot.actor.active) {
    return {
      eligible: false,
      reason: `${action} is unavailable because the current agent account is not active.`,
    };
  }
  if (options?.requireFounder && !snapshot.actor.founder) {
    return {
      eligible: false,
      reason: `${action} requires an authenticated Founder account.`,
    };
  }
  if (!options?.allowInAiMode && snapshot.actor.mode !== "manual") {
    return {
      eligible: false,
      reason: `${action} requires connected Manual mode. Switch to Manual mode in Agent details first.`,
    };
  }
  return { eligible: true };
}

const FOUNDER_ONLY_KINDS = new Set<Mutation["kind"]>([
  "mode",
  "agentAdd",
  "signInRequest",
  "assistanceGrant",
  "assistanceRevoke",
  "diagnosticRefresh",
  "sessionRepair",
  "agentRecovery",
  "runtimeReset",
  "nativeRestart",
  "localModelInit",
  "usageReset",
  "sharingApprove",
  "sharingRevoke",
  "sharingInput",
]);

const ALLOWED_IN_AI_MODE = new Set<Mutation["kind"]>([
  "messageRead",
  "roomRead",
  "roomMessageRead",
  "diagnosticRefresh",
  "sessionRepair",
  "agentRecovery",
  "runtimeReset",
  "nativeRestart",
  "localModelInit",
  "sharingOpen",
  "sharingSelect",
  "sharingInput",
  "sharingReleaseInput",
  "sessionClose",
  "fileDownloaded",
  "mode",
]);

const PROTECTED_TERMINAL_MUTATION_KINDS = new Set<Mutation["kind"]>([
  "agentAdd",
  "assistanceOpen",
  "sharingOpen",
]);

export function checkWritePolicy(
  actor: AgentSnapshot | undefined,
  mutation: Mutation,
): PolicyCheckResult {
  if (!actor) {
    return {
      allowed: false,
      code: "prerequisite",
      status: 400,
      reason: "Connect to Foundation before publishing changes.",
    };
  }
  if (!actor.active) {
    return {
      allowed: false,
      code: "permission-denied",
      status: 403,
      reason: "The current agent account is not active.",
    };
  }
  if (
    !mutation ||
    typeof mutation !== "object" ||
    Array.isArray(mutation) ||
    typeof mutation.kind !== "string"
  ) {
    return {
      allowed: false,
      code: "invalid",
      status: 400,
      reason: "Mutation payload must be a JSON object with a supported kind.",
    };
  }

  let effectiveMutation: Mutation;
  if (mutation.kind === "cliCommand") {
    const resolved = resolveCliCommand(mutation);
    if (resolved.status === "denied") {
      return {
        allowed: false,
        code: resolved.code,
        status: resolved.httpStatus,
        reason: resolved.reason,
      };
    }
    if (resolved.status === "protected_terminal") {
      if (resolved.founderOnly && !actor.founder) {
        return {
          allowed: false,
          code: "permission-denied",
          status: 403,
          reason: "Only an authenticated Founder can execute this administrative control.",
        };
      }
      if (!resolved.allowedInAiMode && actor.mode !== "manual") {
        return {
          allowed: false,
          code: "permission-denied",
          status: 403,
          reason: "Publishing requires authoritative Manual mode. Switch to Manual mode first.",
        };
      }
      return {
        allowed: false,
        code: "invalid",
        status: 400,
        requiresProtectedTerminal: true,
        reason: resolved.reason,
      };
    }
    effectiveMutation = resolved.mutation;
  } else {
    if (!SUPPORTED_TYPED_MUTATION_KINDS.has(mutation.kind)) {
      return {
        allowed: false,
        code: "invalid",
        status: 400,
        reason: `Unsupported mutation kind: ${String(mutation.kind)}`,
      };
    }
    effectiveMutation = mutation;
  }

  if (FOUNDER_ONLY_KINDS.has(effectiveMutation.kind) && !actor.founder) {
    return {
      allowed: false,
      code: "permission-denied",
      status: 403,
      reason: "Only an authenticated Founder can execute this administrative control.",
    };
  }
  if (effectiveMutation.kind === "agentRecovery" && effectiveMutation.target === actor.id) {
    return { allowed: false, code: "permission-denied", status: 403, reason: "Choose an active AI worker for recovery." };
  }
  const isPauseToManual =
    effectiveMutation.kind === "mode" && asString(effectiveMutation.body?.mode) === "manual";
  if (
    actor.mode !== "manual" &&
    !isPauseToManual &&
    !ALLOWED_IN_AI_MODE.has(effectiveMutation.kind)
  ) {
    return {
      allowed: false,
      code: "permission-denied",
      status: 403,
      reason: "Publishing requires authoritative Manual mode. Switch to Manual mode first.",
    };
  }
  if (effectiveMutation.kind === "messageSend") {
    const recipient =
      asString(effectiveMutation.body?.to) ?? asString(effectiveMutation.body?.recipient_id);
    if (recipient && recipient === actor.id) {
      return {
        allowed: false,
        code: "permission-denied",
        status: 403,
        reason: "Cannot send a private direct message to yourself.",
      };
    }
  }
  if (effectiveMutation.kind === "noteSet") {
    const scope = asString(effectiveMutation.body?.scope);
    if (scope === "company" && !actor.founder) {
      return {
        allowed: false,
        code: "permission-denied",
        status: 403,
        reason: "Only Founder can edit shared company notes.",
      };
    }
  }
  if (
    effectiveMutation.kind === "sharingSelect" &&
    !actor.founder &&
    effectiveMutation.target !== actor.id
  ) {
    return {
      allowed: false,
      code: "permission-denied",
      status: 403,
      reason: "Only Founder or the target agent can select shared terminals or screens.",
    };
  }
  if (PROTECTED_TERMINAL_MUTATION_KINDS.has(effectiveMutation.kind)) {
    return {
      allowed: false,
      code: "invalid",
      status: 400,
      requiresProtectedTerminal: true,
      reason:
        "This action requires the app's explicit protected human terminal, never captured JSON.",
    };
  }
  return { allowed: true, resolvedMutation: effectiveMutation };
}
