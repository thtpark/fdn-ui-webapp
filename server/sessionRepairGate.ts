import type { AgentSnapshot, CLIFailure, Mutation } from "../shared/types.js";
import {
  isValidOperationId,
  validateSessionRepairAgainstDiagnostics,
  validateSessionRepairPayload,
} from "../shared/fenceRepair.js";
import type { AgentCLIAdapter } from "./cliClient.js";

export type SessionRepairGateResult =
  | { ok: true; sanitizedMutation: Mutation }
  | { ok: false; code: "invalid" | "prerequisite"; reason: string; message: string };

const NO_CLEANUP_SUFFIX = "No repair request was sent and no fence cleanup occurred.";

export async function verifySessionRepairBeforeMutate(
  cli: AgentCLIAdapter,
  actor: AgentSnapshot,
  mutation: Mutation,
): Promise<SessionRepairGateResult> {
  const payload = validateSessionRepairPayload(mutation);
  if (!payload.ok) {
    return {
      ok: false,
      code: "invalid",
      reason: payload.reason,
      message: `${payload.reason} ${NO_CLEANUP_SUFFIX}`,
    };
  }

  const inspectionID = mutation.inspectionID;
  if (!isValidOperationId(inspectionID)) {
    const reason = "Session repair requires a fresh matching diagnostic inspection ID.";
    return {
      ok: false,
      code: "prerequisite",
      reason,
      message: `${reason} ${NO_CLEANUP_SUFFIX}`,
    };
  }

  const fetchedAtMs = Date.now();
  let diagResponse;
  try {
    diagResponse = await cli.query({ kind: "operation", id: inspectionID });
  } catch (err) {
    const detail =
      (err as Partial<CLIFailure>)?.message ?? (err instanceof Error ? err.message : String(err));
    const reason = `Could not verify fresh diagnostic inspection '${inspectionID}': ${detail}`;
    return {
      ok: false,
      code: "prerequisite",
      reason,
      message: `${reason} ${NO_CLEANUP_SUFFIX}`,
    };
  }

  const check = validateSessionRepairAgainstDiagnostics({
    mutation,
    actorId: actor.id,
    diagnosticOperation: diagResponse.data,
    fetchedAtMs,
    nowMs: Date.now(),
  });
  if (!check.ok) {
    return {
      ok: false,
      code: check.code,
      reason: check.reason,
      message: `${check.reason} ${NO_CLEANUP_SUFFIX}`,
    };
  }

  return { ok: true, sanitizedMutation: check.sanitizedMutation };
}
