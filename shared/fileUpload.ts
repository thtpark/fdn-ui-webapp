import type { JSONObject, JSONValue, Mutation } from "./types.js";
import { asBool, asNumber, asObject, asString, isOutcomeUnknown } from "./types.js";

export const FILE_CHUNK_SIZE = 256 * 1024; // 256 KiB (matches fdn domain.FileChunkSize)
export const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GiB (matches fdn domain.MaxFileSize)

export const DEFAULT_FINALIZE_REASON = "Finalize uploaded file from Foundation web UI";
export const DEFAULT_PUBLISH_REASON = "Publish uploaded file to team from Foundation web UI";

export type FileUploadVisibility = "private" | "team" | "transfer";
export type FileUploadStage = "hashing" | "begin" | "uploading" | "finalizing" | "publishing";

export interface FileSliceSource {
  readonly name: string;
  readonly type?: string;
  readonly size: number;
  sliceBytes(start: number, end: number): Promise<Uint8Array>;
}

export interface FileUploadDeclaration {
  name: string;
  media_type: string;
  size: number;
  sha256: string;
  transfer_to: string;
  delete_after_download: boolean;
}

export interface FileUploadResumeState {
  baseOperationId: string;
  declarationKey: string;
  fileId?: string;
  stage: Exclude<FileUploadStage, "hashing">;
}

export interface FileUploadProgress {
  stage: FileUploadStage;
  fileId?: string;
  hashedBytes?: number;
  uploadedBytes: number;
  totalBytes: number;
  chunkIndex?: number;
  chunkCount?: number;
}

export interface FileUploadSuccess {
  ok: true;
  file: JSONObject;
  baseOperationId: string;
}

export interface FileUploadFailure {
  ok: false;
  stage: FileUploadStage;
  error: string;
  code?: string;
  aborted?: boolean;
  fileId?: string;
  uploadedBytes: number;
  totalBytes: number;
  resumeState: FileUploadResumeState | null;
}

export type FileUploadOutcome = FileUploadSuccess | FileUploadFailure;

export interface FileUploadMutateResult {
  data: JSONValue;
}

export type FileUploadMutateFn = (
  mutation: Mutation,
  operationId: string,
) => Promise<FileUploadMutateResult>;

export interface FileUploadAbortSignal {
  readonly aborted: boolean;
}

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

export class StreamingSha256 {
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;
  private readonly block = new Uint8Array(64);
  private readonly words = new Uint32Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private finalized = false;

  public update(data: Uint8Array): this {
    if (this.finalized) {
      throw new Error("Cannot update finalized SHA-256 hasher.");
    }
    let offset = 0;
    this.totalBytes += data.length;
    if (this.blockLen > 0) {
      const needed = 64 - this.blockLen;
      const take = Math.min(needed, data.length);
      this.block.set(data.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.processBlock(this.block, 0);
        this.blockLen = 0;
      }
    }
    while (offset + 64 <= data.length) {
      this.processBlock(data, offset);
      offset += 64;
    }
    if (offset < data.length) {
      const remaining = data.length - offset;
      this.block.set(data.subarray(offset), 0);
      this.blockLen = remaining;
    }
    return this;
  }

  public digestHex(): string {
    if (this.finalized) {
      throw new Error("SHA-256 digest already finalized.");
    }
    this.finalized = true;
    const bitLen = this.totalBytes * 8;
    const bitLenHigh = Math.floor(bitLen / 0x100000000);
    const bitLenLow = bitLen >>> 0;

    this.block[this.blockLen++] = 0x80;
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.processBlock(this.block, 0);
      this.blockLen = 0;
    }
    this.block.fill(0, this.blockLen, 56);
    this.block[56] = (bitLenHigh >>> 24) & 0xff;
    this.block[57] = (bitLenHigh >>> 16) & 0xff;
    this.block[58] = (bitLenHigh >>> 8) & 0xff;
    this.block[59] = bitLenHigh & 0xff;
    this.block[60] = (bitLenLow >>> 24) & 0xff;
    this.block[61] = (bitLenLow >>> 16) & 0xff;
    this.block[62] = (bitLenLow >>> 8) & 0xff;
    this.block[63] = bitLenLow & 0xff;
    this.processBlock(this.block, 0);

