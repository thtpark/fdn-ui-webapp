import crypto from "node:crypto";
import zlib from "node:zlib";
import type { CLIFailure } from "../shared/types.js";
import { asBool, asNumber, asObject, asString } from "../shared/types.js";
import {
  isSupportedInlineImageMediaType,
  isValidSharedFileId,
  MAX_INLINE_IMAGE_BYTES,
  MAX_INLINE_IMAGE_DIMENSION,
  MAX_INLINE_IMAGE_PIXELS,
  normalizeMediaType,
  SHARED_FILE_CHUNK_SIZE,
  type InlineImageErrorReason,
} from "../shared/imagePreview.js";
import type { AgentCLIAdapter } from "./cliClient.js";

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const STRICT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_INFLATED_BYTES = 128 * 1024 * 1024; // 128 MiB scanline decompression cap

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export class InlineImageError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly reason: InlineImageErrorReason,
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "InlineImageError";
  }
}

export interface ValidatedRasterImage {
  ok: true;
  mediaType: "image/png";
  width: number;
  height: number;
}

export interface InvalidRasterImage {
  ok: false;
  reason: "corrupt" | "oversized" | "unsupported";
  message: string;
}

export type RasterImageValidationResult = ValidatedRasterImage | InvalidRasterImage;

function checkDimensions(
  width: number,
  height: number,
): { ok: true } | { ok: false; reason: "corrupt" | "oversized"; message: string } {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return { ok: false, reason: "corrupt", message: "Image dimensions are invalid." };
  }
  if (
    width > MAX_INLINE_IMAGE_DIMENSION ||
    height > MAX_INLINE_IMAGE_DIMENSION ||
    width * height > MAX_INLINE_IMAGE_PIXELS
  ) {
    return {
      ok: false,
      reason: "oversized",
      message: "Image dimensions exceed safe inline preview bounds.",
    };
  }
  return { ok: true };
}

function pngChannelsForColorType(colorType: number, bitDepth: number): number | null {
  switch (colorType) {
    case 0: // Grayscale
      return [1, 2, 4, 8, 16].includes(bitDepth) ? 1 : null;
    case 2: // Truecolor RGB
      return [8, 16].includes(bitDepth) ? 3 : null;
    case 3: // Indexed-color
      return [1, 2, 4, 8].includes(bitDepth) ? 1 : null;
    case 4: // Grayscale + alpha
      return [8, 16].includes(bitDepth) ? 2 : null;
    case 6: // Truecolor RGBA
      return [8, 16].includes(bitDepth) ? 4 : null;
    default:
      return null;
  }
}

const ADAM7_START_X = [0, 4, 0, 2, 0, 1, 0];
const ADAM7_STEP_X = [8, 8, 4, 4, 2, 2, 1];
const ADAM7_START_Y = [0, 0, 4, 0, 2, 0, 1];
const ADAM7_STEP_Y = [8, 8, 8, 4, 4, 2, 2];

function computePngExpectedInflatedLayout(
  width: number,
  height: number,
  channels: number,
  bitDepth: number,
  interlace: number,
): { totalBytes: number; passes: Array<{ rows: number; stride: number }> } {
  const passes: Array<{ rows: number; stride: number }> = [];
  let totalBytes = 0;
  if (interlace === 0) {
    const stride = 1 + Math.ceil((width * channels * bitDepth) / 8);
    passes.push({ rows: height, stride });
    totalBytes = height * stride;
  } else {
    for (let p = 0; p < 7; p++) {
      const passW = Math.ceil((width - ADAM7_START_X[p]) / ADAM7_STEP_X[p]);
      const passH = Math.ceil((height - ADAM7_START_Y[p]) / ADAM7_STEP_Y[p]);
      if (passW > 0 && passH > 0) {
        const stride = 1 + Math.ceil((passW * channels * bitDepth) / 8);
        passes.push({ rows: passH, stride });
        totalBytes += passH * stride;
      }
    }
  }
  return { totalBytes, passes };
}

