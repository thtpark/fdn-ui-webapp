import type { CLIFailure, JSONObject, Mutation } from "./types.js";
import { asBool, asNumber, asString } from "./types.js";

export type MentionDispositionState = "handled" | "deferred";

export interface MentionAcknowledgeBody {
  generation: number;
  state: MentionDispositionState;
}

export interface MentionTargetInfo {
  entryId: string;
  taskId?: string;
  generation?: number;
  state?: string;
  handled: boolean;
  canHandle: boolean;
}

const ALLOWED_ACKNOWLEDGE_KEYS = new Set(["generation", "state"]);

function createInvalidMentionError(message: string): Error & CLIFailure {
  const err = new Error(message) as Error & CLIFailure;
  err.code = "invalid";
  err.retryable = false;
  return err;
}

export function validateMentionTarget(target: string | undefined): string {
  const trimmed = typeof target === "string" ? target.trim() : "";
  if (!trimmed || trimmed !== target || trimmed.startsWith("-") || trimmed.includes("\0")) {
    throw createInvalidMentionError("Choose a valid entry ID.");
  }
  return trimmed;
}

export function validateMentionAcknowledgeBody(
  body: JSONObject | undefined,
): MentionAcknowledgeBody {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw createInvalidMentionError(
      "Mention acknowledgement requires generation and state ('handled' or 'deferred').",
    );
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_ACKNOWLEDGE_KEYS.has(key)) {
      throw createInvalidMentionError(`Unsupported mention acknowledgement field '${key}'.`);
    }
  }
  const generation = asNumber(body.generation);
  if (generation === undefined || !Number.isInteger(generation) || generation < 1) {
    throw createInvalidMentionError("A positive integer mention generation is required.");
  }
  const state = asString(body.state);
  if (state !== "handled" && state !== "deferred") {
    throw createInvalidMentionError("Mention state must be 'handled' or 'deferred'.");
  }
  return { generation, state };
}

export function extractMentionInfo(mention: JSONObject): MentionTargetInfo {
  const entryId = asString(mention.entry_id) ?? asString(mention.id) ?? "";
  const taskId = asString(mention.task_id);
  const rawGen = asNumber(mention.generation);
  const generation =
    rawGen !== undefined && Number.isInteger(rawGen) && rawGen >= 1 ? rawGen : undefined;
  const state = asString(mention.state);
  const handled = state !== undefined ? state !== "pending" : asBool(mention.handled) === true;
  const validTarget =
    entryId.length > 0 &&
    entryId.trim() === entryId &&
    !entryId.startsWith("-") &&
    !entryId.includes("\0");
  return {
    entryId,
    taskId,
    generation,
    state,
    handled,
    canHandle: !handled && validTarget && generation !== undefined,
  };
}

export function buildMentionAcknowledgeMutation(
  mention: JSONObject,
  state: MentionDispositionState = "handled",
): Mutation | null {
  const info = extractMentionInfo(mention);
  if (!info.entryId || info.generation === undefined) {
    return null;
  }
  try {
    const target = validateMentionTarget(info.entryId);
    const body = validateMentionAcknowledgeBody({ generation: info.generation, state });
    return {
      kind: "mentionAcknowledge",
      target,
      body: {
        generation: body.generation,
        state: body.state,
      },
    };
  } catch {
    return null;
  }
}

export function isMentionConflictError(code?: string, message?: string): boolean {
  if (code === "conflict") return true;
  const lower = (message ?? "").toLowerCase();
  return (
    lower.includes("generation changed") ||
    lower.includes("already disposed") ||
    lower.includes("conflict")
  );
}

export function formatMentionAcknowledgeError(params: {
  entryId: string;
  generation: number;
  code?: string;
  error?: string;
}): string {
  const detail = params.error?.trim() || "comment assignment, mention or body generation changed";
  if (isMentionConflictError(params.code, params.error)) {
    return `Conflict handling mention ${params.entryId} (Gen ${params.generation}): ${detail}. Mentions refreshed; any newer generation remains pending.`;
  }
  return `Could not handle mention ${params.entryId} (Gen ${params.generation}): ${params.error?.trim() || "Unknown error"}`;
}
