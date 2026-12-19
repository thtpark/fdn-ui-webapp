import type { JSONObject, JSONValue, ReadQuery } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString, extractItems } from "./types.js";

export const INBOX_QUERY: ReadQuery = { kind: "inbox", limit: 50 };

const PROTECTED_ALERT_KINDS = new Set([
  "authentication",
  "authentication-refresh",
  "permission",
  "session",
]);

export interface InboxPartition {
  alerts: JSONObject[];
  ordinary: JSONObject[];
  totalScoped: number;
}

export function inboxMessageId(msg: JSONObject): string | undefined {
  const id = asString(msg.id)?.trim();
  return id || undefined;
}

export function inboxMessageSenderId(msg: JSONObject): string {
  return asString(msg.sender_id)?.trim() || asString(msg.from)?.trim() || "";
}

export function inboxMessageRecipientId(msg: JSONObject): string {
  return asString(msg.recipient_id)?.trim() || asString(msg.to)?.trim() || "";
}

export function isRuntimeControlMessage(msg: JSONObject): boolean {
  const kind = (asString(msg.kind) ?? "").trim().toLowerCase();
  return kind === "agent-operation" || asObject(msg.agent_operation) !== undefined;
}

export function isProtectedInboxAlert(msg: JSONObject): boolean {
  if (isRuntimeControlMessage(msg)) return false;
  if (asObject(msg.help_scope) !== undefined) return true;
  if (asObject(msg.help) !== undefined) return true;
  if (asObject(msg.authentication_refresh) !== undefined) return true;
  const kind = (asString(msg.kind) ?? "").trim().toLowerCase();
  if (PROTECTED_ALERT_KINDS.has(kind)) return true;
  const id = inboxMessageId(msg) ?? "";
  if (id.startsWith("message_help_")) return true;
  return false;
}

export function inboxAlertProvider(msg: JSONObject): string | undefined {
  const candidates = [
    asString(asObject(msg.help_scope)?.provider),
    asString(asObject(msg.help)?.provider),
    asString(asObject(msg.authentication_refresh)?.provider),
  ];
  for (const c of candidates) {
    const trimmed = c?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function inboxAlertCategoryLabel(msg: JSONObject): string {
  const scopeKind = (asString(asObject(msg.help_scope)?.kind) ?? "").trim().toLowerCase();
  const helpPurpose = (asString(asObject(msg.help)?.purpose) ?? "").trim().toLowerCase();
  const msgKind = (asString(msg.kind) ?? "").trim().toLowerCase();

  if (
    scopeKind === "provider_sign_in" ||
    helpPurpose === "authentication" ||
    msgKind === "authentication" ||
    msgKind === "authentication-refresh" ||
    asObject(msg.authentication_refresh) !== undefined
  ) {
    return "Sign-in alert";
  }
  if (msgKind === "permission") return "Permission alert";
  if (helpPurpose === "sharing") return "Sharing help";
  if (helpPurpose === "terminal") return "Terminal help";
  return "Handoff alert";
}

export function inboxMessageKindLabel(msg: JSONObject): string | undefined {
  if (asObject(msg.announcement) !== undefined) return "Announcement";
  const kind = (asString(msg.kind) ?? "").trim().toLowerCase();
  if (asObject(msg.request) !== undefined || kind === "request") return "Request";
  if (asObject(msg.request_update) !== undefined) return "Request update";
  if (asObject(msg.file_download) !== undefined) return "File receipt";
  if (kind === "health") return "Health";
  return undefined;
}

export function inboxMessageAttachmentIds(msg: JSONObject): string[] {
  return (asArray(msg.attachments) ?? [])
    .map((entry) => asString(asObject(entry)?.id)?.trim() ?? asString(entry)?.trim() ?? "")
    .filter(Boolean);
}

export function inboxMessageContent(msg: JSONObject): string {
  const body = asString(msg.body) ?? "";
  if (body.trim().length > 0) return body;
  if (inboxMessageAttachmentIds(msg).length > 0) return "(Attachment only)";
  return "(No message content)";
}

export function inboxMessageIsUnread(msg: JSONObject): boolean {
  const readAt = asNumber(msg.read_at);
  if (readAt !== undefined && readAt > 0) return false;
  if (asBool(msg.handled) === true) return false;
  const state = (asString(msg.state) ?? "").trim().toLowerCase();
  if (state === "handled" || state === "stale" || state === "expired") return false;
  return true;
}

function compareNewestFirst(a: JSONObject, b: JSONObject): number {
  const ta = asNumber(a.created_at) ?? 0;
  const tb = asNumber(b.created_at) ?? 0;
  if (tb !== ta) return tb - ta;
  const ida = inboxMessageId(a) ?? "";
  const idb = inboxMessageId(b) ?? "";
  return idb.localeCompare(ida);
}

export function partitionInboxMessages(
  value: JSONValue | undefined,
  actorId?: string,
): InboxPartition {
  const normalizedActor = actorId?.trim() ?? "";
  if (!normalizedActor) {
    return { alerts: [], ordinary: [], totalScoped: 0 };
  }

  const rawItems = extractItems(value);
  const seenIds = new Set<string>();
  const alerts: JSONObject[] = [];
  const ordinary: JSONObject[] = [];

  for (const item of rawItems) {
    if (isRuntimeControlMessage(item)) continue;

    const recipientId = inboxMessageRecipientId(item);
    if (recipientId && recipientId !== normalizedActor) continue;

    const id = inboxMessageId(item);
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }

    if (isProtectedInboxAlert(item)) {
      alerts.push(item);
    } else {
      ordinary.push(item);
    }
  }

  alerts.sort(compareNewestFirst);
  ordinary.sort(compareNewestFirst);

  return {
    alerts,
    ordinary,
    totalScoped: alerts.length + ordinary.length,
  };
}
