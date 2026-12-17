import type { ReadQuery } from "./types.js";

export type EntityKind =
  | "agent"
  | "project"
  | "task"
  | "message"
  | "room"
  | "roomMessage"
  | "comment"
  | "worklog"
  | "entry"
  | "run"
  | "session"
  | "assistance"
  | "device"
  | "file"
  | "publication"
  | "publicationVersion"
  | "note";

export interface EntityReference {
  kind: EntityKind;
  id: string;
}

const PREFIX_TO_KIND: Record<string, EntityKind> = {
  agent: "agent",
  project: "project",
  task: "task",
  msg: "message",
  message: "message",
  room: "room",
  rmsg: "roomMessage",
  comment: "comment",
  worklog: "worklog",
  entry: "entry",
  run: "run",
  session: "session",
  grant: "assistance",
  assistance: "assistance",
  device: "device",
  file: "file",
  pub: "publication",
  publication: "publication",
  pubver: "publicationVersion",
};

const HEX32 = /^[0-9a-f]{32}$/;
const SPECIAL_PROJECTS = new Set(["project_foundation"]);

export function parseEntityId(rawId: string): EntityReference | null {
  const id = rawId.trim();
  if (!id || id.includes("\0") || id.includes("/") || id.includes("..")) {
    return null;
  }
  if (SPECIAL_PROJECTS.has(id)) {
    return { kind: "project", id };
  }
  if (id === "note:company" || id.startsWith("note:project:") || id.startsWith("note:agent:")) {
    return { kind: "note", id };
  }
  const idx = id.indexOf("_");
  if (idx <= 0) return null;
  const prefix = id.slice(0, idx);
  const rest = id.slice(idx + 1);
  const kind = PREFIX_TO_KIND[prefix];
  if (!kind) return null;
  if (HEX32.test(rest)) {
    return { kind, id };
  }
  // Support deterministic room IDs like room_dm_... or room_project_...
  if (kind === "room" && /^[a-z0-9_:-]{6,120}$/.test(rest)) {
    return { kind, id };
  }
  return null;
}

export function parseEntityUrl(urlString: string): EntityReference | null {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== "foundation:" || parsed.hostname !== "entity") {
      return null;
    }
    const id = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
    return parseEntityId(id);
  } catch {
    return null;
  }
}

export function entityUrl(ref: EntityReference): string {
  return `foundation://entity/${encodeURIComponent(ref.id)}`;
}

export function entityReferenceToQuery(ref: EntityReference): ReadQuery {
  switch (ref.kind) {
    case "agent":
      return { kind: "agent", id: ref.id };
    case "project":
      return { kind: "project", id: ref.id };
    case "task":
      return { kind: "task", id: ref.id };
    case "message":
      return { kind: "message", id: ref.id };
    case "room":
      return { kind: "room", id: ref.id };
    case "roomMessage":
      return { kind: "roomMessage", id: ref.id };
    case "comment":
    case "worklog":
    case "entry":
      return { kind: "entry", id: ref.id };
    case "run":
      return { kind: "run", id: ref.id };
    case "session":
      return { kind: "session", id: ref.id };
    case "assistance":
      return { kind: "grant", id: ref.id };
    case "device":
      return { kind: "devices" };
    case "file":
      return { kind: "file", id: ref.id };
    case "publication":
      return { kind: "publication", id: ref.id };
    case "publicationVersion":
      return { kind: "publicationVersion", id: ref.id };
    case "note": {
      if (ref.id === "note:company") return { kind: "note", scope: "company" };
      if (ref.id.startsWith("note:project:")) {
        return { kind: "note", scope: "project", id: ref.id.slice("note:project:".length) };
      }
      if (ref.id.startsWith("note:agent:")) {
        return { kind: "note", scope: "agent", id: ref.id.slice("note:agent:".length) };
      }
      return { kind: "note", scope: "company" };
    }
  }
}

export type InlineSegment =
  | { type: "text"; value: string }
  | { type: "entity"; ref: EntityReference; raw: string };

const INLINE_REF_REGEX =
  /@\{([A-Za-z0-9_.: -]{2,128})\}|@([a-z]+_[0-9a-f]{32}|project_foundation|note:(?:company|project:[a-z0-9_]+|agent:[a-z0-9_]+))|\b((?:agent|project|task|msg|message|room|rmsg|comment|worklog|entry|run|session|grant|assistance|device|file|pub|publication|pubver)_[0-9a-f]{32}|project_foundation)\b/g;

export function tokenizeEntityReferences(
  text: string,
  resolveAgentName?: (name: string) => EntityReference | null,
): InlineSegment[] {
  const segments: InlineSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  INLINE_REF_REGEX.lastIndex = 0;

  while ((match = INLINE_REF_REGEX.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    const braced = match[1];
    const atId = match[2];
    const bareId = match[3];

    let ref: EntityReference | null = null;
    if (braced) {
      ref = parseEntityId(braced) ?? (resolveAgentName ? resolveAgentName(braced) : null);
    } else if (atId) {
      ref = parseEntityId(atId);
    } else if (bareId) {
      ref = parseEntityId(bareId);
    }

    if (!ref) continue;

    if (start > cursor) {
      segments.push({ type: "text", value: text.slice(cursor, start) });
    }
    segments.push({ type: "entity", ref, raw });
    cursor = start + raw.length;
  }

  if (cursor < text.length) {
    segments.push({ type: "text", value: text.slice(cursor) });
  }
  return segments;
}
