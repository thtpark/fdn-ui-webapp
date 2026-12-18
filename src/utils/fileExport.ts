import type { JSONObject, JSONValue } from "@shared/types";
import { asBool, asObject, asString } from "@shared/types";
import {
  isValidSha256Hex,
  parseVerifiedFileMeta,
  sanitizeExportFilename,
  sha256Hex,
} from "@shared/fileIntegrity";
import { api, ApiError, type CommittedFileExportResponse, type PreparedFileExportResponse } from "../api/client";

export type ExportStage =
  | "checking"
  | "downloading"
  | "verifying"
  | "saving"
  | "acknowledging";

export interface SaveFilePickerWritable {
  write(data: Uint8Array | Blob | ArrayBuffer): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export interface SaveFilePickerHandle {
  name?: string;
  createWritable(): Promise<SaveFilePickerWritable>;
  getFile(): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  remove?: () => Promise<void>;
}

export type SaveFilePickerFn = (options?: {
  suggestedName?: string;
}) => Promise<SaveFilePickerHandle>;

export interface PendingBrowserSave {
  exportId: string;
  fileId: string;
  name: string;
  mediaType: string;
  size: number;
  sha256: string;
  chunks: number;
  bytes: Uint8Array;
}

export type FileExportOutcome =
  | {
      status: "exported";
      fileId: string;
      name: string;
      size: number;
      sha256: string;
      chunks: number;
      savedPath?: string;
      contentDeleted: boolean;
      receipt: JSONValue;
    }
  | {
      status: "cancelled";
      fileId: string;
      name: string;
      message: string;
    }
  | {
      status: "needs_save_gesture";
      fileId: string;
      name: string;
      pending: PendingBrowserSave;
      message: string;
    }
  | {
      status: "failed";
      fileId: string;
      name: string;
      code: string;
      message: string;
    };

export interface ExportFileOptions {
  file: JSONObject;
  signal?: AbortSignal;
  onStage?: (stage: ExportStage) => void;
  saveFilePicker?: SaveFilePickerFn | null;
}

function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof ApiError && err.code === "cancelled") return true;
  if (typeof err === "object" && "name" in err && (err as { name?: string }).name === "AbortError") {
    return true;
  }
  return false;
}

function isSecurityGestureError(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === "object" &&
    "name" in err &&
    (err as { name?: string }).name === "SecurityError"
  );
}

function isNativeFunction(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  try {
    return Function.prototype.toString.call(fn).includes("[native code]");
  } catch {
    return false;
  }
}

export function resolveSaveFilePicker(
  override?: SaveFilePickerFn | null,
): SaveFilePickerFn | null {
  if (override !== undefined) return override;
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { showSaveFilePicker?: SaveFilePickerFn })
    .showSaveFilePicker;
  if (typeof candidate !== "function") return null;

  // Headless Chromium exposes a native showSaveFilePicker stub that always rejects with
  // AbortError because there is no OS file dialog. Allow explicit test mocks, and in
  // automated headless Chromium fall back cleanly to the verified Blob browser download.
  const isHeadlessAutomated =
    typeof navigator !== "undefined" &&
    (navigator.webdriver === true || /HeadlessChrome/i.test(navigator.userAgent ?? ""));
  if (isHeadlessAutomated && isNativeFunction(candidate)) {
    return null;
  }
  return candidate.bind(window);
}

async function readResponseBytes(
  response: Response,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!response.ok) {
    let message = `Failed to fetch verified file bytes (HTTP ${response.status}).`;
    let code = "internal";
    try {
      const parsed = (await response.json()) as { error?: { code?: string; message?: string } };
      if (parsed?.error?.message) message = parsed.error.message;
      if (parsed?.error?.code) code = parsed.error.code;
    } catch {
      // Non-JSON error body
    }
    throw new ApiError(message, code, response.status);
  }

  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel().catch(() => {});
          throw new DOMException("Export cancelled.", "AbortError");
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          total += value.byteLength;
          if (total > expectedSize) {
            await reader.cancel().catch(() => {});
            throw new ApiError(
              `Downloaded content exceeded expected size (${expectedSize} bytes).`,
              "integrity",
              422,
            );
          }
          parts.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }

  if (signal?.aborted) {
    throw new DOMException("Export cancelled.", "AbortError");
  }
  const buf = await response.arrayBuffer();
  if (signal?.aborted) {
    throw new DOMException("Export cancelled.", "AbortError");
  }
  return new Uint8Array(buf);
}

