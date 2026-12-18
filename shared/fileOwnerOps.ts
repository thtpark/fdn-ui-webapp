import type { JSONObject, JSONValue, Mutation } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString } from "./types.js";

export const MAX_FILE_REASON_BYTES = 8192;

export type FileOwnerAction = "publish" | "grant" | "revoke" | "delete";

export interface FileReasonValidation {
  valid: boolean;
  reason: string;
  error?: string;
}

export function fileMediaType(file: JSONObject): string {
  return asString(file.media_type) ?? asString(file.mime_type) ?? "";
}

export function isFileTeamReadable(file: JSONObject): boolean {
  return asBool(file.team_readable) ?? asBool(file.published) ?? false;
}

export function isFileDeleted(file: JSONObject): boolean {
  return asString(file.state) === "deleted" || asBool(file.deleted) === true;
}

export function fileState(file: JSONObject): string {
  const state = asString(file.state);
  if (state) return state;
  return isFileDeleted(file) ? "deleted" : "ready";
}

export function fileTransferRecipient(file: JSONObject): string | undefined {
  const transferTo = asString(file.transfer_to);
  if (transferTo) return transferTo;
  const recipientId = asString(file.recipient_id);
  return recipientId || undefined;
}

export function isFileAutoDelete(file: JSONObject): boolean {
  return asBool(file.delete_after_download) ?? asBool(file.auto_delete_after_download) ?? false;
}

export function fileRevision(file: JSONObject): number | undefined {
  const rev = asNumber(file.revision);
  return rev !== undefined && rev > 0 ? rev : undefined;
}

export function isFileOwner(file: JSONObject, actorId: string | undefined): boolean {
  return Boolean(actorId && asString(file.owner_id) === actorId);
}

export function isFileRegistryCustody(file: JSONObject): boolean {
  return Boolean(asString(file.registry_id));
}

export function fileHasExplicitGrantList(file: JSONObject): boolean {
  return Array.isArray(file.shared_with);
}

export function fileSharedWith(file: JSONObject): string[] {
  return (asArray(file.shared_with) ?? [])
    .map((x) => asString(x) ?? "")
    .filter(Boolean);
}

export function isFileSharedWithActor(file: JSONObject, actorId: string | undefined): boolean {
  if (!actorId || isFileDeleted(file)) return false;
  if (fileHasExplicitGrantList(file)) {
    return fileSharedWith(file).includes(actorId);
  }
  return asString(file.owner_id) !== actorId && !isFileTeamReadable(file);
}

export function fileAccessLabel(
  file: JSONObject,
  resolveLabel?: (id: string) => string,
): string {
  if (isFileTeamReadable(file)) return "Team-readable";
  const transferTo = fileTransferRecipient(file);
  if (transferTo) {
    return resolveLabel ? `Direct transfer (${resolveLabel(transferTo)})` : "Direct transfer";
  }
  return "Private / Explicit grants";
}

