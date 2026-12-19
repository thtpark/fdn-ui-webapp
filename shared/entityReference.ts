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

export type NoteReference =
  | { scope: "company" }
  | { scope: "project"; targetId: string }
  | { scope: "agent"; targetId: string };

const HEX32_SOURCE = "[0-9a-f]{32}";
const HEX32 = /^[0-9a-f]{32}$/;
const SPECIAL_PROJECTS = new Set(["project_foundation", "project_adhoc"]);

// Match multi-word prefixes before single-word prefixes so room_message_ and
// publication_version_ can never fall through to room_ or publication_.
const MULTI_WORD_PREFIXES: Array<[prefix: string, kind: EntityKind]> = [
  ["room_message_", "roomMessage"],
  ["publication_version_", "publicationVersion"],
  ["message_help_", "message"],
];

const SINGLE_PREFIX_TO_KIND: Record<string, EntityKind> = {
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

// Preview-mode deterministic room IDs; live fdn rooms use room_<32 lowercase hex>.
const PREVIEW_ROOM_ID =
  /^room_(?:dm_[0-9a-f]{32}_[0-9a-f]{32}|project_(?:[0-9a-f]{32}|foundation))$/;

function isValidProjectId(id: string): boolean {
  return (
    SPECIAL_PROJECTS.has(id) ||
    (id.startsWith("project_") && HEX32.test(id.slice("project_".length)))
  );
}

function isValidAgentId(id: string): boolean {
  return id.startsWith("agent_") && HEX32.test(id.slice("agent_".length));
}

export function parseNoteReference(rawId: string): NoteReference | null {
  const id = rawId.trim();
  if (id === "note_company" || id === "note:company") {
    return { scope: "company" };
  }
  if (id.startsWith("note_project_")) {
    const targetId = id.slice("note_".length);
    return isValidProjectId(targetId) ? { scope: "project", targetId } : null;
  }
  if (id.startsWith("note_agent_")) {
    const targetId = id.slice("note_".length);
    return isValidAgentId(targetId) ? { scope: "agent", targetId } : null;
  }
  if (id.startsWith("note:project:")) {
    const targetId = id.slice("note:project:".length);
    return isValidProjectId(targetId) ? { scope: "project", targetId } : null;
  }
  if (id.startsWith("note:agent:")) {
    const targetId = id.slice("note:agent:".length);
    return isValidAgentId(targetId) ? { scope: "agent", targetId } : null;
  }
  return null;
}

export function parseEntityId(rawId: string): EntityReference | null {
  const id = rawId.trim();
  if (!id || id.includes("\0") || id.includes("/") || id.includes("..")) {
    return null;
  }
  if (SPECIAL_PROJECTS.has(id)) {
    return { kind: "project", id };
  }
  if (id.startsWith("note_") || id.startsWith("note:")) {
    return parseNoteReference(id) ? { kind: "note", id } : null;
  }
  for (const [prefix, kind] of MULTI_WORD_PREFIXES) {
    if (id.startsWith(prefix)) {
      const rest = id.slice(prefix.length);
      return HEX32.test(rest) ? { kind, id } : null;
    }
  }
  if (PREVIEW_ROOM_ID.test(id)) {
    return { kind: "room", id };
  }
  const idx = id.indexOf("_");
  if (idx <= 0) return null;
  const prefix = id.slice(0, idx);
  const rest = id.slice(idx + 1);
  const kind = SINGLE_PREFIX_TO_KIND[prefix];
  if (!kind) return null;
  if (HEX32.test(rest)) {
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
    if (parsed.search || parsed.hash) {
      return null;
    }
    const rawPath = parsed.pathname.startsWith("/") ? parsed.pathname.slice(1) : parsed.pathname;
    const id = decodeURIComponent(rawPath);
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
      const parsed = parseNoteReference(ref.id);
      if (!parsed || parsed.scope === "company") {
        return { kind: "note", scope: "company" };
      }
      return { kind: "note", scope: parsed.scope, id: parsed.targetId };
    }
  }
}

export type InlineSegment =
  | { type: "text"; value: string }
  | { type: "entity"; ref: EntityReference; raw: string };

const SPECIAL_PROJECT_PATTERN = "project_(?:foundation|adhoc)";
const PROJECT_ID_PATTERN = `(?:project_${HEX32_SOURCE}|${SPECIAL_PROJECT_PATTERN})`;
const AGENT_ID_PATTERN = `agent_${HEX32_SOURCE}`;
const NOTE_ID_PATTERN =
  `(?:note_company|note_${PROJECT_ID_PATTERN}|note_${AGENT_ID_PATTERN}|note:company|note:project:${PROJECT_ID_PATTERN}|note:agent:${AGENT_ID_PATTERN})`;
const PREVIEW_ROOM_PATTERN =
  `room_(?:dm_${HEX32_SOURCE}_${HEX32_SOURCE}|project_(?:${HEX32_SOURCE}|foundation))`;
const HEX_ENTITY_PATTERN =
  `(?:room_message|publication_version|message_help|agent|project|task|msg|message|room|rmsg|comment|worklog|entry|run|session|grant|assistance|device|file|pub|publication|pubver)_${HEX32_SOURCE}`;
const ENTITY_ID_PATTERN =
  `(?:${NOTE_ID_PATTERN}|${PREVIEW_ROOM_PATTERN}|${HEX_ENTITY_PATTERN}|${SPECIAL_PROJECT_PATTERN})`;

const INLINE_REF_REGEX = new RegExp(
  `(?<![A-Za-z0-9_/])@\\{([A-Za-z0-9_.: -]{2,128})\\}` +
    `|(?<![A-Za-z0-9_/])@(${ENTITY_ID_PATTERN})(?![A-Za-z0-9_-]|[:.][A-Za-z0-9_])` +
    `|(?<![A-Za-z0-9_/@:-])(${ENTITY_ID_PATTERN})(?![A-Za-z0-9_-]|[:.][A-Za-z0-9_])`,
  "g",
);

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
