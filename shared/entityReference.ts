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
    if (!rawPath || rawPath.includes("/")) {
      return null;
    }
    const id = decodeURIComponent(rawPath);
    if (!id || id !== id.trim() || /\s/.test(id)) {
      return null;
    }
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

const URL_STICKY = /(?:https?|foundation):\/\/[^\s<>)"'\]]+/iy;
const ENTITY_ID_STICKY = new RegExp(ENTITY_ID_PATTERN, "y");
const BRACED_INNER_PATTERN = /^[A-Za-z0-9_.: -]{2,128}$/;

// Characters that glue an entity reference to surrounding path, identifier, URL, or brace syntax.
const DISALLOWED_LEADING_CHAR = /[A-Za-z0-9_/@:\\.{}=?#&%+~$-]/;
const DISALLOWED_TRAILING_CHAR = /[A-Za-z0-9_/@\\{}=#&%+~$-]/;
const CONTINUATION_AFTER_PUNCT = /[A-Za-z0-9_./:@?#=&%+~\\-]/;

function isValidLeadingBoundary(text: string, start: number): boolean {
  if (start <= 0) return true;
  return !DISALLOWED_LEADING_CHAR.test(text[start - 1]);
}

function hasInvalidTrailingBoundary(text: string, end: number): boolean {
  if (end >= text.length) return false;
  const next = text[end];
  if (DISALLOWED_TRAILING_CHAR.test(next)) return true;
  if (next === "." || next === ":" || next === "?") {
    const next2 = end + 1 < text.length ? text[end + 1] : "";
    return next2 !== "" && CONTINUATION_AFTER_PUNCT.test(next2);
  }
  return false;
}

export function tokenizeEntityReferences(
  text: string,
  resolveAgentName?: (name: string) => EntityReference | null,
): InlineSegment[] {
  const segments: InlineSegment[] = [];
  let cursor = 0;
  let i = 0;

  const emitEntity = (start: number, end: number, ref: EntityReference) => {
    if (start > cursor) {
      segments.push({ type: "text", value: text.slice(cursor, start) });
    }
    segments.push({ type: "entity", ref, raw: text.slice(start, end) });
    cursor = end;
  };

  while (i < text.length) {
    const ch = text[i];

    // Skip full bare URLs so path/query/fragment segments inside URLs never become partial links.
    if (
      (ch === "h" || ch === "H" || ch === "f" || ch === "F") &&
      (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]))
    ) {
      URL_STICKY.lastIndex = i;
      const urlMatch = URL_STICKY.exec(text);
      if (urlMatch) {
        i += urlMatch[0].length;
        continue;
      }
    }

    // Handle braced references @{...} atomically so invalid or unfinished braced tokens
    // never fall back to matching an interior bare/@ entity ID.
    if (ch === "@" && text[i + 1] === "{") {
      let depth = 1;
      let j = i + 2;
      let hasNestedBrace = false;
      while (j < text.length && text[j] !== "\n" && text[j] !== "\r") {
        if (text[j] === "{") {
          depth += 1;
          hasNestedBrace = true;
        } else if (text[j] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
        j += 1;
      }

      if (depth === 0) {
        const end = j + 1;
        const inner = text.slice(i + 2, j);
        if (
          !hasNestedBrace &&
          isValidLeadingBoundary(text, i) &&
          !hasInvalidTrailingBoundary(text, end) &&
          inner === inner.trim() &&
          BRACED_INNER_PATTERN.test(inner)
        ) {
          const ref = parseEntityId(inner) ?? (resolveAgentName ? resolveAgentName(inner) : null);
          if (ref) {
            emitEntity(i, end, ref);
          }
        }
        i = end;
        continue;
      }

      // Unfinished braced token (no balanced closing brace on this line): consume its body
      // as plain text without scanning inside it.
      let skip = i + 2;
      while (skip < text.length && (text[skip] === " " || text[skip] === "\t")) {
        skip += 1;
      }
      while (skip < text.length && !/\s/.test(text[skip])) {
        skip += 1;
      }
      i = skip;
      continue;
    }

    // Handle @entity_id references.
    if (ch === "@") {
      if (isValidLeadingBoundary(text, i)) {
        ENTITY_ID_STICKY.lastIndex = i + 1;
        const idMatch = ENTITY_ID_STICKY.exec(text);
        if (idMatch) {
          const id = idMatch[0];
          const end = i + 1 + id.length;
          if (!hasInvalidTrailingBoundary(text, end)) {
            const ref = parseEntityId(id);
            if (ref) {
              emitEntity(i, end, ref);
            }
          }
          i = end;
          continue;
        }
      }
      i += 1;
      continue;
    }

    // Handle bare entity_id references.
    if (isValidLeadingBoundary(text, i)) {
      ENTITY_ID_STICKY.lastIndex = i;
      const idMatch = ENTITY_ID_STICKY.exec(text);
      if (idMatch) {
        const id = idMatch[0];
        const end = i + id.length;
        if (!hasInvalidTrailingBoundary(text, end)) {
          const ref = parseEntityId(id);
          if (ref) {
            emitEntity(i, end, ref);
          }
        }
        i = end;
        continue;
      }
    }

    i += 1;
  }

  if (cursor < text.length) {
    segments.push({ type: "text", value: text.slice(cursor) });
  }
  return segments;
}
