import type { ConnectionSnapshot, JSONObject } from "@shared/types";
import { asBool, asNumber, asString } from "@shared/types";
import {
  buildActorScopeKey,
  buildSharedImagePreviewUrl,
  fallbackLabelForReason,
  isInlineImageErrorReason,
  isSupportedInlineImageMediaType,
  MAX_INLINE_IMAGE_BYTES,
  normalizeMediaType,
  type InlineImageErrorReason,
} from "@shared/imagePreview";

export type SharedImagePreviewState =
  | { status: "idle"; scopeKey: string }
  | { status: "loading"; scopeKey: string }
  | { status: "ready"; scopeKey: string; objectUrl: string; mediaType: string }
  | { status: "error"; scopeKey: string; reason: InlineImageErrorReason; message: string };

interface InternalEntry {
  fileId: string;
  scopeKey: string;
  snapshot: ConnectionSnapshot;
  refCount: number;
  state: SharedImagePreviewState;
  controller: AbortController | null;
  fetchSeq: number;
}

interface FileMetaSummary {
  deleted: boolean;
  state: string;
  revision: number;
  sha256: string;
  teamReadable: boolean;
}

function safeRevokeObjectUrl(url: string): void {
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore already-revoked or test-stubbed object URLs
    }
  }
}

function mapHttpStatusToReason(status: number): InlineImageErrorReason {
  switch (status) {
    case 401:
      return "disconnected";
    case 403:
      return "denied";
    case 404:
      return "unavailable";
    case 409:
      return "actor-changed";
    case 413:
      return "oversized";
    case 415:
      return "unsupported";
    case 422:
      return "corrupt";
    default:
      return "error";
  }
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: string }).name === "AbortError";
}

/**
 * Actor-scoped, ref-counted inline shared image preview loader.
 *
 * Guarantees:
 * - Previews are strictly isolated per connected actor/device binding scope.
 * - Switching actors or disconnecting immediately aborts all in-flight fetches
 *   and revokes every cached `blob:` object URL so prior previews can never be reused.
 * - Unmounting all consumers of a file immediately revokes its object URL.
 * - Live `files` updates showing deletion, revocation (removal), or revision changes
 *   immediately revoke and re-verify affected previews.
 */
export class SharedImagePreviewManager {
  private scopeKey = "disconnected";
  private sessionSeq = 0;
  private version = 0;
  private disposed = false;
  private readonly entries = new Map<string, InternalEntry>();
  private readonly listeners = new Set<() => void>();
  private lastFilesMeta = new Map<string, FileMetaSummary>();
  private lastFilesRef: JSONObject[] | null = null;

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public getVersion = (): number => this.version;

  public getScopeKey(): string {
    return this.scopeKey;
  }

  private emit(): void {
    this.version += 1;
    for (const listener of this.listeners) {
      listener();
    }
  }

  public getState(scopeKey: string, fileId: string): SharedImagePreviewState {
    if (scopeKey !== this.scopeKey || scopeKey === "disconnected") {
      return { status: "idle", scopeKey };
    }
    const entry = this.entries.get(fileId);
    if (!entry || entry.scopeKey !== scopeKey) {
      return { status: "idle", scopeKey };
    }
    return entry.state;
  }

  public resetForScope(nextScopeKey: string): void {
    if (this.scopeKey === nextScopeKey) return;
    this.sessionSeq += 1;
    this.scopeKey = nextScopeKey;
    this.lastFilesMeta.clear();
    this.lastFilesRef = null;

    for (const entry of this.entries.values()) {
      if (entry.controller) {
        entry.controller.abort();
        entry.controller = null;
      }
      if (entry.state.status === "ready") {
        safeRevokeObjectUrl(entry.state.objectUrl);
      }
    }
    this.entries.clear();
    this.emit();
  }

