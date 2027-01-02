import type { JSONObject } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString } from "./types.js";

export const ALERT_SCHEMA_VERSION = 1;
export const ALERT_WINDOW_SECONDS = 300;
export const MAX_ALERT_GROUP_DETAILS = 16;

export type AlertSeverity = "info" | "warning" | "critical";
export type AlertActionableState = "active" | "action-required" | "protected-handoff" | "resolved";

export interface AlertSemanticKeyInput {
  recipientScope: string;
  affectedAgentId: string;
  cause: string;
  episodeKey: string;
  taskOrAction: string;
  severity: string;
  actionableState: string;
}

export interface AlertOccurrenceDetail {
  eventId: string;
  incidentId?: string;
  observedAt: number;
  summary: string;
  taskId?: string;
  projectId?: string;
}

export interface AlertProtectedAction {
  messageId: string;
  kind: string;
  agentId: string;
  provider?: string;
  mode?: string;
  purpose?: string;
  reason?: string;
  taskId?: string;
  projectId?: string;
  screenId?: string;
  expiresAt?: number;
  serverObservedAt?: number;
  state: string;
  expired: boolean;
}

export interface AlertGroupItem {
  groupId: string;
  semanticKey: string;
  recipientScope: string;
  affectedAgentId: string;
  cause: string;
  episodeKey: string;
  taskOrAction: string;
  severity: AlertSeverity;
  actionableState: AlertActionableState;
  occurrenceCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  windowStartAt: number;
  windowEndAt: number;
  latestEventId: string;
  details: AlertOccurrenceDetail[];
  sourceMessageIds: string[];
  sourceMessages: JSONObject[];
  primaryMessageId: string;
  latestBody: string;
  state: string;
  unreadItemCount: number;
  isUnread: boolean;
  isLegacyUngrouped: boolean;
  isProtectedHandoff: boolean;
  protectedActions: AlertProtectedAction[];
  taskId?: string;
  projectId?: string;
}

export interface AlertGroupingSummary {
  groups: AlertGroupItem[];
  deduplicatedMessages: JSONObject[];
  totalGroups: number;
  unreadGroups: number;
  totalSourceItems: number;
  unreadItems: number;
  totalOccurrences: number;
  protectedHandoffCount: number;
  reconciledGroupIds: Record<string, string>;
}

export interface GroupAlertMessagesOptions {
  viewerId?: string;
  previousGroups?: readonly AlertGroupItem[];
  preferredGroupIds?: ReadonlySet<string>;
}

// Pure synchronous FIPS 180-4 SHA-256 over UTF-8 bytes so browser, Electron,
// Node server, and tests share deterministic canonical key digests.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

export function alertRecipientScope(recipientId: string, accessScope = "private"): string {
  const scope = accessScope.trim().toLowerCase() || "private";
  return `recipient:${recipientId.trim()}|scope:${scope}`;
}

export function normalizeAlertSeverity(raw: string): AlertSeverity {
  switch (raw.trim().toLowerCase()) {
    case "critical":
    case "urgent":
    case "error":
    case "high":
      return "critical";
    case "warning":
    case "warn":
    case "medium":
      return "warning";
    default:
      return "info";
  }
}

export function normalizeAlertActionableState(raw: string): AlertActionableState {
  switch (raw.trim().toLowerCase()) {
    case "resolved":
    case "recovered":
    case "settled":
      return "resolved";
    case "protected-handoff":
    case "protected":
    case "handoff":
      return "protected-handoff";
    case "action-required":
    case "actionable":
      return "action-required";
    default:
      return "active";
  }
}

export function canonicalAlertSemanticKey(input: AlertSemanticKeyInput): {
  canonicalJson: string;
  semanticKey: string;
} {
  const tuple = [
    input.recipientScope.trim(),
    input.affectedAgentId.trim(),
    input.cause.trim().toLowerCase(),
    input.episodeKey.trim(),
    input.taskOrAction.trim(),
    normalizeAlertSeverity(input.severity),
    normalizeAlertActionableState(input.actionableState),
  ];
  const canonicalJson = JSON.stringify(tuple);
  return {
    canonicalJson,
    semanticKey: sha256Hex(canonicalJson),
  };
}

export function alertGroupId(semanticKey: string, windowStartAt: number): string {
  const digest = sha256Hex(`${semanticKey.trim()}|${Math.trunc(windowStartAt)}`);
  return `alertgrp_${digest.slice(0, 32)}`;
}

const PROTECTED_KINDS = new Set(["authentication", "authentication-refresh", "permission"]);

