import type { ConnectionSnapshot, JSONValue } from "./types.js";
import { asArray, asObject, asString } from "./types.js";

/** Matches Foundation's domain.FileChunkSize (256 KiB). */
export const SHARED_FILE_CHUNK_SIZE = 256 * 1024;

/** Maximum byte size decoded for inline Markdown image previews (5 MiB). */
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

/** Maximum single-axis dimension permitted for inline image previews. */
export const MAX_INLINE_IMAGE_DIMENSION = 16384;

/** Maximum total decoded pixel count permitted (64 MP) to bound memory use. */
export const MAX_INLINE_IMAGE_PIXELS = 64_000_000;

/**
 * Strictly non-executable raster image MIME types verified by a full
 * server-side decoder before bytes are served. Unvalidated image formats
 * (such as JPEG, GIF, WebP) and active formats (such as SVG) are treated
 * as unsupported so corrupt or unsafe bytes are never disclosed.
 */
export const SUPPORTED_INLINE_IMAGE_MIME_TYPES = new Set([
  "image/png",
]);

export type InlineImageErrorReason =
  | "invalid-reference"
  | "unattached"
  | "disconnected"
  | "actor-changed"
  | "denied"
  | "unavailable"
  | "oversized"
  | "unsupported"
  | "corrupt"
  | "error";

const KNOWN_REASONS = new Set<string>([
  "invalid-reference",
  "unattached",
  "disconnected",
  "actor-changed",
  "denied",
  "unavailable",
  "oversized",
  "unsupported",
  "corrupt",
  "error",
]);

const SHARED_FILE_ID_PATTERN = /^file_[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isInlineImageErrorReason(value: unknown): value is InlineImageErrorReason {
  return typeof value === "string" && KNOWN_REASONS.has(value);
}

export function isValidSharedFileId(raw: string | undefined): boolean {
  if (!raw) return false;
  return SHARED_FILE_ID_PATTERN.test(raw);
}

export function normalizeMediaType(raw: string | undefined): string {
  if (!raw) return "";
  const semi = raw.indexOf(";");
  const base = semi >= 0 ? raw.slice(0, semi) : raw;
  return base.trim().toLowerCase();
}

export function isSupportedInlineImageMediaType(raw: string | undefined): boolean {
  return SUPPORTED_INLINE_IMAGE_MIME_TYPES.has(normalizeMediaType(raw));
}

/**
 * Extracts Foundation file IDs from attachment fields that may contain either
 * FileReference objects (`{ id, name, media_type, size, sha256 }`) or raw IDs.
 */
export function extractAttachmentIds(raw: JSONValue | undefined): string[] {
  const items = asArray(raw);
  if (!items) return [];
  const ids: string[] = [];
  for (const item of items) {
    const id = asString(asObject(item)?.id) ?? asString(item) ?? "";
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * Produces a deterministic key uniquely identifying the currently connected
 * Foundation actor/device identity binding. Any change in actor, device,
 * instance, generation, preview mode, or connection status changes the key
 * so prior image previews can never be reused across actor boundaries.
 */
export function buildActorScopeKey(snapshot: ConnectionSnapshot): string {
  if (!snapshot.connected || !snapshot.actor?.id) {
    return "disconnected";
  }
  const instanceId = snapshot.binding?.instance_id ?? "";
  const agentId = snapshot.binding?.agent_id ?? snapshot.actor.id;
  const deviceId = snapshot.binding?.device_id ?? "";
  const generation = snapshot.binding?.generation ?? 0;
  return [
    snapshot.preview ? "preview" : "live",
    instanceId,
    agentId,
    snapshot.actor.id,
    deviceId,
    String(generation),
  ].join("|");
}

export function buildSharedImagePreviewUrl(
  fileId: string,
  snapshot: ConnectionSnapshot,
): string {
  const params = new URLSearchParams();
  if (snapshot.actor?.id) {
    params.set("actor", snapshot.actor.id);
  }
  if (snapshot.binding?.instance_id) {
    params.set("instance", snapshot.binding.instance_id);
  }
  if (snapshot.binding?.device_id) {
    params.set("device", snapshot.binding.device_id);
  }
  if (snapshot.binding?.generation) {
    params.set("generation", String(snapshot.binding.generation));
  }
  const qs = params.toString();
  return `/api/files/${encodeURIComponent(fileId)}/preview${qs ? `?${qs}` : ""}`;
}

export function fallbackLabelForReason(reason: InlineImageErrorReason): string {
  switch (reason) {
    case "denied":
      return "Access denied or revoked";
    case "unavailable":
      return "Image unavailable or deleted";
    case "oversized":
      return "Image exceeds 5 MiB inline preview limit";
    case "unsupported":
      return "Inline preview not supported for this file type";
    case "corrupt":
      return "Image could not be verified or decoded";
    case "unattached":
      return "File is not attached to this item";
    case "invalid-reference":
      return "Invalid shared file reference";
    case "actor-changed":
      return "Session changed; preview cleared";
    case "disconnected":
      return "Connect to Foundation to preview shared images";
    case "error":
      return "Preview temporarily unavailable";
  }
}
