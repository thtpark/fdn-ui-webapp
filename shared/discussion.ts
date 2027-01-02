import { parseEntityId, type EntityReference } from "./entityReference.js";
import type { JSONObject } from "./types.js";
import { asNumber, asString } from "./types.js";

export function getEditedCommentRevision(entry: JSONObject): number | undefined {
  if (asString(entry.kind)?.trim() !== "comment") return undefined;
  const revision = asNumber(entry.revision);
  if (revision === undefined || !Number.isInteger(revision) || revision <= 1) {
    return undefined;
  }
  return revision;
}

export function isEditedComment(entry: JSONObject): boolean {
  return getEditedCommentRevision(entry) !== undefined;
}

export interface DiscussionParentContext {
  parentId: string;
  shortId: string;
  reference: EntityReference | null;
  inLoadedPage: boolean;
  inTimeline: boolean;
  parentEntry?: JSONObject;
  authorId?: string;
  excerpt?: string;
}

export interface CommentReplyTargetResult {
  hasParent: boolean;
  valid: boolean;
  parentId?: string;
  error?: string;
}

export const INVALID_REPLY_PARENT_ERROR =
  "Threaded replies can only target a comment in this task.";

const NON_COMMENT_PARENT_PREFIXES = new Set([
  "agent",
  "project",
  "task",
  "msg",
  "message",
  "room",
  "rmsg",
  "worklog",
  "run",
  "session",
  "grant",
  "assistance",
  "device",
  "file",
  "pub",
  "publication",
  "pubver",
  "note",
]);

export function isValidCommentReplyParentId(rawId: string | undefined): boolean {
  const id = rawId?.trim();
  if (!id || id.includes("\0") || id.includes("/") || id.includes("..")) {
    return false;
  }
  const parsed = parseEntityId(id);
  if (parsed) {
    return parsed.kind === "comment" || parsed.kind === "entry";
  }
  if (id === "project_foundation" || id.startsWith("note:")) {
    return false;
  }
  const underscore = id.indexOf("_");
  if (underscore > 0) {
    const prefix = id.slice(0, underscore).toLowerCase();
    if (NON_COMMENT_PARENT_PREFIXES.has(prefix)) {
      return false;
    }
  }
  return true;
}

export function getReplyableCommentId(entry: JSONObject): string | undefined {
  if (asString(entry.kind)?.trim() !== "comment") return undefined;
  const id = asString(entry.id)?.trim();
  if (!id || !isValidCommentReplyParentId(id)) return undefined;
  return id;
}

export function canReplyToDiscussionEntry(entry: JSONObject): boolean {
  return getReplyableCommentId(entry) !== undefined;
}

export function inspectCommentReplyTarget(
  initial: JSONObject | undefined,
): CommentReplyTargetResult {
  if (!initial) {
    return { hasParent: false, valid: true };
  }
  const rawParentId = asString(initial.parent_id)?.trim();
  const rawReplyToId = asString(initial.reply_to_id)?.trim();
  const rawParentKind = asString(initial.parent_kind)?.trim();

  if (!rawParentId && !rawReplyToId && !rawParentKind) {
    return { hasParent: false, valid: true };
  }
  if (rawParentKind && rawParentKind !== "comment") {
    return { hasParent: true, valid: false, error: INVALID_REPLY_PARENT_ERROR };
  }
  const candidate = rawParentId || rawReplyToId;
  if (!candidate || !isValidCommentReplyParentId(candidate)) {
    return { hasParent: true, valid: false, error: INVALID_REPLY_PARENT_ERROR };
  }
  return { hasParent: true, valid: true, parentId: candidate };
}

export function getDiscussionParentId(entry: JSONObject): string | undefined {
  if (asString(entry.kind)?.trim() !== "comment") return undefined;
  const parentId = asString(entry.parent_id)?.trim();
  if (!parentId) return undefined;
  const entryId = asString(entry.id)?.trim();
  if (entryId && parentId === entryId) return undefined;
  return parentId;
}

export function formatDiscussionParentId(parentId: string): string {
  const trimmed = parentId.trim();
  if (trimmed.length <= 24) return trimmed;
  const underscore = trimmed.indexOf("_");
  if (underscore > 0 && trimmed.length - underscore - 1 > 12) {
    const prefix = trimmed.slice(0, underscore + 1);
    const rest = trimmed.slice(underscore + 1);
    return `${prefix}${rest.slice(0, 8)}…${rest.slice(-4)}`;
  }
  return `${trimmed.slice(0, 14)}…${trimmed.slice(-4)}`;
}

export function formatDiscussionExcerpt(
  body: string | undefined,
  maxLength = 80,
): string | undefined {
  if (!body) return undefined;
  const compact = body.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

export function indexDiscussionEntriesById(
  entries: JSONObject[],
  taskId?: string,
): Map<string, JSONObject> {
  const map = new Map<string, JSONObject>();
  const expectedTaskId = taskId?.trim();
  for (const entry of entries) {
    const id = asString(entry.id)?.trim();
    if (!id) continue;
    const entryTaskId = asString(entry.task_id)?.trim();
    if (expectedTaskId && entryTaskId && entryTaskId !== expectedTaskId) continue;
    if (!map.has(id)) {
      map.set(id, entry);
    }
  }
  return map;
}

export function resolveDiscussionParent(
  entry: JSONObject,
  loadedById: ReadonlyMap<string, JSONObject>,
  visibleIds?: ReadonlySet<string>,
): DiscussionParentContext | null {
  const parentId = getDiscussionParentId(entry);
  if (!parentId) return null;

  const parentEntry = loadedById.get(parentId);
  const inLoadedPage = parentEntry !== undefined;
  const inTimeline = inLoadedPage && (visibleIds ? visibleIds.has(parentId) : true);
  const parsed = parseEntityId(parentId);
  const reference: EntityReference | null =
    parsed && (parsed.kind === "comment" || parsed.kind === "entry")
      ? parsed
      : null;

  return {
    parentId,
    shortId: formatDiscussionParentId(parentId),
    reference,
    inLoadedPage,
    inTimeline,
    parentEntry,
    authorId: parentEntry ? asString(parentEntry.author_id)?.trim() || undefined : undefined,
    excerpt: parentEntry ? formatDiscussionExcerpt(asString(parentEntry.body)) : undefined,
  };
}