export function isProtectedAlertMessage(msg: JSONObject): boolean {
  const kind = (asString(msg.kind) ?? "").trim().toLowerCase();
  const id = (asString(msg.id) ?? "").trim();
  if (PROTECTED_KINDS.has(kind)) return true;
  if (kind === "session" && (id.startsWith("message_help_") || asObject(msg.help) !== undefined)) {
    return true;
  }
  if (
    asObject(msg.help) !== undefined ||
    asObject(msg.help_scope) !== undefined ||
    asObject(msg.authentication_refresh) !== undefined
  ) {
    return true;
  }
  const alertObj = asObject(msg.alert);
  if (
    alertObj &&
    normalizeAlertActionableState(asString(alertObj.actionable_state) ?? "") === "protected-handoff"
  ) {
    return true;
  }
  return false;
}

export function isAlertMessage(msg: JSONObject): boolean {
  if (asObject(msg.alert) !== undefined) return true;
  const kind = (asString(msg.kind) ?? "").trim().toLowerCase();
  if (kind === "health") return true;
  return isProtectedAlertMessage(msg);
}

export function isAlertMessageUnread(msg: JSONObject): boolean {
  const readAt = asNumber(msg.read_at);
  return readAt === undefined || readAt <= 0;
}

function alertMetricOf(msg: JSONObject): { count: number; lastSeen: number; hasAlert: boolean } {
  const alert = asObject(msg.alert);
  if (!alert) {
    return {
      count: 1,
      lastSeen: asNumber(msg.created_at) ?? 0,
      hasAlert: false,
    };
  }
  return {
    count: Math.max(1, Math.trunc(asNumber(alert.occurrence_count) ?? 1)),
    lastSeen: asNumber(alert.last_seen_at) ?? asNumber(msg.created_at) ?? 0,
    hasAlert: true,
  };
}

function mergeDuplicateAlertMessage(existing: JSONObject, incoming: JSONObject): JSONObject {
  const revExisting = asNumber(existing.revision) ?? 0;
  const revIncoming = asNumber(incoming.revision) ?? 0;

  let dispositionSource = existing;
  if (revIncoming > revExisting) {
    dispositionSource = incoming;
  } else if (revIncoming === revExisting) {
    const existingRead = asNumber(existing.read_at) ?? 0;
    const incomingRead = asNumber(incoming.read_at) ?? 0;
    const existingObs = asNumber(existing.server_observed_at) ?? 0;
    const incomingObs = asNumber(incoming.server_observed_at) ?? 0;
    if (incomingRead > existingRead || (incomingRead === existingRead && incomingObs > existingObs)) {
      dispositionSource = incoming;
    }
  }

  const mExisting = alertMetricOf(existing);
  const mIncoming = alertMetricOf(incoming);
  let payloadSource = existing;
  if (mIncoming.hasAlert && !mExisting.hasAlert) {
    payloadSource = incoming;
  } else if (mIncoming.hasAlert === mExisting.hasAlert) {
    if (
      mIncoming.count > mExisting.count ||
      (mIncoming.count === mExisting.count && mIncoming.lastSeen > mExisting.lastSeen) ||
      (mIncoming.count === mExisting.count &&
        mIncoming.lastSeen === mExisting.lastSeen &&
        revIncoming > revExisting)
    ) {
      payloadSource = incoming;
    }
  }

  const merged: JSONObject = {
    ...payloadSource,
    revision: dispositionSource.revision ?? payloadSource.revision ?? 0,
  };
  if (dispositionSource.state !== undefined) merged.state = dispositionSource.state;
  if (dispositionSource.read_at !== undefined) merged.read_at = dispositionSource.read_at;
  else if (revIncoming > revExisting && existing.read_at !== undefined && incoming.read_at === undefined) {
    delete merged.read_at;
  }
  if (dispositionSource.server_observed_at !== undefined) {
    merged.server_observed_at = dispositionSource.server_observed_at;
  }
  // Preserve fixed expiry (never extend on refresh/replay)
  const expExisting = asNumber(existing.expires_at) ?? 0;
  const expIncoming = asNumber(incoming.expires_at) ?? 0;
  if (expExisting > 0 && expIncoming > 0) {
    merged.expires_at = Math.min(expExisting, expIncoming);
  } else if (expExisting > 0) {
    merged.expires_at = expExisting;
  } else if (expIncoming > 0) {
    merged.expires_at = expIncoming;
  }
  return merged;
}

export function deduplicateAlertMessages(
  sources: readonly (JSONObject | readonly JSONObject[])[],
): JSONObject[] {
  const byId = new Map<string, JSONObject>();
  const anonymous: JSONObject[] = [];
  for (const entry of sources) {
    const list = Array.isArray(entry) ? entry : [entry];
    for (const msg of list) {
      if (!isAlertMessage(msg)) continue;
      const id = (asString(msg.id) ?? "").trim();
      if (!id) {
        anonymous.push(msg);
        continue;
      }
      const prev = byId.get(id);
      if (!prev) {
        byId.set(id, msg);
      } else {
        byId.set(id, mergeDuplicateAlertMessage(prev, msg));
      }
    }
  }
  return [...byId.values(), ...anonymous];
}