function triggerVerifiedBlobDownload(
  bytes: Uint8Array,
  fileName: string,
  mediaType: string,
  expectedSize: number,
): void {
  const safeBytes =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
      ? bytes
      : bytes.slice();
  const blob = new Blob([safeBytes as BlobPart], {
    type: mediaType || "application/octet-stream",
  });
  if (blob.size !== expectedSize) {
    throw new ApiError(
      `Local download blob size mismatch: expected ${expectedSize} bytes, created ${blob.size} bytes.`,
      "integrity",
      422,
    );
  }
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function" || typeof document === "undefined") {
    throw new ApiError("Browser download API is unavailable in this environment.", "prerequisite", 400);
  }
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore revoke errors
      }
    }, 60_000);
  }
}

async function saveViaPickerAndVerify(
  picker: SaveFilePickerFn,
  pending: PendingBrowserSave,
): Promise<void> {
  const handle = await picker({ suggestedName: pending.name });
  const writable = await handle.createWritable();
  let closed = false;
  try {
    await writable.write(pending.bytes);
    await writable.close();
    closed = true;
  } catch (err) {
    if (!closed) {
      await writable.abort(err).catch(() => {});
    }
    throw err;
  }

  // Post-save readback verification against actual saved bytes on disk
  const savedFile = await handle.getFile();
  const savedBytes = new Uint8Array(await savedFile.arrayBuffer());
  const savedSha256 = await sha256Hex(savedBytes);
  if (savedFile.size !== pending.size || savedBytes.byteLength !== pending.size) {
    if (typeof handle.remove === "function") {
      await handle.remove().catch(() => {});
    }
    throw new ApiError(
      `Saved file size verification failed: expected ${pending.size} bytes, found ${savedBytes.byteLength} bytes.`,
      "integrity",
      422,
    );
  }
  if (savedSha256 !== pending.sha256) {
    if (typeof handle.remove === "function") {
      await handle.remove().catch(() => {});
    }
    throw new ApiError(
      "Saved file SHA-256 verification failed after writing. Export was not acknowledged.",
      "integrity",
      422,
    );
  }
}

function outcomeFromCommit(
  committed: CommittedFileExportResponse,
  fallbackName: string,
): FileExportOutcome {
  const receiptObj = asObject(committed.receipt);
  return {
    status: "exported",
    fileId: committed.file_id,
    name: committed.name || fallbackName,
    size: committed.size,
    sha256: committed.sha256,
    chunks: committed.chunks,
    savedPath: committed.saved_path,
    contentDeleted: asBool(receiptObj?.content_deleted) === true,
    receipt: committed.receipt,
  };
}