function validatePng(buf: Buffer): RasterImageValidationResult {
  if (buf.length < 45 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, reason: "corrupt", message: "PNG signature or header is invalid." };
  }

  let offset = 8;
  let sawIHDR = false;
  let sawPLTE = false;
  let sawIDAT = false;
  let idatFinished = false;
  let sawIEND = false;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let channels = 0;
  const idatSlices: Buffer[] = [];

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      return { ok: false, reason: "corrupt", message: "PNG chunk is truncated." };
    }
    const chunkLen = buf.readUInt32BE(offset);
    if (chunkLen > 0x7fffffff || offset + 12 + chunkLen > buf.length) {
      return { ok: false, reason: "corrupt", message: "PNG chunk length exceeds file bounds." };
    }
    const typeBuf = buf.subarray(offset + 4, offset + 8);
    for (let i = 0; i < 4; i++) {
      const ch = typeBuf[i];
      const isAlpha = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
      if (!isAlpha) {
        return { ok: false, reason: "corrupt", message: "PNG chunk type is invalid." };
      }
    }
    const type = typeBuf.toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    const expectedCrc = buf.readUInt32BE(dataEnd);
    const actualCrc = crc32(buf.subarray(offset + 4, dataEnd));
    if (actualCrc !== expectedCrc) {
      return { ok: false, reason: "corrupt", message: `PNG ${type} chunk CRC verification failed.` };
    }
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (!sawIHDR) {
      if (type !== "IHDR" || chunkLen !== 13) {
        return { ok: false, reason: "corrupt", message: "PNG must begin with a valid IHDR chunk." };
      }
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filter = data[11];
      interlace = data[12];
      const dimCheck = checkDimensions(width, height);
      if (!dimCheck.ok) {
        return dimCheck;
      }
      const ch = pngChannelsForColorType(colorType, bitDepth);
      if (ch === null || compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return { ok: false, reason: "corrupt", message: "PNG IHDR parameters are invalid." };
      }
      channels = ch;
      sawIHDR = true;
      continue;
    }

    if (type === "IHDR") {
      return { ok: false, reason: "corrupt", message: "Duplicate PNG IHDR chunk." };
    }
    const isCritical = typeBuf[0] >= 65 && typeBuf[0] <= 90;
    if (isCritical && type !== "PLTE" && type !== "IDAT" && type !== "IEND") {
      return {
        ok: false,
        reason: "corrupt",
        message: "PNG contains an unknown critical chunk.",
      };
    }
    if (type === "PLTE") {
      if (sawPLTE) {
        return { ok: false, reason: "corrupt", message: "Duplicate PNG PLTE chunk." };
      }
      if (sawIDAT) {
        return { ok: false, reason: "corrupt", message: "PNG PLTE chunk must precede IDAT." };
      }
      if (colorType === 0 || colorType === 4) {
        return {
          ok: false,
          reason: "corrupt",
          message: "PNG PLTE chunk is invalid for grayscale images.",
        };
      }
      if (chunkLen < 3 || chunkLen > 768 || chunkLen % 3 !== 0) {
        return { ok: false, reason: "corrupt", message: "PNG palette chunk is invalid." };
      }
      const plteEntries = chunkLen / 3;
      if (colorType === 3 && plteEntries > 1 << bitDepth) {
        return {
          ok: false,
          reason: "corrupt",
          message: "PNG palette exceeds bit-depth capacity.",
        };
      }
      sawPLTE = true;
    } else if (type === "IDAT") {
      if (idatFinished) {
        return { ok: false, reason: "corrupt", message: "PNG IDAT chunks must be contiguous." };
      }
      idatSlices.push(data);
      sawIDAT = true;
    } else if (type === "IEND") {
      if (chunkLen !== 0) {
        return { ok: false, reason: "corrupt", message: "PNG IEND chunk must be empty." };
      }
      sawIEND = true;
      break;
    } else if (sawIDAT) {
      idatFinished = true;
    }
  }

  if (!sawIHDR || !sawIDAT || !sawIEND || offset !== buf.length) {
    return { ok: false, reason: "corrupt", message: "PNG structure is incomplete or has trailing data." };
  }
  if (colorType === 3 && !sawPLTE) {
    return { ok: false, reason: "corrupt", message: "Indexed PNG is missing a PLTE palette chunk." };
  }

  const layout = computePngExpectedInflatedLayout(width, height, channels, bitDepth, interlace);
  if (layout.totalBytes <= 0 || layout.totalBytes > MAX_PNG_INFLATED_BYTES) {
    return {
      ok: false,
      reason: "oversized",
      message: "PNG decoded size exceeds safe inline preview bounds.",
    };
  }

  let inflated: Buffer;
  try {
    inflated = zlib.inflateSync(Buffer.concat(idatSlices), {
      maxOutputLength: layout.totalBytes + 1,
    });
  } catch {
    return { ok: false, reason: "corrupt", message: "PNG image stream could not be decompressed." };
  }

  if (inflated.length !== layout.totalBytes) {
    return { ok: false, reason: "corrupt", message: "PNG scanline length does not match IHDR." };
  }

  let rowPos = 0;
  for (const pass of layout.passes) {
    for (let y = 0; y < pass.rows; y++) {
      if (inflated[rowPos] > 4) {
        return { ok: false, reason: "corrupt", message: "PNG scanline filter type is invalid." };
      }
      rowPos += pass.stride;
    }
  }

  return { ok: true, mediaType: "image/png", width, height };
}