function parseDetailsArray(raw: unknown): AlertOccurrenceDetail[] {
  const arr = asArray(raw as JSONObject["details"]);
  if (!arr) return [];
  const out: AlertOccurrenceDetail[] = [];
  for (const item of arr) {
    const obj = asObject(item);
    if (!obj) continue;
    const eventId = asString(obj.event_id) ?? "";
    const observedAt = asNumber(obj.observed_at) ?? 0;
    const summary = asString(obj.summary) ?? "";
    out.push({
      eventId,
      incidentId: asString(obj.incident_id) || undefined,
      observedAt,
      summary,
      taskId: asString(obj.task_id) || undefined,
      projectId: asString(obj.project_id) || undefined,
    });
  }
  return out;
}

function boundDetails(details: AlertOccurrenceDetail[]): AlertOccurrenceDetail[] {
  const dedup = new Map<string, AlertOccurrenceDetail>();
  for (const d of details) {
    const key = d.eventId || `${d.observedAt}:${d.incidentId ?? ""}:${d.summary}`;
    if (!dedup.has(key)) {
      dedup.set(key, d);
    }
  }
  const sorted = Array.from(dedup.values()).sort((a, b) => {
    if (a.observedAt !== b.observedAt) return a.observedAt - b.observedAt;
    return a.eventId.localeCompare(b.eventId);
  });
  if (sorted.length <= MAX_ALERT_GROUP_DETAILS) return sorted;
  return [sorted[0], ...sorted.slice(sorted.length - (MAX_ALERT_GROUP_DETAILS - 1))];
}

function extractTaskAndProject(
  taskOrAction: string,
  details: readonly AlertOccurrenceDetail[],
  msg: JSONObject,
): { taskId?: string; projectId?: string } {
  const help = asObject(msg.help);
  let taskId = asString(help?.task_id) || undefined;
  let projectId = asString(help?.project_id) || undefined;
  for (const d of details) {
    if (!taskId && d.taskId) taskId = d.taskId;
    if (!projectId && d.projectId) projectId = d.projectId;
  }
  if (!taskId) {
    const m = taskOrAction.match(/(task_[A-Za-z0-9_-]+)/);
    if (m) taskId = m[1];
  }
  if (!projectId) {
    const m = taskOrAction.match(/(project_[A-Za-z0-9_-]+)/);
    if (m) projectId = m[1];
  }
  return { taskId, projectId };
}

function extractProtectedAction(msg: JSONObject, affectedAgentId: string): AlertProtectedAction | null {
  if (!isProtectedAlertMessage(msg)) return null;
  const id = (asString(msg.id) ?? "").trim();
  const kind = (asString(msg.kind) ?? "").trim().toLowerCase() || (asObject(msg.help_scope) ? "help_scope" : "protected-handoff");
  const help = asObject(msg.help);
  const helpScope = asObject(msg.help_scope);
  const authRefresh = asObject(msg.authentication_refresh);
  const agentId =
    affectedAgentId ||
    (asString(msg.sender_id) ?? asString(msg.from) ?? "").trim();
  const provider =
    asString(help?.provider) ??
    asString(helpScope?.provider) ??
    asString(authRefresh?.provider) ??
    undefined;
  const mode = asString(help?.mode) ?? asString(helpScope?.mode) ?? undefined;
  const purpose = asString(help?.purpose) ?? asString(helpScope?.kind) ?? undefined;
  const reason =
    asString(help?.reason) ??
    asString(authRefresh?.reason) ??
    asString(msg.body) ??
    undefined;
  const expiresAt = asNumber(msg.expires_at) ?? asNumber(helpScope?.expires_at);
  const serverObservedAt = asNumber(msg.server_observed_at);
  const state = (asString(msg.state) ?? "pending").trim().toLowerCase();
  const expired =
    state === "expired" ||
    (expiresAt !== undefined &&
      expiresAt > 0 &&
      serverObservedAt !== undefined &&
      serverObservedAt >= expiresAt);

  return {
    messageId: id,
    kind,
    agentId,
    provider,
    mode,
    purpose,
    reason,
    taskId: asString(help?.task_id) || undefined,
    projectId: asString(help?.project_id) || undefined,
    screenId: asString(help?.screen_id) || undefined,
    expiresAt: expiresAt && expiresAt > 0 ? expiresAt : undefined,
    serverObservedAt: serverObservedAt && serverObservedAt > 0 ? serverObservedAt : undefined,
    state,
    expired,
  };
}

