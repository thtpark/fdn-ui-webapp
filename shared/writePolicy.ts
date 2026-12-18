import type { AgentSnapshot, ConnectionSnapshot, Mutation } from "./types.js";
import { asString } from "./types.js";

export interface PolicyCheckResult {
  allowed: boolean;
  reason?: string;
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
  "runtimeReset",
  "nativeRestart",
  "localModelInit",
  "usageReset",
  "sharingApprove",
  "sharingRevoke",
]);

const ALLOWED_IN_AI_MODE = new Set<Mutation["kind"]>([
  "messageRead",
  "roomRead",
  "roomMessageRead",
  "diagnosticRefresh",
  "sessionRepair",
  "runtimeReset",
  "nativeRestart",
  "localModelInit",
  "sharingOpen",
  "sharingInput",
  "sharingReleaseInput",
  "fileDownloaded",
  "mode",
]);

export function checkWritePolicy(
  actor: AgentSnapshot | undefined,
  mutation: Mutation,
): PolicyCheckResult {
  if (!actor) {
    return { allowed: false, reason: "Connect to Foundation before publishing changes." };
  }
  if (!actor.active) {
    return { allowed: false, reason: "The current agent account is not active." };
  }
  if (FOUNDER_ONLY_KINDS.has(mutation.kind) && !actor.founder) {
    return {
      allowed: false,
      reason: "Only an authenticated Founder can execute this administrative control.",
    };
  }
  const isPauseToManual =
    mutation.kind === "mode" && asString(mutation.body?.mode) === "manual";
  if (actor.mode !== "manual" && !isPauseToManual && !ALLOWED_IN_AI_MODE.has(mutation.kind)) {
    return {
      allowed: false,
      reason: "Publishing requires authoritative Manual mode. Switch to Manual mode first.",
    };
  }
  if (mutation.kind === "messageSend") {
    const recipient = asString(mutation.body?.to) ?? asString(mutation.body?.recipient_id);
    if (recipient && recipient === actor.id) {
      return {
        allowed: false,
        reason: "Cannot send a private direct message to yourself.",
      };
    }
  }
  if (mutation.kind === "noteSet") {
    const scope = asString(mutation.body?.scope);
    if (scope === "company" && !actor.founder) {
      return {
        allowed: false,
        reason: "Only Founder can edit shared company notes.",
      };
    }
  }
  return { allowed: true };
}