export function fileShortAccessBadge(file: JSONObject): string {
  if (isFileDeleted(file)) return "Deleted";
  if (isFileTeamReadable(file)) return "Team";
  if (fileTransferRecipient(file)) return "Transfer";
  return "Private";
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function validateFileOwnerReason(
  raw: string,
  action: FileOwnerAction,
): FileReasonValidation {
  const reason = raw.trim();
  if (!reason) {
    const messages: Record<FileOwnerAction, string> = {
      publish: "Enter a reason before publishing this file to the team.",
      grant: "Enter a reason before granting read access.",
      revoke: "Enter a reason before revoking read access.",
      delete: "Enter a reason before deleting file bytes.",
    };
    return { valid: false, reason: "", error: messages[action] };
  }
  if (reason.includes("\0")) {
    return { valid: false, reason: "", error: "Reason cannot contain NUL characters." };
  }
  if (utf8ByteLength(reason) > MAX_FILE_REASON_BYTES) {
    return {
      valid: false,
      reason: "",
      error: `Reason must be ${MAX_FILE_REASON_BYTES} bytes or fewer.`,
    };
  }
  return { valid: true, reason };
}

export function buildFilePublishMutation(
  fileId: string,
  reason: string,
  expectedRevision?: number,
): Mutation {
  return {
    kind: "filePublish",
    target: fileId,
    ...(expectedRevision !== undefined && expectedRevision > 0 ? { revision: expectedRevision } : {}),
    body: { reason },
  };
}

export function buildFileGrantMutation(
  fileId: string,
  agentId: string,
  revoke: boolean,
  reason: string,
  expectedRevision?: number,
): Mutation {
  return {
    kind: "fileGrant",
    target: fileId,
    ...(expectedRevision !== undefined && expectedRevision > 0 ? { revision: expectedRevision } : {}),
    body: {
      agent_id: agentId,
      revoke,
      reason,
    },
  };
}

export function buildFileDeleteMutation(
  fileId: string,
  reason: string,
  expectedRevision?: number,
): Mutation {
  return {
    kind: "fileDelete",
    target: fileId,
    ...(expectedRevision !== undefined && expectedRevision > 0 ? { revision: expectedRevision } : {}),
    body: { reason },
  };
}

export function formatFileOwnerOutcome(params: {
  action: FileOwnerAction;
  fileName: string;
  actorLabel?: string;
  agentId?: string;
  previousRevision?: number;
  result: JSONValue | undefined;
}): { kind: "success" | "warning"; message: string; nextRevision?: number } {
  const updated = asObject(params.result);
  const nextRevision = updated ? fileRevision(updated) : undefined;
  const revSuffix =
    nextRevision !== undefined
      ? params.previousRevision !== undefined && nextRevision > params.previousRevision
        ? ` (rev ${params.previousRevision} -> rev ${nextRevision})`
        : ` (rev ${nextRevision})`
      : "";

  if (!updated) {
    return {
      kind: "warning",
      message: `Server accepted ${params.action} for ${params.fileName}, but returned no updated file metadata.`,
    };
  }

  switch (params.action) {
    case "publish": {
      if (!isFileTeamReadable(updated)) {
        return {
          kind: "warning",
          message: `Server responded to publish for ${params.fileName}, but team_readable is still false${revSuffix}.`,
          nextRevision,
        };
      }
      if (
        params.previousRevision !== undefined &&
        nextRevision !== undefined &&
        nextRevision === params.previousRevision
      ) {
        return {
          kind: "success",
          message: `${params.fileName} was already published to the entire team (unchanged at rev ${nextRevision}).`,
          nextRevision,
        };
      }
      return {
        kind: "success",
        message: `Published ${params.fileName} to the entire team${revSuffix}.`,
        nextRevision,
      };
    }
    case "grant": {
      const target = params.actorLabel || params.agentId || "the selected actor";
      if (
        params.previousRevision !== undefined &&
        nextRevision !== undefined &&
        nextRevision === params.previousRevision
      ) {
        return {
          kind: "success",
          message: `${target} already had read access to ${params.fileName} (unchanged at rev ${nextRevision}).`,
          nextRevision,
        };
      }
      if (
        params.agentId &&
        fileHasExplicitGrantList(updated) &&
        !fileSharedWith(updated).includes(params.agentId)
      ) {
        return {
          kind: "warning",
          message: `Server responded to grant for ${target} on ${params.fileName}, but the actor is not listed in returned grants${revSuffix}.`,
          nextRevision,
        };
      }
      return {
        kind: "success",
        message: `Granted read access on ${params.fileName} to ${target}${revSuffix}.`,
        nextRevision,
      };
    }
    case "revoke": {
      const target = params.actorLabel || params.agentId || "the selected actor";
      if (
        params.previousRevision !== undefined &&
        nextRevision !== undefined &&
        nextRevision === params.previousRevision
      ) {
        return {
          kind: "success",
          message: `${target} did not have an active read grant on ${params.fileName} (unchanged at rev ${nextRevision}).`,
          nextRevision,
        };
      }
      if (
        params.agentId &&
        fileHasExplicitGrantList(updated) &&
        fileSharedWith(updated).includes(params.agentId)
      ) {
        return {
          kind: "warning",
          message: `Server responded to revoke for ${target} on ${params.fileName}, but the actor is still listed in returned grants${revSuffix}.`,
          nextRevision,
        };
      }
      return {
        kind: "success",
        message: `Revoked read access on ${params.fileName} for ${target}${revSuffix}.`,
        nextRevision,
      };
    }
    case "delete": {
      const state = fileState(updated);
      if (!isFileDeleted(updated)) {
        return {
          kind: "warning",
          message: `Server responded to delete for ${params.fileName}, but returned state '${state}'${revSuffix}.`,
          nextRevision,
        };
      }
      return {
        kind: "success",
        message: `Deleted live bytes for ${params.fileName} (state: ${state}${nextRevision !== undefined ? `, rev ${nextRevision}` : ""}). Metadata and receipts remain in Recently Deleted.`,
        nextRevision,
      };
    }
  }
}

export function formatFileOwnerError(params: {
  action: FileOwnerAction;
  message?: string;
  code?: string;
}): string {
  const detail = (params.message ?? "").trim() || `Failed to ${params.action} file.`;
  const sentence = /[.!?]$/.test(detail) ? detail : `${detail}.`;
  const lower = detail.toLowerCase();
  const code = params.code;

  if (
    code === "permission-denied" ||
    lower.includes("only the file's owner") ||
    lower.includes("immutable registry custody") ||
    lower.includes("permission")
  ) {
    return `Permission denied: ${sentence} Displayed ownership and access were not changed.`;
  }
  if (
    code === "conflict" ||
    lower.includes("revision changed") ||
    lower.includes("stale")
  ) {
    return `Stale revision: ${sentence} Displayed ownership and access were not changed.`;
  }
  if (code === "invalid") {
    return `Invalid request: ${sentence}`;
  }
  if (code === "prerequisite") {
    return `Action unavailable: ${sentence}`;
  }
  if (code === "not-found") {
    return `Not found: ${sentence}`;
  }
  return `${sentence} Displayed ownership and access were not changed.`;
}