    const out = [this.h0, this.h1, this.h2, this.h3, this.h4, this.h5, this.h6, this.h7];
    return out.map((n) => (n >>> 0).toString(16).padStart(8, "0")).join("");
  }

  private processBlock(buf: Uint8Array, offset: number): void {
    const w = this.words;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] =
        ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }
}

export function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

export function sha256Hex(bytes: Uint8Array): string {
  return new StreamingSha256().update(bytes).digestHex();
}

export function sha256Text(text: string): string {
  return sha256Hex(encodeUtf8(text));
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHABET.length; i++) {
  B64_DECODE[B64_ALPHABET.charCodeAt(i)] = i;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const parts: string[] = [];
  const len = bytes.length;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    parts.push(
      B64_ALPHABET[(n >>> 18) & 63] +
        B64_ALPHABET[(n >>> 12) & 63] +
        B64_ALPHABET[(n >>> 6) & 63] +
        B64_ALPHABET[n & 63],
    );
  }
  if (i < len) {
    const b0 = bytes[i];
    if (i + 1 < len) {
      const b1 = bytes[i + 1];
      const n = (b0 << 16) | (b1 << 8);
      parts.push(
        B64_ALPHABET[(n >>> 18) & 63] +
          B64_ALPHABET[(n >>> 12) & 63] +
          B64_ALPHABET[(n >>> 6) & 63] +
          "=",
      );
    } else {
      const n = b0 << 16;
      parts.push(B64_ALPHABET[(n >>> 18) & 63] + B64_ALPHABET[(n >>> 12) & 63] + "==");
    }
  }
  return parts.join("");
}

export function base64ToBytes(encoded: string): Uint8Array {
  const clean = encoded.replace(/\r?\n/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw new Error("Invalid base64 chunk payload length.");
  }
  let pad = 0;
  if (clean.endsWith("==")) pad = 2;
  else if (clean.endsWith("=")) pad = 1;
  const outLen = (clean.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let outOffset = 0;

  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 128 ? B64_DECODE[c0] : -1;
    const v1 = c1 < 128 ? B64_DECODE[c1] : -1;
    const isLast = i + 4 === clean.length;
    const v2 = c2 === 61 && isLast && pad === 2 ? 0 : c2 < 128 ? B64_DECODE[c2] : -1;
    const v3 = c3 === 61 && isLast && pad >= 1 ? 0 : c3 < 128 ? B64_DECODE[c3] : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw new Error("Invalid base64 character in chunk payload.");
    }
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outOffset++] = (triple >>> 16) & 0xff;
    if (outOffset < outLen) out[outOffset++] = (triple >>> 8) & 0xff;
    if (outOffset < outLen) out[outOffset++] = triple & 0xff;
  }
  return out;
}

const MIME_TOKEN_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function isValidSha256Hex(value: string): boolean {
  return SHA256_PATTERN.test(value);
}

export function canonicalizeMediaType(raw: string | undefined): string {
  const base = (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base || base.length > 128 || !MIME_TOKEN_PATTERN.test(base)) {
    return "application/octet-stream";
  }
  return base;
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f)) return true;
  }
  return false;
}

export function validateUploadFileName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255) {
    throw { code: "invalid", message: "File name must be between 1 and 255 characters.", retryable: false };
  }
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    hasControlChar(trimmed)
  ) {
    throw {
      code: "invalid",
      message: "File name must be a single safe name, not a path.",
      retryable: false,
    };
  }
  return trimmed;
}