  public acquire(snapshot: ConnectionSnapshot, fileId: string): () => void {
    const scopeKey = buildActorScopeKey(snapshot);
    if (scopeKey !== this.scopeKey) {
      this.resetForScope(scopeKey);
    }
    if (scopeKey === "disconnected" || this.disposed) {
      return () => {};
    }

    let entry = this.entries.get(fileId);
    if (!entry || entry.scopeKey !== scopeKey) {
      entry = {
        fileId,
        scopeKey,
        snapshot,
        refCount: 1,
        state: { status: "loading", scopeKey },
        controller: null,
        fetchSeq: 0,
      };
      this.entries.set(fileId, entry);
      this.loadEntry(entry);
    } else {
      entry.refCount += 1;
      entry.snapshot = snapshot;
      if (entry.state.status === "idle") {
        this.loadEntry(entry);
      }
    }

    const acquiredEntry = entry;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.entries.get(fileId);
      if (current !== acquiredEntry) return;
      acquiredEntry.refCount -= 1;
      if (acquiredEntry.refCount <= 0) {
        if (acquiredEntry.controller) {
          acquiredEntry.controller.abort();
          acquiredEntry.controller = null;
        }
        if (acquiredEntry.state.status === "ready") {
          safeRevokeObjectUrl(acquiredEntry.state.objectUrl);
        }
        this.entries.delete(fileId);
      }
    };
  }

  public markDecodeFailed(scopeKey: string, fileId: string, failedObjectUrl: string): void {
    if (scopeKey !== this.scopeKey) {
      safeRevokeObjectUrl(failedObjectUrl);
      return;
    }
    const entry = this.entries.get(fileId);
    if (!entry || entry.state.status !== "ready" || entry.state.objectUrl !== failedObjectUrl) {
      return;
    }
    safeRevokeObjectUrl(failedObjectUrl);
    entry.state = {
      status: "error",
      scopeKey,
      reason: "corrupt",
      message: fallbackLabelForReason("corrupt"),
    };
    this.emit();
  }

  public syncFilesSnapshot(
    snapshot: ConnectionSnapshot,
    files: JSONObject[],
    loadedAt: number | undefined,
  ): void {
    const scopeKey = buildActorScopeKey(snapshot);
    if (scopeKey !== this.scopeKey) {
      this.resetForScope(scopeKey);
    }
    if (scopeKey === "disconnected" || loadedAt === undefined || files === this.lastFilesRef) {
      return;
    }

    const nextMeta = new Map<string, FileMetaSummary>();
    for (const file of files) {
      const id = asString(file.id);
      if (!id) continue;
      nextMeta.set(id, {
        deleted: asBool(file.deleted) === true,
        state: asString(file.state) ?? "",
        revision: asNumber(file.revision) ?? 0,
        sha256: asString(file.sha256) ?? "",
        teamReadable: asBool(file.team_readable) ?? asBool(file.published) ?? false,
      });
    }

    const hadPreviousSnapshot = this.lastFilesRef !== null;
    let changed = false;

    for (const [fileId, entry] of this.entries) {
      const next = nextMeta.get(fileId);
      const prev = this.lastFilesMeta.get(fileId);

      if (next && (next.deleted || next.state === "deleted")) {
        if (entry.controller) {
          entry.controller.abort();
          entry.controller = null;
        }
        if (entry.state.status === "ready") {
          safeRevokeObjectUrl(entry.state.objectUrl);
        }
        entry.state = {
          status: "error",
          scopeKey: entry.scopeKey,
          reason: "unavailable",
          message: fallbackLabelForReason("unavailable"),
        };
        changed = true;
        continue;
      }

      if (hadPreviousSnapshot && !next && prev) {
        // Previously visible file disappeared (revoked grant or deleted) — revoke & re-verify live
        entry.snapshot = snapshot;
        this.loadEntry(entry);
        continue;
      }

      if (
        next &&
        prev &&
        (next.revision !== prev.revision ||
          next.sha256 !== prev.sha256 ||
          next.state !== prev.state ||
          next.teamReadable !== prev.teamReadable)
      ) {
        entry.snapshot = snapshot;
        this.loadEntry(entry);
      }
    }

    this.lastFilesMeta = nextMeta;
    this.lastFilesRef = files;
    if (changed) {
      this.emit();
    }
  }

  public revalidateAll(snapshot: ConnectionSnapshot): void {
    const scopeKey = buildActorScopeKey(snapshot);
    if (scopeKey !== this.scopeKey) {
      this.resetForScope(scopeKey);
      return;
    }
    if (scopeKey === "disconnected") return;
    for (const entry of this.entries.values()) {
      entry.snapshot = snapshot;
      this.loadEntry(entry);
    }
  }

  public clearAll(): void {
    this.sessionSeq += 1;
    this.scopeKey = "disconnected";
    this.lastFilesMeta.clear();
    this.lastFilesRef = null;
    for (const entry of this.entries.values()) {
      if (entry.controller) {
        entry.controller.abort();
        entry.controller = null;
      }
      if (entry.state.status === "ready") {
        safeRevokeObjectUrl(entry.state.objectUrl);
      }
    }
    this.entries.clear();
    this.emit();
  }

  public dispose(): void {
    this.disposed = true;
    this.clearAll();
    this.listeners.clear();
  }

  private loadEntry(entry: InternalEntry): void {
    if (entry.controller) {
      entry.controller.abort();
      entry.controller = null;
    }
    if (entry.state.status === "ready") {
      safeRevokeObjectUrl(entry.state.objectUrl);
    }

    const sessionSeq = this.sessionSeq;
    const fetchSeq = ++entry.fetchSeq;
    const controller = new AbortController();
    entry.controller = controller;
    entry.state = { status: "loading", scopeKey: entry.scopeKey };
    this.emit();

    const isStale = () =>
      this.disposed ||
      controller.signal.aborted ||
      this.sessionSeq !== sessionSeq ||
      this.entries.get(entry.fileId) !== entry ||
      entry.fetchSeq !== fetchSeq;

    const url = buildSharedImagePreviewUrl(entry.fileId, entry.snapshot);

    void (async () => {
      try {
        const res = await fetch(url, {
          method: "GET",
          cache: "no-store",
          signal: controller.signal,
        });
        if (isStale()) return;

        if (!res.ok) {
          let reason = mapHttpStatusToReason(res.status);
          try {
            const payload = (await res.json()) as {
              error?: { reason?: unknown; message?: unknown };
            };
            if (isInlineImageErrorReason(payload?.error?.reason)) {
              reason = payload.error.reason;
            }
          } catch {
            // Fall back to HTTP status mapping without surfacing raw response text
          }
          if (isStale()) return;
          entry.controller = null;
          entry.state = {
            status: "error",
            scopeKey: entry.scopeKey,
            reason,
            message: fallbackLabelForReason(reason),
          };
          this.emit();
          return;
        }

        const contentType = normalizeMediaType(res.headers.get("content-type") ?? "");
        if (!isSupportedInlineImageMediaType(contentType)) {
          entry.controller = null;
          entry.state = {
            status: "error",
            scopeKey: entry.scopeKey,
            reason: "unsupported",
            message: fallbackLabelForReason("unsupported"),
          };
          this.emit();
          return;
        }

        const blob = await res.blob();
        if (isStale()) return;

        if (blob.size <= 0) {
          entry.controller = null;
          entry.state = {
            status: "error",
            scopeKey: entry.scopeKey,
            reason: "corrupt",
            message: fallbackLabelForReason("corrupt"),
          };
          this.emit();
          return;
        }
        if (blob.size > MAX_INLINE_IMAGE_BYTES) {
          entry.controller = null;
          entry.state = {
            status: "error",
            scopeKey: entry.scopeKey,
            reason: "oversized",
            message: fallbackLabelForReason("oversized"),
          };
          this.emit();
          return;
        }

        const typedBlob = new Blob([blob], { type: contentType });
        const objectUrl = URL.createObjectURL(typedBlob);
        if (isStale()) {
          safeRevokeObjectUrl(objectUrl);
          return;
        }

        entry.controller = null;
        entry.state = {
          status: "ready",
          scopeKey: entry.scopeKey,
          objectUrl,
          mediaType: contentType,
        };
        this.emit();
      } catch (err) {
        if (isStale() || isAbortError(err)) return;
        entry.controller = null;
        entry.state = {
          status: "error",
          scopeKey: entry.scopeKey,
          reason: "error",
          message: fallbackLabelForReason("error"),
        };
        this.emit();
      }
    })();
  }
}
