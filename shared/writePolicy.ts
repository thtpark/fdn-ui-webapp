import type { AgentSnapshot, Mutation } from "./types.js";
import { asString } from "./types.js";

export interface PolicyCheckResult {
  allowed: boolean;
  reason?: string;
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
  "sharingInput",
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
  "sharingSelect",
  "sharingInput",
  "sharingReleaseInput",
  "sessionClose",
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
  if (mutation.kind === "sharingSelect" && !actor.founder && mutation.target !== actor.id) {
    return {
      allowed: false,
      reason: "Only Founder or the target agent can select shared terminals or screens.",
    };
  }
  return { allowed: true };
}