const SUPPORTED_FILE_BEGIN_KEYS = new Set([
  "name",
  "media_type",
  "size",
  "sha256",
  "transfer_to",
  "delete_after_download",
  "operation_id",
  "expected_revision",
]);

export function buildFileBeginBody(declaration: FileUploadDeclaration): JSONObject {
  const body: JSONObject = {
    name: declaration.name,
    media_type: declaration.media_type,
    size: declaration.size,
    sha256: declaration.sha256,
    delete_after_download: declaration.delete_after_download,
  };
  if (declaration.transfer_to) {
    body.transfer_to = declaration.transfer_to;
  }
  return body;
}

export function validateFileBeginBody(body: JSONObject): FileUploadDeclaration {
  for (const key of Object.keys(body)) {
    if (!SUPPORTED_FILE_BEGIN_KEYS.has(key)) {
      throw {
        code: "invalid",
        message: `Unsupported file upload field "${key}".`,
        retryable: false,
      };
    }
  }
  const name = validateUploadFileName(asString(body.name) ?? "");
  const mediaType = asString(body.media_type) ?? "";
  if (
    !mediaType ||
    mediaType.length > 128 ||
    mediaType !== mediaType.trim().toLowerCase() ||
    !MIME_TOKEN_PATTERN.test(mediaType)
  ) {
    throw {
      code: "invalid",
      message: "media_type must be a canonical MIME type without parameters.",
      retryable: false,
    };
  }
  const size = asNumber(body.size);
  const sha256 = asString(body.sha256) ?? "";
  if (
    size === undefined ||
    !Number.isInteger(size) ||
    size < 0 ||
    size > MAX_FILE_SIZE ||
    !isValidSha256Hex(sha256)
  ) {
    throw {
      code: "invalid",
      message: "File requires a SHA-256 and a size between zero and 1 GiB.",
      retryable: false,
    };
  }
  if (body.transfer_to !== undefined && typeof body.transfer_to !== "string") {
    throw {
      code: "invalid",
      message: "transfer_to must be a string agent ID.",
      retryable: false,
    };
  }
  if (
    body.delete_after_download !== undefined &&
    typeof body.delete_after_download !== "boolean"
  ) {
    throw {
      code: "invalid",
      message: "delete_after_download must be a boolean.",
      retryable: false,
    };
  }
  const transferTo = (asString(body.transfer_to) ?? "").trim();
  const deleteAfterDownload = asBool(body.delete_after_download) ?? false;
  if (deleteAfterDownload && !transferTo) {
    throw {
      code: "invalid",
      message: "Automatic deletion requires one explicit transfer recipient.",
      retryable: false,
    };
  }
  return {
    name,
    media_type: mediaType,
    size,
    sha256,
    transfer_to: transferTo,
    delete_after_download: deleteAfterDownload,
  };
}

export function deriveFileOperationId(baseOperationId: string, stage: string): string {
  return `op_${sha256Text(`${baseOperationId}:${stage}`)}`;
}