/**
 * Validates that raw bytes are a non-empty, bounded, fully decodable image
 * matching an allowlisted server-verified media type (`image/png`). Unvalidated
 * formats (such as JPEG, GIF, WebP), active formats (SVG, HTML, scripts), and
 * disguised or corrupt payloads are rejected without disclosing bytes.
 */
export function validateRasterImageBytes(
  buffer: Buffer,
  declaredMediaType: string,
  maxBytes = MAX_INLINE_IMAGE_BYTES,
): RasterImageValidationResult {
  const mime = normalizeMediaType(declaredMediaType);
  if (!isSupportedInlineImageMediaType(mime)) {
    return {
      ok: false,
      reason: "unsupported",
      message: "File type is not supported for inline image preview.",
    };
  }
  if (buffer.length <= 0) {
    return { ok: false, reason: "corrupt", message: "Image file is empty." };
  }
  if (buffer.length > maxBytes) {
    return {
      ok: false,
      reason: "oversized",
      message: "Image exceeds the inline preview size limit.",
    };
  }

  if (mime === "image/png") {
    return validatePng(buffer);
  }
  return {
    ok: false,
    reason: "unsupported",
    message: "File type is not supported for inline image preview.",
  };
}

function mapCliFailure(err: unknown): InlineImageError {
  if (err instanceof InlineImageError) return err;
  const failure = err as Partial<CLIFailure> | undefined;
  const code = typeof failure?.code === "string" ? failure.code : "internal";
  switch (code) {
    case "permission-denied":
      return new InlineImageError(403, code, "denied", "Access denied or revoked.", false);
    case "not-found":
      return new InlineImageError(404, code, "unavailable", "Shared file not found.", false);
    case "prerequisite":
      return new InlineImageError(
        409,
        code,
        "unavailable",
        "Shared file content is unavailable.",
        false,
      );
    case "invalid":
      return new InlineImageError(400, code, "invalid-reference", "Invalid shared file request.", false);
    default:
      return new InlineImageError(
        502,
        code,
        "error",
        "Could not read shared file from Foundation.",
        failure?.retryable === true,
      );
  }
}

function decodeStrictBase64(raw: string | undefined): Buffer | null {
  if (!raw || raw.length % 4 !== 0 || !STRICT_BASE64_PATTERN.test(raw)) {
    return null;
  }
  const buf = Buffer.from(raw, "base64");
  if (buf.length === 0) return null;
  return buf;
}

export interface AuthorizedInlineImageResult {
  bytes: Buffer;
  mediaType: "image/png";
  sha256: string;
  width: number;
  height: number;
}

/**
 * Reads an authorized shared image strictly through Foundation's read-only
 * `file` + `fileChunk` queries (no local filesystem paths, no external URLs,
 * and no `file downloaded` receipt / export side effects).
 */