export async function completePendingBrowserSave(
  pending: PendingBrowserSave,
  options?: {
    onStage?: (stage: ExportStage) => void;
    saveFilePicker?: SaveFilePickerFn | null;
  },
): Promise<FileExportOutcome> {
  const picker = resolveSaveFilePicker(options?.saveFilePicker);
  try {
    options?.onStage?.("saving");
    if (picker) {
      await saveViaPickerAndVerify(picker, pending);
    } else {
      triggerVerifiedBlobDownload(pending.bytes, pending.name, pending.mediaType, pending.size);
    }
    options?.onStage?.("acknowledging");
    const committed = await api.commitFileExport(pending.exportId);
    return outcomeFromCommit(committed, pending.name);
  } catch (err) {
    await api.cancelFileExport(pending.exportId).catch(() => {});
    if (isAbortError(err)) {
      return {
        status: "cancelled",
        fileId: pending.fileId,
        name: pending.name,
        message: `Export cancelled for ${pending.name}. No file was saved.`,
      };
    }
    return {
      status: "failed",
      fileId: pending.fileId,
      name: pending.name,
      code: err instanceof ApiError ? err.code : "internal",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function cancelPendingBrowserSave(pending: PendingBrowserSave): Promise<FileExportOutcome> {
  await api.cancelFileExport(pending.exportId).catch(() => {});
  return {
    status: "cancelled",
    fileId: pending.fileId,
    name: pending.name,
    message: `Export cancelled for ${pending.name}. No file was saved.`,
  };
}

export async function exportFileCopy(options: ExportFileOptions): Promise<FileExportOutcome> {
  const fileId = asString(options.file.id) ?? "";
  const safeFallbackName = sanitizeExportFilename(asString(options.file.name), fileId);
  const expectedKnownSha = asString(options.file.sha256);

  if (!fileId) {
    return {
      status: "failed",
      fileId: "",
      name: safeFallbackName,
      code: "invalid",
      message: "Select a valid file before exporting.",
    };
  }

  let prepared: PreparedFileExportResponse | null = null;
  let handedOffPending = false;

  try {
    // Electron desktop path: check metadata -> native Save dialog -> atomic server save + verify + receipt
    if (typeof window !== "undefined" && window.foundationDesktop?.isElectron) {
      options.onStage?.("checking");
      const metaRes = await api.query({ kind: "file", id: fileId });
      const meta = parseVerifiedFileMeta(metaRes.response.data, fileId);
      if (isValidSha256Hex(expectedKnownSha) && meta.sha256 !== expectedKnownSha) {
        throw new ApiError("File SHA-256 metadata mismatch.", "integrity", 422);
      }
      if (options.signal?.aborted) {
        throw new DOMException("Export cancelled.", "AbortError");
      }

      const chosenPath = await window.foundationDesktop.saveFile({
        title: "Export copy",
        defaultPath: meta.name,
      });
      if (!chosenPath) {
        return {
          status: "cancelled",
          fileId,
          name: meta.name,
          message: `Export cancelled for ${meta.name}. No file was saved.`,
        };
      }

      options.onStage?.("downloading");
      const committed = await api.exportFileToPath(fileId, {
        destinationPath: chosenPath,
        signal: options.signal,
      });
      return outcomeFromCommit(committed, meta.name);
    }

    // Browser path: stage & verify chunks on local server -> fetch & verify bytes -> local save -> receipt
    options.onStage?.("downloading");
    prepared = await api.prepareFileExport(fileId, { signal: options.signal });

    if (
      !prepared.export_id ||
      prepared.file_id !== fileId ||
      !Number.isInteger(prepared.size) ||
      prepared.size < 0 ||
      !isValidSha256Hex(prepared.sha256)
    ) {
      throw new ApiError("Server returned invalid prepared export metadata.", "incompatible", 500);
    }
    if (isValidSha256Hex(expectedKnownSha) && prepared.sha256 !== expectedKnownSha) {
      throw new ApiError(
        "File SHA-256 digest mismatch between file list and downloaded metadata.",
        "integrity",
        422,
      );
    }

    const safeName = sanitizeExportFilename(prepared.name, fileId);

    options.onStage?.("verifying");
    const response = await api.fetchExportBytes(prepared.export_id, { signal: options.signal });
    const headerSha = response.headers?.get?.("x-foundation-file-sha256");
    const headerSize = response.headers?.get?.("x-foundation-file-size");
    if (headerSha && headerSha !== prepared.sha256) {
      throw new ApiError("Export byte stream SHA-256 header mismatch.", "integrity", 422);
    }
    if (headerSize && Number.parseInt(headerSize, 10) !== prepared.size) {
      throw new ApiError("Export byte stream size header mismatch.", "integrity", 422);
    }

    const bytes = await readResponseBytes(response, prepared.size, options.signal);
    if (bytes.byteLength < prepared.size) {
      throw new ApiError(
        `Truncated content while reading export: expected ${prepared.size} bytes, received ${bytes.byteLength} bytes.`,
        "integrity",
        422,
      );
    }
    if (bytes.byteLength !== prepared.size) {
      throw new ApiError(
        `Export size mismatch: expected ${prepared.size} bytes, received ${bytes.byteLength} bytes.`,
        "integrity",
        422,
      );
    }

    const actualSha256 = await sha256Hex(bytes);
    if (actualSha256 !== prepared.sha256) {
      throw new ApiError(
        `Export SHA-256 hash mismatch: expected ${prepared.sha256.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}….`,
        "integrity",
        422,
      );
    }

    if (options.signal?.aborted) {
      throw new DOMException("Export cancelled.", "AbortError");
    }

    const pending: PendingBrowserSave = {
      exportId: prepared.export_id,
      fileId,
      name: safeName,
      mediaType: prepared.media_type || "application/octet-stream",
      size: prepared.size,
      sha256: prepared.sha256,
      chunks: prepared.chunks,
      bytes,
    };

    options.onStage?.("saving");
    const picker = resolveSaveFilePicker(options.saveFilePicker);
    if (picker) {
      try {
        await saveViaPickerAndVerify(picker, pending);
      } catch (pickerErr) {
        if (isSecurityGestureError(pickerErr)) {
          handedOffPending = true;
          return {
            status: "needs_save_gesture",
            fileId,
            name: safeName,
            pending,
            message: `Verified ${safeName} (${prepared.size} bytes). Click Save verified copy to choose where to save it.`,
          };
        }
        throw pickerErr;
      }
    } else {
      triggerVerifiedBlobDownload(bytes, safeName, pending.mediaType, prepared.size);
    }

    options.onStage?.("acknowledging");
    const committed = await api.commitFileExport(prepared.export_id);
    prepared = null; // Committed; do not cancel in catch/finally
    return outcomeFromCommit(committed, safeName);
  } catch (err) {
    if (prepared && !handedOffPending) {
      await api.cancelFileExport(prepared.export_id).catch(() => {});
    }
    const name = prepared ? sanitizeExportFilename(prepared.name, fileId) : safeFallbackName;
    if (options.signal?.aborted || isAbortError(err)) {
      return {
        status: "cancelled",
        fileId,
        name,
        message: `Export cancelled for ${name}. No file was saved.`,
      };
    }
    return {
      status: "failed",
      fileId,
      name,
      code: err instanceof ApiError ? err.code : "internal",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