interface LegacyInference {
  recipientScope: string;
  affectedAgentId: string;
  cause: string;
  episodeKey: string;
  taskOrAction: string;
  severity: AlertSeverity;
  actionableState: AlertActionableState;
  semanticKey: string;
  incidentId?: string;
  taskId?: string;
  projectId?: string;
  summary: string;
  preserveDistinct: boolean;
}

function inferLegacyAlertFields(msg: JSONObject, viewerId: string): LegacyInference {
  const id = (asString(msg.id) ?? "").trim();
  const kind = (asString(msg.kind) ?? "").trim().toLowerCase();
  const body = asString(msg.body) ?? "";
  const createdAt = asNumber(msg.created_at) ?? 0;
  const recipientId = (asString(msg.recipient_id) ?? asString(msg.to) ?? viewerId).trim();
  const senderId = (asString(msg.sender_id) ?? asString(msg.from) ?? "").trim();
  const nonSelfSenderId = senderId && senderId !== recipientId ? senderId : "";
  const recipientScope = alertRecipientScope(recipientId, "private");
  const urgent = asBool(msg.urgent) === true;

  if (isProtectedAlertMessage(msg)) {
    const action = extractProtectedAction(msg, nonSelfSenderId || senderId);
    const provider = action?.provider?.trim().toLowerCase();
    const purpose = action?.purpose?.trim().toLowerCase();
    const causeBase = kind || (asObject(msg.help_scope) ? "authentication" : "protected-handoff");
    const cause = provider ? `${causeBase}:${provider}` : purpose ? `${causeBase}:${purpose}` : causeBase;
    const episodeKey = `notice:${id}`;
    const taskOrAction = action?.taskId
      ? `task:${action.taskId}:notice:${id}`
      : provider
        ? `provider:${provider}:notice:${id}`
        : `notice:${id}`;
    const { semanticKey } = canonicalAlertSemanticKey({
      recipientScope,
      affectedAgentId: nonSelfSenderId || senderId,
      cause,
      episodeKey,
      taskOrAction,
      severity: "critical",
      actionableState: "protected-handoff",
    });
    return {
      recipientScope,
      affectedAgentId: nonSelfSenderId || senderId,
      cause,
      episodeKey,
      taskOrAction,
      severity: "critical",
      actionableState: "protected-handoff",
      semanticKey,
      taskId: action?.taskId,
      projectId: action?.projectId,
      summary: action?.reason || body.slice(0, 160),
      preserveDistinct: true,
    };
  }

  const buildInference = (params: {
    affectedAgentId: string;
    cause: string;
    episodeKey: string;
    taskOrAction: string;
    severity: AlertSeverity;
    actionableState: AlertActionableState;
    incidentId?: string;
    taskId?: string;
    projectId?: string;
    summary: string;
    preserveDistinct: boolean;
  }): LegacyInference => {
    const { semanticKey } = canonicalAlertSemanticKey({
      recipientScope,
      affectedAgentId: params.affectedAgentId,
      cause: params.cause,
      episodeKey: params.episodeKey,
      taskOrAction: params.taskOrAction,
      severity: params.severity,
      actionableState: params.actionableState,
    });
    return {
      recipientScope,
      ...params,
      semanticKey,
    };
  };

  // 1. Legacy health monitor observation (Foundation server health observation for <agent>: ... Reason: <reason>.)
  const obsAgentMatch = body.match(/observation for ([A-Za-z0-9_:-]+):/i);
  const reasonMatch = body.match(/Reason:\s*([^.;\n]+)/i);
  if (obsAgentMatch && reasonMatch) {
    const affectedAgentId = obsAgentMatch[1].trim() || nonSelfSenderId;
    const cause = reasonMatch[1].trim().toLowerCase();
    const taskMatch = body.match(/Current task scope:\s*([^.;\n]+)/i);
    const rawTaskScope = taskMatch ? taskMatch[1].trim() : "";
    const taskId = rawTaskScope.startsWith("task_") ? rawTaskScope : undefined;
    const taskOrAction = taskId
      ? `task:${taskId}`
      : rawTaskScope || (affectedAgentId ? `agent:${affectedAgentId}` : "");
    const incidentMatch = body.match(/\((incident_[^)\s]+)\)/);
    const incidentId = incidentMatch ? incidentMatch[1] : undefined;
    const isResolved =
      /observed recovery or transition/i.test(body) ||
      (!urgent && cause === "within-phase-deadline");

    let severity: AlertSeverity;
    let actionableState: AlertActionableState;
    if (isResolved) {
      severity = "info";
      actionableState = "resolved";
    } else if (
      cause.startsWith("invocation-uncertain") ||
      cause.startsWith("authentication-required")
    ) {
      severity = "critical";
      actionableState = "action-required";
    } else {
      severity = urgent ? "warning" : "info";
      actionableState = "active";
    }

    return buildInference({
      affectedAgentId,
      cause,
      episodeKey: `legacy:${kind || "health"}:${taskOrAction || affectedAgentId || "general"}`,
      taskOrAction,
      severity,
      actionableState,
      incidentId,
      taskId,
      summary: incidentId
        ? `${isResolved ? "recovered" : "active"} incident (${incidentId}): ${cause}`
        : `${isResolved ? "recovered" : "active"}: ${cause}`,
      preserveDistinct: false,
    });
  }

  // 2. Legacy work supervision notice (Worker @<agent> has waiting work with no completed action ...)
  const supervisionMatch = body.match(
    /^Worker @([A-Za-z0-9_:-]+) has waiting work with no completed action/i,
  );
  if (supervisionMatch) {
    const affectedAgentId = supervisionMatch[1].trim();
    const projectMatch = body.match(/Check project @([A-Za-z0-9_:-]+)/i);
    const projectId = projectMatch ? projectMatch[1].trim() : undefined;
    const taskOrAction = projectId
      ? `project:${projectId}:agent:${affectedAgentId}`
      : `agent:${affectedAgentId}`;
    return buildInference({
      affectedAgentId,
      cause: "work-stalled",
      episodeKey: `legacy:work-stalled:${taskOrAction}`,
      taskOrAction,
      severity: urgent ? "critical" : "warning",
      actionableState: "action-required",
      projectId,
      summary: body.slice(0, 160),
      preserveDistinct: false,
    });
  }

  // 3. Legacy project attention notice (Foundation project @<project> needs attention. Check <duty> on @<task> ...)
  const projectAttentionMatch = body.match(
    /^Foundation project @([A-Za-z0-9_:-]+) needs attention\.\s*Check ([^\n]+?) on @([A-Za-z0-9_:-]+)/i,
  );
  if (projectAttentionMatch) {
    const projectId = projectAttentionMatch[1].trim();
    const duty = projectAttentionMatch[2].trim().toLowerCase().replace(/\s+/g, "-");
    const taskId = projectAttentionMatch[3].trim();
    const cause = `project-attention:${duty}`;
    return buildInference({
      affectedAgentId: "",
      cause,
      episodeKey: `legacy:project-attention:${projectId}:${taskId}:${duty}`,
      taskOrAction: `task:${taskId}`,
      severity: urgent ? "warning" : "info",
      actionableState: "action-required",
      taskId,
      projectId,
      summary: body.slice(0, 160),
      preserveDistinct: false,
    });
  }

  // 4. Legacy task escalation notice (Foundation escalation for @<task> in @<project>. ...)
  const taskEscalationMatch = body.match(
    /^Foundation escalation for @([A-Za-z0-9_:-]+) in @([A-Za-z0-9_:-]+)\./i,
  );
  if (taskEscalationMatch) {
    const taskId = taskEscalationMatch[1].trim();
    const projectId = taskEscalationMatch[2].trim();
    return buildInference({
      affectedAgentId: "",
      cause: "task-escalation",
      episodeKey: `legacy:task-escalation:${projectId}:${taskId}`,
      taskOrAction: `task:${taskId}`,
      severity: "critical",
      actionableState: "action-required",
      taskId,
      projectId,
      summary: body.slice(0, 160),
      preserveDistinct: false,
    });
  }

  // 5. Legacy automatic recovery review notice (Automatic recovery needs review in @<project> for @<task>...)
  const recoveryReviewMatch = body.match(
    /^Automatic recovery needs review in @([A-Za-z0-9_:-]+) for ([^.\n]+)\./i,
  );
  if (recoveryReviewMatch) {
    const projectId = recoveryReviewMatch[1].trim();
    const mentionedTasks = Array.from(recoveryReviewMatch[2].matchAll(/@([A-Za-z0-9_:-]+)/g))
      .map((m) => m[1].trim())
      .filter(Boolean);
    const uniqueTasks = Array.from(new Set(mentionedTasks)).sort();
    const taskId = uniqueTasks[0];
    const hasTasks = uniqueTasks.length > 0;
    const taskOrAction = hasTasks
      ? `project:${projectId}:tasks:${uniqueTasks.join(",")}`
      : `project:${projectId}`;
    const fallbackToken = id || `anon:${createdAt}:${sha256Hex(body).slice(0, 16)}`;
    return buildInference({
      affectedAgentId: "",
      cause: "recovery-review",
      episodeKey: hasTasks
        ? `legacy:recovery-review:${projectId}:${uniqueTasks.join(",")}`
        : `legacy:recovery-review:${fallbackToken}`,
      taskOrAction,
      severity: "critical",
      actionableState: "action-required",
      taskId,
      projectId,
      summary: body.slice(0, 160),
      preserveDistinct: !hasTasks,
    });
  }

  // 6. Legacy responsibility handoff notice (Responsibility <id> changed in @<project>. ...)
  const handoffMatch = body.match(
    /^Responsibility ([A-Za-z0-9_:-]+) changed in @([A-Za-z0-9_:-]+)\./i,
  );
  if (handoffMatch) {
    const responsibilityId = handoffMatch[1].trim();
    const projectId = handoffMatch[2].trim();
    const fallbackToken = id || `${responsibilityId}:${projectId}:${sha256Hex(body).slice(0, 16)}`;
    return buildInference({
      affectedAgentId: "",
      cause: "responsibility-handoff",
      episodeKey: `legacy:responsibility-handoff:${fallbackToken}`,
      taskOrAction: `responsibility:${responsibilityId}`,
      severity: urgent ? "warning" : "info",
      actionableState: "action-required",
      projectId,
      summary: body.slice(0, 160),
      preserveDistinct: true,
    });
  }

  // 7. Conservative fallback: keep unidentified legacy service notices distinct and
  // never attribute self-addressed notices (sender_id === recipient_id) to the recipient.
  const fallbackToken = id || `anon:${createdAt}:${sha256Hex(body).slice(0, 16)}`;
  return buildInference({
    affectedAgentId: nonSelfSenderId,
    cause: kind || "health",
    episodeKey: `legacy:unidentified:${fallbackToken}`,
    taskOrAction: id ? `notice:${id}` : "",
    severity: urgent ? "warning" : "info",
    actionableState: urgent ? "action-required" : "active",
    summary: body.slice(0, 160) || `${kind || "health"} notice`,
    preserveDistinct: true,
  });
}