export async function readAuthorizedInlineImage(params: {
  cli: AgentCLIAdapter;
  fileId: string;
  isSessionCurrent: () => boolean;
  maxBytes?: number;
}): Promise<AuthorizedInlineImageResult> {
  const { cli, fileId, isSessionCurrent } = params;
  const maxBytes = params.maxBytes ?? MAX_INLINE_IMAGE_BYTES;

  if (!isValidSharedFileId(fileId)) {
    throw new InlineImageError(
      400,
      "invalid",
      "invalid-reference",
      "Invalid shared file identifier.",
    );
  }

  const assertCurrentSession = () => {
    if (!isSessionCurrent()) {
      throw new InlineImageError(
        409,
        "conflict",
        "actor-changed",
        "Connected actor changed; preview read aborted.",
      );
    }
  };

  assertCurrentSession();

  let fileData: unknown;
  try {
    const fileRes = await cli.query({ kind: "file", id: fileId });
    fileData = fileRes.data;
  } catch (err) {
    throw mapCliFailure(err);
  }

  assertCurrentSession();

  const meta = asObject(fileData as never);
  if (!meta || asString(meta.id) !== fileId) {
    throw new InlineImageError(
      422,
      "incompatible",
      "corrupt",
      "Shared file metadata did not match the requested file ID.",
    );
  }

  const deleted = asBool(meta.deleted) === true;
  const state = asString(meta.state);
  if (deleted || state === "deleted") {
    throw new InlineImageError(404, "not-found", "unavailable", "Shared file content was deleted.");
  }
  if (state !== undefined && state !== "ready") {
    throw new InlineImageError(
      409,
      "prerequisite",
      "unavailable",
      "Shared file is not ready for preview.",
    );
  }

  // Enforce content-type and pre-decode byte bounds BEFORE reading any chunks
  const rawMediaType = asString(meta.media_type) ?? asString(meta.mime_type);
  const mediaType = normalizeMediaType(rawMediaType);
  if (!isSupportedInlineImageMediaType(mediaType)) {
    throw new InlineImageError(
      415,
      "invalid",
      "unsupported",
      "File type is not supported for inline image preview.",
    );
  }

  const size = asNumber(meta.size);
  if (size === undefined || !Number.isInteger(size) || size <= 0) {
    throw new InlineImageError(422, "invalid", "corrupt", "Shared image size is invalid.");
  }
  if (size > maxBytes) {
    throw new InlineImageError(
      413,
      "invalid",
      "oversized",
      `Image exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB inline preview limit.`,
    );
  }

  const expectedSha256 = (asString(meta.sha256) ?? "").toLowerCase();
  if (!SHA256_HEX_PATTERN.test(expectedSha256)) {
    throw new InlineImageError(422, "incompatible", "corrupt", "Shared file checksum is invalid.");
  }

  const chunks: Buffer[] = [];
  const fullHash = crypto.createHash("sha256");
  let offset = 0;

  while (offset < size) {
    assertCurrentSession();

    let chunkData: unknown;
    try {
      const chunkRes = await cli.query({ kind: "fileChunk", id: fileId, offset });
      chunkData = chunkRes.data;
    } catch (err) {
      throw mapCliFailure(err);
    }

    assertCurrentSession();

    const chunkObj = asObject(chunkData as never);
    if (
      !chunkObj ||
      asString(chunkObj.file_id) !== fileId ||
      asNumber(chunkObj.offset) !== offset
    ) {
      throw new InlineImageError(
        422,
        "incompatible",
        "corrupt",
        "Shared file chunk identity or offset verification failed.",
      );
    }

    const decoded = decodeStrictBase64(asString(chunkObj.data));
    const expectedLen = Math.min(SHARED_FILE_CHUNK_SIZE, size - offset);
    if (!decoded || decoded.length !== expectedLen || offset + decoded.length > maxBytes) {
      throw new InlineImageError(
        422,
        "incompatible",
        "corrupt",
        "Shared file chunk payload length verification failed.",
      );
    }

    const chunkSha = (asString(chunkObj.sha256) ?? "").toLowerCase();
    const actualChunkSha = crypto.createHash("sha256").update(decoded).digest("hex");
    if (!SHA256_HEX_PATTERN.test(chunkSha) || actualChunkSha !== chunkSha) {
      throw new InlineImageError(
        422,
        "incompatible",
        "corrupt",
        "Shared file chunk SHA-256 verification failed.",
      );
    }

    chunks.push(decoded);
    fullHash.update(decoded);
    offset += decoded.length;
  }

  assertCurrentSession();

  const fullBuffer = Buffer.concat(chunks, size);
  if (fullBuffer.length !== size || fullHash.digest("hex") !== expectedSha256) {
    throw new InlineImageError(
      422,
      "incompatible",
      "corrupt",
      "Shared file SHA-256 verification failed.",
    );
  }

  const validation = validateRasterImageBytes(fullBuffer, mediaType, maxBytes);
  if (!validation.ok) {
    const status =
      validation.reason === "oversized" ? 413 : validation.reason === "unsupported" ? 415 : 422;
    throw new InlineImageError(status, "invalid", validation.reason, validation.message);
  }

  assertCurrentSession();

  return {
    bytes: fullBuffer,
    mediaType: validation.mediaType,
    sha256: expectedSha256,
    width: validation.width,
    height: validation.height,
  };
}
