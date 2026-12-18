import type { CLIFailure, JSONValue } from "./types.js";
import { asBool, asNumber, asObject, asString } from "./types.js";

export const FILE_CHUNK_SIZE = 256 * 1024; // 256 KiB (matches fdn domain.FileChunkSize)
export const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GiB (matches fdn domain.MaxFileSize)

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const STRICT_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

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

export interface VerifiedFileMeta {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  sha256: string;
  state: string;
  ownerId?: string;
  transferTo?: string;
  deleteAfterDownload: boolean;
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

export function sha256HexSync(data: Uint8Array): string {
  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const byteLen = data.byteLength;
  const totalBlocks = Math.floor((byteLen + 9 + 63) / 64);
  const padded = new Uint8Array(totalBlocks * 64);
  padded.set(data, 0);
  padded[byteLen] = 0x80;

  const bitLenHi = Math.floor(byteLen / 0x20000000);
  const bitLenLo = (byteLen << 3) >>> 0;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.byteLength - 8, bitLenHi, false);
  view.setUint32(padded.byteLength - 4, bitLenLo, false);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.byteLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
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

    for (let i = 0; i < 64; i++) {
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
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("");
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest === "function") {
    try {
      const view =
        data.byteOffset === 0 &&
        data.byteLength === data.buffer.byteLength &&
        data.buffer instanceof ArrayBuffer
          ? data.buffer
          : data.slice().buffer;
      const digest = await globalThis.crypto.subtle.digest("SHA-256", view);
      const bytes = new Uint8Array(digest);
      let hex = "";
      for (let i = 0; i < bytes.length; i++) {
        hex += bytes[i].toString(16).padStart(2, "0");
      }
      return hex;
    } catch {
      // Fall back to pure-TS SHA-256 when SubtleCrypto rejects cross-realm buffers (e.g. jsdom)
    }
  }
  return sha256HexSync(data);
}

export function encodeBase64(bytes: Uint8Array): string {
  if (typeof globalThis.Buffer !== "undefined") {
    return globalThis.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function decodeStrictBase64(encoded: string): Uint8Array {
  if (encoded === "") return new Uint8Array(0);
  if (!STRICT_BASE64_PATTERN.test(encoded)) {
    const failure: CLIFailure = {
      code: "integrity",
      message: "Download chunk contained invalid base64 content.",
      retryable: false,
    };
    throw failure;
  }
  if (typeof globalThis.Buffer !== "undefined") {
    const buf = globalThis.Buffer.from(encoded, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function sanitizeExportFilename(name: string | undefined, fallbackId: string): string {
  const safeFallback = `${fallbackId.replace(/[^A-Za-z0-9._-]/g, "_") || "foundation-file"}.bin`;
  if (!name) return safeFallback;
  const cleaned = name
    .replace(/[\x00-\x1f\x7f]/g, "")
    .split(/[\\/]/)
    .pop()
    ?.trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return safeFallback;
  }
  return cleaned.slice(0, 255);
}

export function parseVerifiedFileMeta(raw: JSONValue, expectedId: string): VerifiedFileMeta {
  const obj = asObject(raw);
  if (!obj) {
    throw {
      code: "incompatible",
      message: "File metadata response was empty or invalid.",
      retryable: false,
    } satisfies CLIFailure;
  }
  const id = asString(obj.id);
  const size = asNumber(obj.size);
  const sha256 = asString(obj.sha256);
  const deleted = asBool(obj.deleted) === true;
  const state = asString(obj.state) ?? (deleted ? "deleted" : "ready");

  if (id !== expectedId) {
    throw {
      code: "incompatible",
      message: "File metadata ID did not match the requested file.",
      retryable: false,
    } satisfies CLIFailure;
  }
  if (deleted || state !== "ready") {
    throw {
      code: "prerequisite",
      message: `File content is unavailable (state: ${deleted ? "deleted" : state}).`,
      retryable: false,
    } satisfies CLIFailure;
  }
  if (
    size === undefined ||
    !Number.isInteger(size) ||
    size < 0 ||
    size > MAX_FILE_SIZE ||
    !isValidSha256Hex(sha256)
  ) {
    throw {
      code: "incompatible",
      message: "File metadata is missing a valid bounded size or SHA-256 digest.",
      retryable: false,
    } satisfies CLIFailure;
  }

  return {
    id,
    name: sanitizeExportFilename(asString(obj.name), id),
    mediaType: asString(obj.media_type) ?? asString(obj.mime_type) ?? "application/octet-stream",
    size,
    sha256,
    state,
    ownerId: asString(obj.owner_id),
    transferTo: asString(obj.transfer_to) ?? asString(obj.recipient_id),
    deleteAfterDownload:
      asBool(obj.delete_after_download) ?? asBool(obj.auto_delete_after_download) ?? false,
  };
}

export function validateDecodedChunk(
  raw: JSONValue,
  expectedFileId: string,
  expectedOffset: number,
  expectedLength: number,
  hashFn: (bytes: Uint8Array) => string = sha256HexSync,
): { bytes: Uint8Array; sha256: string } {
  const obj = asObject(raw);
  if (!obj) {
    throw {
      code: "integrity",
      message: `Download chunk at offset ${expectedOffset} was empty or invalid.`,
      retryable: false,
    } satisfies CLIFailure;
  }
  const fileId = asString(obj.file_id);
  const offset = asNumber(obj.offset);
  const encodedData = asString(obj.data);
  const declaredSha256 = asString(obj.sha256);

  if (fileId !== expectedFileId || offset !== expectedOffset) {
    throw {
      code: "integrity",
      message: `Download chunk identity or offset mismatch at offset ${expectedOffset}.`,
      retryable: false,
    } satisfies CLIFailure;
  }
  if (encodedData === undefined) {
    throw {
      code: "integrity",
      message: `Download chunk at offset ${expectedOffset} is missing data bytes.`,
      retryable: false,
    } satisfies CLIFailure;
  }
  const bytes = decodeStrictBase64(encodedData);
  if (bytes.byteLength < expectedLength) {
    throw {
      code: "integrity",
      message: `Truncated content at offset ${expectedOffset}: expected ${expectedLength} bytes, received ${bytes.byteLength} bytes.`,
      retryable: false,
    } satisfies CLIFailure;
  }
  if (bytes.byteLength > expectedLength) {
    throw {
      code: "integrity",
      message: `Oversized chunk at offset ${expectedOffset}: expected ${expectedLength} bytes, received ${bytes.byteLength} bytes.`,
      retryable: false,
    } satisfies CLIFailure;
  }
  if (!isValidSha256Hex(declaredSha256)) {
    throw {
      code: "integrity",
      message: `Download chunk at offset ${expectedOffset} is missing a valid SHA-256 digest.`,
      retryable: false,
    } satisfies CLIFailure;
  }
  const actualSha256 = hashFn(bytes);
  if (actualSha256 !== declaredSha256) {
    throw {
      code: "integrity",
      message: `Chunk SHA-256 hash mismatch at offset ${expectedOffset}.`,
      retryable: false,
    } satisfies CLIFailure;
  }

  return { bytes, sha256: declaredSha256 };
}