function severityRank(severity: AlertSeverity): number {
  switch (severity) {
    case "critical":
      return 3;
    case "warning":
      return 2;
    default:
      return 1;
  }
}

export function formatAlertCauseLabel(cause: string): string {
  const clean = cause.trim();
  if (!clean) return "Agent alert";
  const parts = clean.split(":").map((segment) =>
    segment
      .split(/[-_]/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" "),
  );
  return parts.join(" · ");
}

export function groupAlertMessages(
  sources: readonly (JSONObject | readonly JSONObject[])[],
  options?: GroupAlertMessagesOptions,
): AlertGroupingSummary {
  const viewerId = (options?.viewerId ?? "").trim();
  const deduped = deduplicateAlertMessages(sources).filter((msg) => {
    if (!viewerId) return true;
    const recipient = (asString(msg.recipient_id) ?? asString(msg.to) ?? "").trim();
    return !recipient || recipient === viewerId;
  });

  const serverGroupMap = new Map<string, AlertGroupItem>();
  const legacyBuckets = new Map<
    string,
    Array<{ msg: JSONObject; inferred: LegacyInference; createdAt: number; id: string }>
  >();

  for (const msg of deduped) {
    const alertObj = asObject(msg.alert);
    const id = (asString(msg.id) ?? "").trim();
    const createdAt = asNumber(msg.created_at) ?? 0;

    if (alertObj && asString(alertObj.group_id) && asString(alertObj.semantic_key)) {
      const groupId = asString(alertObj.group_id)!.trim();
      const semanticKey = asString(alertObj.semantic_key)!.trim();
      const recipientScope =
        asString(alertObj.recipient_scope)?.trim() ||
        alertRecipientScope(asString(msg.recipient_id) ?? asString(msg.to) ?? viewerId, "private");
      const affectedAgentId =
        asString(alertObj.affected_agent_id)?.trim() ||
        asString(msg.sender_id)?.trim() ||
        asString(msg.from)?.trim() ||
        "";
      const cause = (asString(alertObj.cause) ?? asString(msg.kind) ?? "alert").trim().toLowerCase();
      const episodeKey = (asString(alertObj.episode_key) ?? "").trim();
      const taskOrAction = (asString(alertObj.task_or_action) ?? "").trim();
      const severity = normalizeAlertSeverity(asString(alertObj.severity) ?? (asBool(msg.urgent) ? "warning" : "info"));
      const actionableState = normalizeAlertActionableState(asString(alertObj.actionable_state) ?? "active");
      const occurrenceCount = Math.max(1, Math.trunc(asNumber(alertObj.occurrence_count) ?? 1));
      const firstSeenAt = asNumber(alertObj.first_seen_at) ?? createdAt;
      const lastSeenAt = asNumber(alertObj.last_seen_at) ?? firstSeenAt;
      const windowStartAt = asNumber(alertObj.window_start_at) ?? firstSeenAt;
      const windowEndAt = asNumber(alertObj.window_end_at) ?? windowStartAt + ALERT_WINDOW_SECONDS;
      const latestEventId = asString(alertObj.latest_event_id) ?? id;
      const parsedDetails = parseDetailsArray(alertObj.details);
      const details =
        parsedDetails.length > 0
          ? boundDetails(parsedDetails)
          : [
              {
                eventId: latestEventId,
                observedAt: lastSeenAt,
                summary: (asString(msg.body) ?? "").slice(0, 160),
              },
            ];
      const { taskId, projectId } = extractTaskAndProject(taskOrAction, details, msg);
      const protectedAction = extractProtectedAction(msg, affectedAgentId);
      const unread = isAlertMessageUnread(msg);
      const existing = serverGroupMap.get(groupId);

      if (!existing) {
        serverGroupMap.set(groupId, {
          groupId,
          semanticKey,
          recipientScope,
          affectedAgentId,
          cause,
          episodeKey,
          taskOrAction,
          severity,
          actionableState,
          occurrenceCount,
          firstSeenAt,
          lastSeenAt,
          windowStartAt,
          windowEndAt,
          latestEventId,
          details,
          sourceMessageIds: id ? [id] : [],
          sourceMessages: [msg],
          primaryMessageId: id,
          latestBody: asString(msg.body) ?? "",
          state: (asString(msg.state) ?? "pending").trim().toLowerCase(),
          unreadItemCount: unread ? 1 : 0,
          isUnread: unread,
          isLegacyUngrouped: false,
          isProtectedHandoff: actionableState === "protected-handoff" || protectedAction !== null,
          protectedActions: protectedAction ? [protectedAction] : [],
          taskId,
          projectId,
        });
      } else {
        // Same group_id from distinct source messages (never double-count duplicate IDs)
        if (id && !existing.sourceMessageIds.includes(id)) {
          existing.sourceMessageIds.push(id);
          existing.sourceMessages.push(msg);
          if (unread) {
            existing.unreadItemCount += 1;
            existing.isUnread = true;
          }
          if (
            protectedAction &&
            !existing.protectedActions.some((a) => a.messageId === protectedAction.messageId)
          ) {
            existing.protectedActions.push(protectedAction);
            existing.isProtectedHandoff = true;
          }
        }
        existing.occurrenceCount = Math.max(existing.occurrenceCount, occurrenceCount);
        if (firstSeenAt < existing.firstSeenAt) existing.firstSeenAt = firstSeenAt;
        if (lastSeenAt >= existing.lastSeenAt) {
          existing.lastSeenAt = lastSeenAt;
          existing.latestBody = asString(msg.body) ?? existing.latestBody;
          existing.latestEventId = latestEventId;
        }
        existing.details = boundDetails([...existing.details, ...details]);
      }
      continue;
    }

    const inferred = inferLegacyAlertFields(msg, viewerId);
    const list = legacyBuckets.get(inferred.semanticKey) ?? [];
    list.push({ msg, inferred, createdAt, id });
    legacyBuckets.set(inferred.semanticKey, list);
  }

  const legacyGroups: AlertGroupItem[] = [];
  for (const [semanticKey, entries] of legacyBuckets.entries()) {
    entries.sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id.localeCompare(b.id);
    });

    let current: AlertGroupItem | null = null;
    let currentPreserveDistinct = false;
    for (const entry of entries) {
      const { msg, inferred, createdAt, id } = entry;
      const protectedAction = extractProtectedAction(msg, inferred.affectedAgentId);
      const unread = isAlertMessageUnread(msg);
      const detail: AlertOccurrenceDetail = {
        eventId: id || `legacy:${createdAt}`,
        incidentId: inferred.incidentId,
        observedAt: createdAt,
        summary: inferred.summary,
        taskId: inferred.taskId,
        projectId: inferred.projectId,
      };

      const canCoalesce =
        current !== null &&
        !current.isProtectedHandoff &&
        !currentPreserveDistinct &&
        !inferred.preserveDistinct &&
        protectedAction === null &&
        createdAt >= current.windowStartAt &&
        createdAt < current.windowStartAt + ALERT_WINDOW_SECONDS;

      if (!canCoalesce || current === null) {
        const windowStartAt = createdAt;
        const windowEndAt = windowStartAt + ALERT_WINDOW_SECONDS;
        const groupId = alertGroupId(semanticKey, windowStartAt);
        current = {
          groupId,
          semanticKey,
          recipientScope: inferred.recipientScope,
          affectedAgentId: inferred.affectedAgentId,
          cause: inferred.cause,
          episodeKey: inferred.episodeKey,
          taskOrAction: inferred.taskOrAction,
          severity: inferred.severity,
          actionableState: inferred.actionableState,
          occurrenceCount: 1,
          firstSeenAt: createdAt,
          lastSeenAt: createdAt,
          windowStartAt,
          windowEndAt,
          latestEventId: detail.eventId,
          details: [detail],
          sourceMessageIds: id ? [id] : [],
          sourceMessages: [msg],
          primaryMessageId: id,
          latestBody: asString(msg.body) ?? "",
          state: (asString(msg.state) ?? "pending").trim().toLowerCase(),
          unreadItemCount: unread ? 1 : 0,
          isUnread: unread,
          isLegacyUngrouped: true,
          isProtectedHandoff:
            inferred.actionableState === "protected-handoff" || protectedAction !== null,
          protectedActions: protectedAction ? [protectedAction] : [],
          taskId: inferred.taskId,
          projectId: inferred.projectId,
        };
        currentPreserveDistinct = inferred.preserveDistinct;
        legacyGroups.push(current);
      } else {
        current.occurrenceCount += 1;
        if (createdAt < current.firstSeenAt) current.firstSeenAt = createdAt;
        if (createdAt >= current.lastSeenAt) {
          current.lastSeenAt = createdAt;
          current.latestEventId = detail.eventId;
          current.latestBody = asString(msg.body) ?? current.latestBody;
        }
        current.details = boundDetails([...current.details, detail]);
        if (id && !current.sourceMessageIds.includes(id)) {
          current.sourceMessageIds.push(id);
          current.sourceMessages.push(msg);
          if (unread) {
            current.unreadItemCount += 1;
            current.isUnread = true;
          }
        }
      }
    }
  }

  // Stabilize legacy group IDs when earlier equivalent records arrive inside the
  // same five-minute window (for example, while loading older inbox pages), so
  // React rows keep their identity, selection, expansion state, and keyboard focus.
  const reconciledGroupIds: Record<string, string> = {};
  const previousLegacyGroups = options?.previousGroups?.filter((g) => g.isLegacyUngrouped) ?? [];
  if (previousLegacyGroups.length > 0 && legacyGroups.length > 0) {
    const preferredIds = options?.preferredGroupIds;
    const claimedIds = new Set<string>();
    for (const group of legacyGroups) {
      if (group.sourceMessageIds.length === 0) continue;
      const memberIds = new Set(group.sourceMessageIds);
      const matches: Array<{ prev: AlertGroupItem; overlap: number; preferred: boolean }> = [];
      for (const prev of previousLegacyGroups) {
        if (prev.semanticKey !== group.semanticKey || claimedIds.has(prev.groupId)) continue;
        let overlap = 0;
        for (const msgId of prev.sourceMessageIds) {
          if (memberIds.has(msgId)) overlap += 1;
        }
        if (overlap > 0) {
          matches.push({
            prev,
            overlap,
            preferred: preferredIds?.has(prev.groupId) === true,
          });
        }
      }
      if (matches.length === 0) continue;
      matches.sort((a, b) => {
        if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
        if (a.overlap !== b.overlap) return b.overlap - a.overlap;
        return a.prev.groupId.localeCompare(b.prev.groupId);
      });
      const chosen = matches[0].prev;
      const computedId = group.groupId;
      group.groupId = chosen.groupId;
      claimedIds.add(chosen.groupId);
      if (computedId !== chosen.groupId) {
        reconciledGroupIds[computedId] = chosen.groupId;
      }
      for (let i = 1; i < matches.length; i += 1) {
        const absorbedId = matches[i].prev.groupId;
        claimedIds.add(absorbedId);
        if (absorbedId !== chosen.groupId) {
          reconciledGroupIds[absorbedId] = chosen.groupId;
        }
      }
    }
  }

  const groups = [...serverGroupMap.values(), ...legacyGroups].sort((a, b) => {
    if (a.lastSeenAt !== b.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
    const rankDiff = severityRank(b.severity) - severityRank(a.severity);
    if (rankDiff !== 0) return rankDiff;
    return a.groupId.localeCompare(b.groupId);
  });

  const unreadItems = deduped.reduce((sum, m) => sum + (isAlertMessageUnread(m) ? 1 : 0), 0);
  const unreadGroups = groups.reduce((sum, g) => sum + (g.unreadItemCount > 0 ? 1 : 0), 0);
  const totalOccurrences = groups.reduce((sum, g) => sum + g.occurrenceCount, 0);
  const protectedHandoffCount = groups.reduce((sum, g) => sum + (g.isProtectedHandoff ? 1 : 0), 0);

  return {
    groups,
    deduplicatedMessages: deduped,
    totalGroups: groups.length,
    unreadGroups,
    totalSourceItems: deduped.length,
    unreadItems,
    totalOccurrences,
    protectedHandoffCount,
    reconciledGroupIds,
  };
}