export function createBaseUploadOperationId(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (randomUuid) {
    return `ui_${randomUuid}`;
  }
  const rand = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 14)}`;
  return `ui_${sha256Text(rand).slice(0, 32)}`;
}

export function declarationKey(decl: FileUploadDeclaration): string {
  return JSON.stringify([
    decl.name,
    decl.media_type,
    decl.size,
    decl.sha256,
    decl.transfer_to,
    decl.delete_after_download,
  ]);
}

function extractFailureInfo(err: unknown): {
  message: string;
  code?: string;
  retryable: boolean;
  aborted: boolean;
} {
  if (err && typeof err === "object") {
    const rec = err as { name?: unknown; code?: unknown; message?: unknown; retryable?: unknown };
    const aborted = rec.name === "AbortError" || rec.code === "cancelled";
    const code = typeof rec.code === "string" ? rec.code : aborted ? "cancelled" : undefined;
    const message =
      typeof rec.message === "string" && rec.message.trim()
        ? rec.message.trim()
        : err instanceof Error
          ? err.message
          : String(err);
    const retryable = typeof rec.retryable === "boolean" ? rec.retryable : false;
    return { message, code, retryable, aborted };
  }
  return { message: String(err), retryable: false, aborted: false };
}

function isDefiniteRejection(code: string | undefined, aborted: boolean): boolean {
  if (aborted || !code) return false;
  return !isOutcomeUnknown({ code, message: "", retryable: false });
}

function parseSharedFile(data: JSONValue): JSONObject {
  const obj = asObject(data);
  if (!obj || !asString(obj.id)) {
    throw {
      code: "incompatible",
      message: "Upload response did not return a valid SharedFile record.",
      retryable: false,
    };
  }
  return obj;
}

function assertBeginMatchesDeclaration(file: JSONObject, decl: FileUploadDeclaration): {
  id: string;
  state: string;
  uploadedBytes: number;
  teamReadable: boolean;
  revision: number;
} {
  const id = asString(file.id) ?? "";
  const name = asString(file.name) ?? "";
  const mediaType = asString(file.media_type) ?? "";
  const size = asNumber(file.size);
  const sha256 = asString(file.sha256) ?? "";
  const transferTo = asString(file.transfer_to) ?? "";
  const deleteAfter = asBool(file.delete_after_download) ?? false;
  const uploadedBytes = asNumber(file.uploaded_bytes) ?? 0;
  const state = asString(file.state) ?? "";
  const teamReadable = asBool(file.team_readable) ?? false;
  const revision = asNumber(file.revision) ?? 1;

  if (
    !id ||
    name !== decl.name ||
    mediaType !== decl.media_type ||
    size !== decl.size ||
    sha256 !== decl.sha256 ||
    transferTo !== decl.transfer_to ||
    deleteAfter !== decl.delete_after_download ||
    uploadedBytes < 0 ||
    uploadedBytes > decl.size ||
    (uploadedBytes !== decl.size && uploadedBytes % FILE_CHUNK_SIZE !== 0)
  ) {
    throw {
      code: "internal",
      message: "Staged upload response did not match its exact immutable proposal.",
      retryable: false,
    };
  }
  return { id, state, uploadedBytes, teamReadable, revision };
}

function assertFinalizedMatchesDeclaration(
  file: JSONObject,
  fileId: string,
  decl: FileUploadDeclaration,
): { revision: number; teamReadable: boolean } {
  const id = asString(file.id) ?? "";
  const state = asString(file.state) ?? "";
  const name = asString(file.name) ?? "";
  const mediaType = asString(file.media_type) ?? "";
  const size = asNumber(file.size);
  const sha256 = asString(file.sha256) ?? "";
  const uploadedBytes = asNumber(file.uploaded_bytes);
  const transferTo = asString(file.transfer_to) ?? "";
  const deleteAfter = asBool(file.delete_after_download) ?? false;
  if (
    id !== fileId ||
    state !== "ready" ||
    name !== decl.name ||
    mediaType !== decl.media_type ||
    size !== decl.size ||
    sha256 !== decl.sha256 ||
    uploadedBytes !== decl.size ||
    transferTo !== decl.transfer_to ||
    deleteAfter !== decl.delete_after_download
  ) {
    throw {
      code: "internal",
      message: "File finalization response did not match the exact verified upload.",
      retryable: false,
    };
  }
  return {
    revision: asNumber(file.revision) ?? 2,
    teamReadable: asBool(file.team_readable) ?? false,
  };
}

export async function computeSourceDigest(
  source: FileSliceSource,
  options?: {
    signal?: FileUploadAbortSignal;
    onProgress?: (hashedBytes: number, totalBytes: number) => void;
  },
): Promise<{ size: number; sha256: string }> {
  if (!Number.isInteger(source.size) || source.size < 0 || source.size > MAX_FILE_SIZE) {
    throw {
      code: "invalid",
      message: "File size must be between 0 bytes and 1 GiB.",
      retryable: false,
    };
  }
  if (options?.signal?.aborted) {
    throw { code: "cancelled", message: "Upload cancelled while hashing file.", retryable: false };
  }
  const hasher = new StreamingSha256();
  let offset = 0;
  while (offset < source.size) {
    if (options?.signal?.aborted) {
      throw { code: "cancelled", message: "Upload cancelled while hashing file.", retryable: false };
    }
    const end = Math.min(offset + FILE_CHUNK_SIZE, source.size);
    const slice = await source.sliceBytes(offset, end);
    if (options?.signal?.aborted) {
      throw { code: "cancelled", message: "Upload cancelled while hashing file.", retryable: false };
    }
    const expected = end - offset;
    if (slice.length !== expected) {
      throw {
        code: "conflict",
        message: "Selected file changed while reading bytes; upload aborted.",
        retryable: false,
      };
    }
    hasher.update(slice);
    offset += slice.length;
    options?.onProgress?.(offset, source.size);
  }
  return { size: offset, sha256: hasher.digestHex() };
}

export async function uploadFileWithContract(params: {
  source: FileSliceSource;
  visibility: FileUploadVisibility;
  recipientId?: string;
  autoDelete?: boolean;
  actorId?: string;
  baseOperationId?: string;
  resumeState?: FileUploadResumeState | null;
  signal?: FileUploadAbortSignal;
  onProgress?: (progress: FileUploadProgress) => void;
  mutate: FileUploadMutateFn;
}): Promise<FileUploadOutcome> {
  const { source, visibility, signal, onProgress, mutate } = params;
  const totalBytes = Number.isFinite(source.size) && source.size >= 0 ? source.size : 0;

  let name: string;
  let mediaType: string;
  let transferTo = "";
  let deleteAfterDownload = false;

  try {
    name = validateUploadFileName(source.name);
    mediaType = canonicalizeMediaType(source.type);
    if (!Number.isInteger(source.size) || source.size < 0 || source.size > MAX_FILE_SIZE) {
      throw {
        code: "invalid",
        message: "File size must be between 0 bytes and 1 GiB.",
        retryable: false,
      };
    }
    if (visibility === "transfer") {
      transferTo = (params.recipientId ?? "").trim();
      if (!transferTo) {
        throw {
          code: "invalid",
          message: "Choose a recipient agent for a direct private transfer.",
          retryable: false,
        };
      }
      if (params.actorId && transferTo === params.actorId) {
        throw {
          code: "invalid",
          message: "Transfer recipient must be a different agent.",
          retryable: false,
        };
      }
      deleteAfterDownload = params.autoDelete === true;
    }
  } catch (err) {
    const info = extractFailureInfo(err);
    const preservedResume = params.resumeState ?? null;
    return {
      ok: false,
      stage: "begin",
      error: info.message,
      code: info.code,
      aborted: info.aborted,
      fileId: preservedResume?.fileId,
      uploadedBytes: 0,
      totalBytes,
      resumeState: preservedResume,
    };
  }

  let digest: { size: number; sha256: string };
  try {
    onProgress?.({ stage: "hashing", hashedBytes: 0, uploadedBytes: 0, totalBytes });
    digest = await computeSourceDigest(source, {
      signal,
      onProgress: (hashedBytes, total) => {
        onProgress?.({ stage: "hashing", hashedBytes, uploadedBytes: 0, totalBytes: total });
      },
    });
  } catch (err) {
    const info = extractFailureInfo(err);
    const preservedResume = params.resumeState ?? null;
    return {
      ok: false,
      stage: "hashing",
      error: info.message,
      code: info.code,
      aborted: info.aborted,
      fileId: preservedResume?.fileId,
      uploadedBytes: 0,
      totalBytes,
      resumeState: preservedResume,
    };
  }

  const declaration: FileUploadDeclaration = {
    name,
    media_type: mediaType,
    size: digest.size,
    sha256: digest.sha256,
    transfer_to: transferTo,
    delete_after_download: deleteAfterDownload,
  };
  const declKey = declarationKey(declaration);
  const matchingResume =
    params.resumeState && params.resumeState.declarationKey === declKey
      ? params.resumeState
      : null;
  const baseOperationId = matchingResume
    ? matchingResume.baseOperationId
    : params.baseOperationId || createBaseUploadOperationId();

  // Stage 1: Begin (or replay exact begin to inspect resumed progress)
  if (signal?.aborted) {
    return {
      ok: false,
      stage: "begin",
      error: "Upload cancelled before starting.",
      code: "cancelled",
      aborted: true,
      fileId: matchingResume?.fileId,
      uploadedBytes: 0,
      totalBytes: declaration.size,
      resumeState: matchingResume,
    };
  }

  onProgress?.({ stage: "begin", uploadedBytes: 0, totalBytes: declaration.size });
  let fileRecord: JSONObject;
  let beginInfo: ReturnType<typeof assertBeginMatchesDeclaration>;
  try {
    const res = await mutate(
      { kind: "fileBegin", body: buildFileBeginBody(declaration) },
      baseOperationId,
    );
    fileRecord = parseSharedFile(res.data);
    beginInfo = assertBeginMatchesDeclaration(fileRecord, declaration);
    if (beginInfo.state === "ready") {
      const finalized = assertFinalizedMatchesDeclaration(fileRecord, beginInfo.id, declaration);
      beginInfo = {
        ...beginInfo,
        uploadedBytes: declaration.size,
        revision: finalized.revision,
        teamReadable: finalized.teamReadable,
      };
    }
  } catch (err) {
    const info = extractFailureInfo(err);
    const keepResume =
      !isDefiniteRejection(info.code, info.aborted) ||
      (matchingResume !== null && info.code !== "conflict" && Boolean(matchingResume.fileId));
    return {
      ok: false,
      stage: "begin",
      error: info.aborted
        ? "Upload interrupted while starting; retry to resume without creating a duplicate."
        : info.message,
      code: info.code,
      aborted: info.aborted,
      fileId: matchingResume?.fileId,
      uploadedBytes: 0,
      totalBytes: declaration.size,
      resumeState: keepResume
        ? {
            baseOperationId,
            declarationKey: declKey,
            fileId: matchingResume?.fileId,
            stage: matchingResume?.stage ?? "begin",
          }
        : null,
    };
  }

  const fileId = beginInfo.id;
  let uploadedBytes = beginInfo.uploadedBytes;
  let state = beginInfo.state;
  let revision = beginInfo.revision;
  let teamReadable = beginInfo.teamReadable;
  const chunkCount = declaration.size === 0 ? 0 : Math.ceil(declaration.size / FILE_CHUNK_SIZE);

  if (state !== "uploading" && state !== "ready") {
    return {
      ok: false,
      stage: "begin",
      error: "Original upload content is no longer available; no new upload was created.",
      code: "prerequisite",
      fileId,
      uploadedBytes,
      totalBytes: declaration.size,
      resumeState: null,
    };
  }

  // Stage 2: Chunk transfer
  if (state === "uploading") {
    const uploadingResume: FileUploadResumeState = {
      baseOperationId,
      declarationKey: declKey,
      fileId,
      stage: "uploading",
    };
    onProgress?.({
      stage: "uploading",
      fileId,
      uploadedBytes,
      totalBytes: declaration.size,
      chunkIndex: Math.floor(uploadedBytes / FILE_CHUNK_SIZE),
      chunkCount,
    });

    for (let offset = uploadedBytes; offset < declaration.size; ) {
      if (signal?.aborted) {
        return {
          ok: false,
          stage: "uploading",
          error: "Upload interrupted before finalization. No file was finalized.",
          code: "cancelled",
          aborted: true,
          fileId,
          uploadedBytes: offset,
          totalBytes: declaration.size,
          resumeState: uploadingResume,
        };
      }
      const end = Math.min(offset + FILE_CHUNK_SIZE, declaration.size);
      let chunk: Uint8Array;
      try {
        chunk = await source.sliceBytes(offset, end);
        if (chunk.length !== end - offset) {
          throw {
            code: "conflict",
            message: "Selected file changed during upload; transfer stopped before finalization.",
            retryable: false,
          };
        }
      } catch (err) {
        const info = extractFailureInfo(err);
        return {
          ok: false,
          stage: "uploading",
          error: info.message,
          code: info.code,
          aborted: info.aborted,
          fileId,
          uploadedBytes: offset,
          totalBytes: declaration.size,
          resumeState: uploadingResume,
        };
      }

      const chunkSha256 = sha256Hex(chunk);
      const chunkOpId = deriveFileOperationId(baseOperationId, `chunk:${offset}`);
      try {
        const chunkRes = await mutate(
          {
            kind: "filePutChunk",
            target: fileId,
            body: {
              offset,
              data: bytesToBase64(chunk),
              sha256: chunkSha256,
            },
          },
          chunkOpId,
        );
        const progressObj = asObject(chunkRes.data);
        const returnedFileId = asString(progressObj?.file_id);
        const returnedBytes = asNumber(progressObj?.uploaded_bytes);
        if (returnedFileId !== fileId || returnedBytes !== offset + chunk.length) {
          throw {
            code: "internal",
            message: "Upload chunk receipt did not match the exact offset.",
            retryable: false,
          };
        }
        offset = returnedBytes;
        uploadedBytes = offset;
        onProgress?.({
          stage: "uploading",
          fileId,
          uploadedBytes,
          totalBytes: declaration.size,
          chunkIndex: Math.min(chunkCount, Math.ceil(uploadedBytes / FILE_CHUNK_SIZE)),
          chunkCount,
        });
      } catch (err) {
        const info = extractFailureInfo(err);
        return {
          ok: false,
          stage: "uploading",
          error: info.aborted
            ? "Upload interrupted before finalization. No file was finalized."
            : info.message,
          code: info.code,
          aborted: info.aborted,
          fileId,
          uploadedBytes: offset,
          totalBytes: declaration.size,
          resumeState: uploadingResume,
        };
      }
    }

    // Stage 3: Finalize
    const finalizingResume: FileUploadResumeState = {
      baseOperationId,
      declarationKey: declKey,
      fileId,
      stage: "finalizing",
    };
    if (signal?.aborted) {
      return {
        ok: false,
        stage: "finalizing",
        error: "Upload interrupted before finalization. No file was finalized.",
        code: "cancelled",
        aborted: true,
        fileId,
        uploadedBytes,
        totalBytes: declaration.size,
        resumeState: finalizingResume,
      };
    }

    onProgress?.({
      stage: "finalizing",
      fileId,
      uploadedBytes,
      totalBytes: declaration.size,
      chunkIndex: chunkCount,
      chunkCount,
    });
    try {
      const finRes = await mutate(
        {
          kind: "fileFinalize",
          target: fileId,
          body: { reason: DEFAULT_FINALIZE_REASON },
        },
        deriveFileOperationId(baseOperationId, "finalize"),
      );
      fileRecord = parseSharedFile(finRes.data);
      const finalized = assertFinalizedMatchesDeclaration(fileRecord, fileId, declaration);
      state = "ready";
      revision = finalized.revision;
      teamReadable = finalized.teamReadable;
    } catch (err) {
      const info = extractFailureInfo(err);
      return {
        ok: false,
        stage: "finalizing",
        error: info.aborted
          ? "Upload interrupted during finalization. Retry to complete without creating a duplicate."
          : info.message,
        code: info.code,
        aborted: info.aborted,
        fileId,
        uploadedBytes,
        totalBytes: declaration.size,
        resumeState: finalizingResume,
      };
    }
  }

  // Stage 4: Explicit team publication if intended visibility is "team"
  if (visibility === "team" && !teamReadable) {
    const publishingResume: FileUploadResumeState = {
      baseOperationId,
      declarationKey: declKey,
      fileId,
      stage: "publishing",
    };
    if (signal?.aborted) {
      return {
        ok: false,
        stage: "publishing",
        error: "Upload finalized privately, but team publication was cancelled before completion.",
        code: "cancelled",
        aborted: true,
        fileId,
        uploadedBytes: declaration.size,
        totalBytes: declaration.size,
        resumeState: publishingResume,
      };
    }
    onProgress?.({
      stage: "publishing",
      fileId,
      uploadedBytes: declaration.size,
      totalBytes: declaration.size,
      chunkIndex: chunkCount,
      chunkCount,
    });
    try {
      const pubRes = await mutate(
        {
          kind: "filePublish",
          target: fileId,
          revision,
          body: { reason: DEFAULT_PUBLISH_REASON },
        },
        deriveFileOperationId(baseOperationId, "publish"),
      );
      fileRecord = parseSharedFile(pubRes.data);
      const published = assertFinalizedMatchesDeclaration(fileRecord, fileId, declaration);
      if (!published.teamReadable) {
        throw {
          code: "internal",
          message: "Team publication response did not match the finalized upload.",
          retryable: false,
        };
      }
      revision = published.revision;
      teamReadable = published.teamReadable;
    } catch (err) {
      const info = extractFailureInfo(err);
      const definiteRejection = isDefiniteRejection(info.code, info.aborted);
      return {
        ok: false,
        stage: "publishing",
        error: info.aborted
          ? "Upload finalized, but team publication was interrupted and its visibility is unconfirmed. Retry to verify visibility or complete publication without creating a duplicate."
          : definiteRejection
            ? `File finalized privately, but publishing to team failed: ${info.message}`
            : `Upload finalized, but team publication could not be confirmed: ${info.message}. Retry to verify visibility or complete publication without creating a duplicate.`,
        code: info.code,
        aborted: info.aborted,
        fileId,
        uploadedBytes: declaration.size,
        totalBytes: declaration.size,
        resumeState: publishingResume,
      };
    }
  }

  // Stage 5: Reconcile actual finalized visibility before reporting success.
  const actualTeamReadable = asBool(fileRecord.team_readable) === true;
  const actualTransferTo = asString(fileRecord.transfer_to) ?? "";
  const publishResume: FileUploadResumeState = {
    baseOperationId,
    declarationKey: declKey,
    fileId,
    stage: "publishing",
  };
  if (visibility === "team" && !actualTeamReadable) {
    return {
      ok: false,
      stage: "publishing",
      error: "Upload finalized, but team visibility could not be verified.",
      code: "internal",
      aborted: false,
      fileId,
      uploadedBytes: declaration.size,
      totalBytes: declaration.size,
      resumeState: publishResume,
    };
  }
  if (visibility === "private" && actualTeamReadable) {
    return {
      ok: false,
      stage: "publishing",
      error: "File is already published to the team and cannot be finalized privately.",
      code: "conflict",
      aborted: false,
      fileId,
      uploadedBytes: declaration.size,
      totalBytes: declaration.size,
      resumeState: publishResume,
    };
  }
  if (
    visibility === "transfer" &&
    (actualTeamReadable || actualTransferTo !== declaration.transfer_to)
  ) {
    return {
      ok: false,
      stage: "publishing",
      error: "Finalized file visibility does not match the requested direct transfer.",
      code: "conflict",
      aborted: false,
      fileId,
      uploadedBytes: declaration.size,
      totalBytes: declaration.size,
      resumeState: publishResume,
    };
  }

  return {
    ok: true,
    file: fileRecord,
    baseOperationId,
  };
}
