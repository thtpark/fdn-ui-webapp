// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import type { AgentCLIAdapter } from "../server/cliClient";
import { validateRasterImageBytes } from "../server/imagePreview";
import {
  buildActorScopeKey,
  extractAttachmentIds,
  isSupportedInlineImageMediaType,
  isValidSharedFileId,
  MAX_INLINE_IMAGE_BYTES,
  normalizeMediaType,
  SHARED_FILE_CHUNK_SIZE,
} from "../shared/imagePreview";
import { PREVIEW_IDS } from "../shared/previewData";
import type {
  CLIFailure,
  CLIResponse,
  ConnectionSnapshot,
  JSONObject,
  JSONValue,
  Mutation,
  ObservationEvent,
  ReadQuery,
} from "../shared/types";

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPng(
  width: number,
  height: number,
  opts?: { colorType?: 0 | 2 | 3 | 4 | 6; interlace?: 0 | 1; filterByte?: number; uncompressed?: boolean },
): Buffer {
  const colorType = opts?.colorType ?? 6;
  const interlace = opts?.interlace ?? 0;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = interlace;

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const filterByte = opts?.filterByte ?? 0;

  let raw: Buffer;
  if (interlace === 0) {
    const stride = 1 + width * bpp;
    raw = Buffer.alloc(height * stride);
    for (let y = 0; y < height; y++) {
      const row = y * stride;
      raw[row] = filterByte;
      for (let x = 0; x < width; x++) {
        const px = row + 1 + x * bpp;
        if (bpp === 4) {
          raw[px] = (x * 17 + y * 31) & 0xff;
          raw[px + 1] = (x * 7 + y * 13) & 0xff;
          raw[px + 2] = (x * 23 + y * 5) & 0xff;
          raw[px + 3] = 255;
        } else if (bpp === 3) {
          raw[px] = 40;
          raw[px + 1] = 120;
          raw[px + 2] = 200;
        } else if (bpp === 2) {
          raw[px] = 180;
          raw[px + 1] = 255;
        } else {
          raw[px] = colorType === 3 ? 0 : 128;
        }
      }
    }
  } else {
    const startX = [0, 4, 0, 2, 0, 1, 0];
    const stepX = [8, 8, 4, 4, 2, 2, 1];
    const startY = [0, 0, 4, 0, 2, 0, 1];
    const stepY = [8, 8, 8, 4, 4, 2, 2];
    const parts: Buffer[] = [];
    for (let p = 0; p < 7; p++) {
      const pw = Math.ceil((width - startX[p]) / stepX[p]);
      const ph = Math.ceil((height - startY[p]) / stepY[p]);
      if (pw > 0 && ph > 0) {
        const stride = 1 + pw * bpp;
        const passBuf = Buffer.alloc(ph * stride);
        for (let y = 0; y < ph; y++) {
          passBuf[y * stride] = filterByte;
        }
        parts.push(passBuf);
      }
    }
    raw = Buffer.concat(parts);
  }

  const compressed = zlib.deflateSync(raw, {
    level: opts?.uncompressed ? 0 : 6,
  });

  const chunks: Buffer[] = [PNG_SIG, makePngChunk("IHDR", ihdr)];
  if (colorType === 3) {
    chunks.push(makePngChunk("PLTE", Buffer.from([0x10, 0x80, 0xf0])));
  }
  chunks.push(makePngChunk("IDAT", compressed));
  chunks.push(makePngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

/**
 * Intentionally undecodable JPEG header/marker stub (no DQT/DHT tables or valid
 * entropy stream). Used strictly as a negative regression fixture.
 */
function makeCorruptMinimalJpeg(width = 10, height = 8): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0; // SOF0
  sof.writeUInt16BE(17, 2);
  sof[4] = 8; // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3; // components
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, sof, sos, eoi]);
}

/**
 * Minimal header-only GIF stub with no image descriptor or LZW frame data.
 * Used strictly as a negative regression fixture.
 */
function makeCorruptMinimalGif(width = 6, height = 5): Buffer {
  const buf = Buffer.alloc(16);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[15] = 0x3b;
  return buf;
}

/**
 * Intentionally undecodable WebP VP8L header stub (no valid VP8L bitstream).
 * Used strictly as a negative regression fixture.
 */
function makeCorruptMinimalWebpLossless(width = 12, height = 10): Buffer {
  const vp8l = Buffer.alloc(9);
  vp8l[0] = 0x2f; // VP8L signature
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  vp8l.writeUInt32LE(bits >>> 0, 1);
  const body = Buffer.concat([
    Buffer.from("WEBP", "ascii"),
    Buffer.from("VP8L", "ascii"),
    Buffer.alloc(4),
    vp8l,
  ]);
  body.writeUInt32LE(vp8l.length, 8);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function cliFailure(code: CLIFailure["code"], message: string): CLIFailure {
  return { code, message, retryable: false };
}

describe("shared/imagePreview helpers", () => {
  it("validates Foundation shared file IDs strictly", () => {
    expect(isValidSharedFileId("file_0123456789abcdef0123456789abcdef")).toBe(true);
    expect(isValidSharedFileId("file_chart_01")).toBe(true);
    expect(isValidSharedFileId("")).toBe(false);
    expect(isValidSharedFileId(undefined)).toBe(false);
    expect(isValidSharedFileId("../etc/passwd")).toBe(false);
    expect(isValidSharedFileId("file_../secret")).toBe(false);
    expect(isValidSharedFileId("--config")).toBe(false);
    expect(isValidSharedFileId("task_1234")).toBe(false);
    expect(isValidSharedFileId("file_" + "a".repeat(200))).toBe(false);
  });

  it("normalizes and allowlists only server-decoded PNG media type", () => {
    expect(normalizeMediaType("Image/PNG; charset=binary")).toBe("image/png");
    expect(isSupportedInlineImageMediaType("image/png")).toBe(true);
    expect(isSupportedInlineImageMediaType("image/jpeg")).toBe(false);
    expect(isSupportedInlineImageMediaType("image/gif")).toBe(false);
    expect(isSupportedInlineImageMediaType("image/webp")).toBe(false);
    expect(isSupportedInlineImageMediaType("image/svg+xml")).toBe(false);
    expect(isSupportedInlineImageMediaType("text/html")).toBe(false);
    expect(isSupportedInlineImageMediaType("application/pdf")).toBe(false);
    expect(isSupportedInlineImageMediaType("")).toBe(false);
  });

  it("extracts attachment IDs from FileReference objects and raw string IDs", () => {
    const raw: JSONValue = [
      { id: "file_aaa", name: "a.png", media_type: "image/png", size: 123, sha256: "00" },
      "file_bbb",
      { id: "" },
      null,
      123,
    ];
    expect(extractAttachmentIds(raw)).toEqual(["file_aaa", "file_bbb"]);
    expect(extractAttachmentIds(undefined)).toEqual([]);
  });

  it("changes actor scope key whenever actor, device, instance, generation, or mode changes", () => {
    const base: ConnectionSnapshot = {
      connected: true,
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "" },
      availableCommands: [],
      unresolvedCount: 0,
      actor: {
        raw: {},
        id: "agent_a",
        name: "ActorA",
        mode: "manual",
        revision: 1,
        founder: true,
        active: true,
      },
      binding: {
        instance_id: "inst_1",
        agent_id: "agent_a",
        device_id: "dev_1",
        generation: 1,
      },
    };
    const keyBase = buildActorScopeKey(base);
    expect(keyBase).not.toBe("disconnected");
    expect(buildActorScopeKey({ ...base, connected: false })).toBe("disconnected");
    expect(buildActorScopeKey({ ...base, preview: true })).not.toBe(keyBase);
    expect(
      buildActorScopeKey({
        ...base,
        actor: { ...base.actor!, id: "agent_b" },
        binding: { ...base.binding!, agent_id: "agent_b" },
      }),
    ).not.toBe(keyBase);
    expect(
      buildActorScopeKey({
        ...base,
        binding: { ...base.binding!, generation: 2 },
      }),
    ).not.toBe(keyBase);
    expect(
      buildActorScopeKey({
        ...base,
        binding: { ...base.binding!, device_id: "dev_2" },
      }),
    ).not.toBe(keyBase);
  });
});

describe("validateRasterImageBytes", () => {
  it("accepts genuinely decodable RGBA, RGB, grayscale, grayscale+alpha, indexed PLTE, and interlaced Adam7 PNGs", () => {
    const rgba = makeSolidPng(16, 12, { colorType: 6, interlace: 0 });
    expect(validateRasterImageBytes(rgba, "image/png")).toEqual({
      ok: true,
      mediaType: "image/png",
      width: 16,
      height: 12,
    });

    const rgb = makeSolidPng(10, 8, { colorType: 2, interlace: 0 });
    expect(validateRasterImageBytes(rgb, "image/png")).toEqual({
      ok: true,
      mediaType: "image/png",
      width: 10,
      height: 8,
    });

    const gray = makeSolidPng(7, 5, { colorType: 0, interlace: 0 });
    expect(validateRasterImageBytes(gray, "image/png")).toEqual({
      ok: true,
      mediaType: "image/png",
      width: 7,
      height: 5,
    });

    const grayAlpha = makeSolidPng(6, 4, { colorType: 4, interlace: 0 });
    expect(validateRasterImageBytes(grayAlpha, "image/png")).toEqual({
      ok: true,
      mediaType: "image/png",
      width: 6,
      height: 4,
    });

    const indexed = makeSolidPng(9, 7, { colorType: 3, interlace: 0 });
    expect(validateRasterImageBytes(indexed, "image/png")).toEqual({
      ok: true,
      mediaType: "image/png",
      width: 9,
      height: 7,
    });

    const adam7 = makeSolidPng(13, 11, { colorType: 6, interlace: 1 });
    expect(validateRasterImageBytes(adam7, "image/png")).toEqual({
      ok: true,
      mediaType: "image/png",
      width: 13,
      height: 11,
    });
  });

  it("treats unvalidated formats (JPEG, WebP, GIF) as unsupported and rejects them as corrupt if disguised as PNG", () => {
    const corruptJpeg = makeCorruptMinimalJpeg(10, 8);
    const corruptWebp = makeCorruptMinimalWebpLossless(12, 10);
    const corruptGif = makeCorruptMinimalGif(6, 5);

    expect(validateRasterImageBytes(corruptJpeg, "image/jpeg")).toMatchObject({
      ok: false,
      reason: "unsupported",
    });
    expect(validateRasterImageBytes(corruptWebp, "image/webp")).toMatchObject({
      ok: false,
      reason: "unsupported",
    });
    expect(validateRasterImageBytes(corruptGif, "image/gif")).toMatchObject({
      ok: false,
      reason: "unsupported",
    });

    expect(validateRasterImageBytes(corruptJpeg, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });
    expect(validateRasterImageBytes(corruptWebp, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });
    expect(validateRasterImageBytes(corruptGif, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });
  });

  it("rejects SVG, disguised active payloads, corrupt PNG structures, critical chunk errors, and dimension bombs", () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(validateRasterImageBytes(svg, "image/svg+xml")).toMatchObject({
      ok: false,
      reason: "unsupported",
    });
    expect(validateRasterImageBytes(svg, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });
    expect(validateRasterImageBytes(Buffer.alloc(0), "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // Bad CRC
    const validPng = makeSolidPng(8, 8);
    const badCrc = Buffer.from(validPng);
    badCrc[badCrc.length - 1] ^= 0xff;
    expect(validateRasterImageBytes(badCrc, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // Trailing garbage after IEND
    const withTrailing = Buffer.concat([validPng, Buffer.from("EXTRA")]);
    expect(validateRasterImageBytes(withTrailing, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // Invalid scanline filter byte (5 is invalid in PNG spec)
    const badFilter = makeSolidPng(4, 4, { filterByte: 5 });
    expect(validateRasterImageBytes(badFilter, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // Corrupt IDAT deflate bytes (with valid CRC!)
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const corruptIdatPng = Buffer.concat([
      PNG_SIG,
      makePngChunk("IHDR", ihdr),
      makePngChunk("IDAT", Buffer.from([0x78, 0x9c, 0xff, 0xff, 0x00, 0x01])),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(validateRasterImageBytes(corruptIdatPng, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // Unknown critical chunk (uppercase first letter, rejected by Chromium)
    const validRaw4x4 = Buffer.alloc(4 * (1 + 4 * 4));
    const validZlib4x4 = zlib.deflateSync(validRaw4x4);
    const unknownCriticalPng = Buffer.concat([
      PNG_SIG,
      makePngChunk("IHDR", ihdr),
      makePngChunk("FAKE", Buffer.from([1, 2, 3])),
      makePngChunk("IDAT", validZlib4x4),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(validateRasterImageBytes(unknownCriticalPng, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // Duplicate PLTE chunk (rejected by Chromium)
    const indexedIhdr = Buffer.alloc(13);
    indexedIhdr.writeUInt32BE(4, 0);
    indexedIhdr.writeUInt32BE(4, 4);
    indexedIhdr[8] = 8;
    indexedIhdr[9] = 3;
    const indexedZlib = zlib.deflateSync(Buffer.alloc(4 * (1 + 4)));
    const dupPltePng = Buffer.concat([
      PNG_SIG,
      makePngChunk("IHDR", indexedIhdr),
      makePngChunk("PLTE", Buffer.from([1, 2, 3])),
      makePngChunk("PLTE", Buffer.from([4, 5, 6])),
      makePngChunk("IDAT", indexedZlib),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(validateRasterImageBytes(dupPltePng, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // PLTE after IDAT
    const plteAfterIdatPng = Buffer.concat([
      PNG_SIG,
      makePngChunk("IHDR", indexedIhdr),
      makePngChunk("IDAT", indexedZlib),
      makePngChunk("PLTE", Buffer.from([1, 2, 3])),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(validateRasterImageBytes(plteAfterIdatPng, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // PLTE forbidden in grayscale PNG
    const grayIhdr = Buffer.alloc(13);
    grayIhdr.writeUInt32BE(4, 0);
    grayIhdr.writeUInt32BE(4, 4);
    grayIhdr[8] = 8;
    grayIhdr[9] = 0;
    const grayPltePng = Buffer.concat([
      PNG_SIG,
      makePngChunk("IHDR", grayIhdr),
      makePngChunk("PLTE", Buffer.from([1, 2, 3])),
      makePngChunk("IDAT", indexedZlib),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(validateRasterImageBytes(grayPltePng, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // Non-contiguous IDAT chunks
    const nonContigIdatPng = Buffer.concat([
      PNG_SIG,
      makePngChunk("IHDR", ihdr),
      makePngChunk("IDAT", validZlib4x4.subarray(0, 5)),
      makePngChunk("tEXt", Buffer.from("k\0v")),
      makePngChunk("IDAT", validZlib4x4.subarray(5)),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(validateRasterImageBytes(nonContigIdatPng, "image/png")).toMatchObject({
      ok: false,
      reason: "corrupt",
    });

    // Dimension bomb (20000x20000 in IHDR)
    const bombIhdr = Buffer.alloc(13);
    bombIhdr.writeUInt32BE(20000, 0);
    bombIhdr.writeUInt32BE(20000, 4);
    bombIhdr[8] = 8;
    bombIhdr[9] = 6;
    const bombPng = Buffer.concat([
      PNG_SIG,
      makePngChunk("IHDR", bombIhdr),
      makePngChunk("IDAT", zlib.deflateSync(Buffer.alloc(10))),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
    expect(validateRasterImageBytes(bombPng, "image/png")).toMatchObject({
      ok: false,
      reason: "oversized",
    });
  });
});

describe("GET /api/files/:id/preview (Preview Mode)", () => {
  let server: FoundationLocalServer;
  let baseUrl = "";

  beforeAll(async () => {
    server = new FoundationLocalServer({ port: 0, initialPreview: true });
    const bound = await server.start();
    baseUrl = bound.url;
  });

  afterAll(async () => {
    await server.stop();
  });

  it("serves verified PNG bytes without relying on any preview_url field", async () => {
    const metaRes = await fetch(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "file", id: PREVIEW_IDS.fileChart }),
    });
    expect(metaRes.status).toBe(200);
    const metaJson = (await metaRes.json()) as { response: { data: Record<string, unknown> } };
    expect(metaJson.response.data.preview_url).toBeUndefined();
    expect(metaJson.response.data.media_type).toBe("image/png");

    const previewRes = await fetch(
      `${baseUrl}/api/files/${encodeURIComponent(PREVIEW_IDS.fileChart)}/preview?actor=${encodeURIComponent(PREVIEW_IDS.mira)}`,
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("content-type")).toBe("image/png");
    expect(previewRes.headers.get("cache-control")).toContain("no-store");
    expect(previewRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(previewRes.headers.get("content-security-policy")).toContain("sandbox");

    const bytes = Buffer.from(await previewRes.arrayBuffer());
    expect(bytes.subarray(0, 8).equals(PNG_SIG)).toBe(true);
    expect(validateRasterImageBytes(bytes, "image/png")).toMatchObject({ ok: true, mediaType: "image/png" });
  });
});

interface MockStoredFile {
  meta: JSONObject;
  bytes: Buffer;
  readers: Set<string>;
  revokeOnChunkOffset?: number;
  badChunkShaAtOffset?: number;
  badBase64AtOffset?: number;
  onChunkRead?: (offset: number) => Promise<void> | void;
}

class MockFoundationAdapter implements AgentCLIAdapter {
  public readonly queries: ReadQuery[] = [];
  public readonly mutations: Array<{ mutation: Mutation; operationId: string }> = [];

  constructor(
    private readonly actorId: string,
    private readonly actorName: string,
    private readonly generation: number,
    private readonly files: Map<string, MockStoredFile>,
  ) {}

  async query(q: ReadQuery): Promise<CLIResponse> {
    this.queries.push(q);
    if (q.kind === "version") {
      return { data: { api_version: 2, schema_version: 2, version: "test" }, warnings: [] };
    }
    if (q.kind === "help") {
      return { data: { commands: ["file", "files", "fileChunk", "status"] }, warnings: [] };
    }
    if (q.kind === "identity") {
      return {
        data: {
          instance_id: "inst_mock",
          agent_id: this.actorId,
          device_id: `dev_${this.actorId}`,
          generation: this.generation,
        },
        warnings: [],
      };
    }
    if (q.kind === "status") {
      return {
        data: {
          id: this.actorId,
          name: this.actorName,
          mode: "manual",
          revision: 1,
          founder: this.actorId === "agent_founder",
          active: true,
        },
        warnings: [],
      };
    }
    if (q.kind === "file") {
      const entry = q.id ? this.files.get(q.id) : undefined;
      if (!entry) throw cliFailure("not-found", "file not found");
      if (!entry.readers.has(this.actorId)) {
        throw cliFailure("permission-denied", "access denied");
      }
      return { data: entry.meta, warnings: [] };
    }
    if (q.kind === "fileChunk") {
      const entry = q.id ? this.files.get(q.id) : undefined;
      if (!entry) throw cliFailure("not-found", "file not found");
      const offset = q.offset ?? 0;
      if (entry.onChunkRead) {
        await entry.onChunkRead(offset);
      }
      if (entry.revokeOnChunkOffset !== undefined && offset >= entry.revokeOnChunkOffset) {
        entry.readers.delete(this.actorId);
      }
      if (!entry.readers.has(this.actorId)) {
        throw cliFailure("permission-denied", "access revoked");
      }
      const slice = entry.bytes.subarray(offset, Math.min(entry.bytes.length, offset + SHARED_FILE_CHUNK_SIZE));
      const data =
        entry.badBase64AtOffset === offset ? "!!!not-valid-base64!!!" : slice.toString("base64");
      const sha =
        entry.badChunkShaAtOffset === offset ? "0".repeat(64) : sha256Hex(slice);
      return {
        data: {
          file_id: q.id!,
          offset,
          data,
          sha256: sha,
        },
        warnings: [],
      };
    }
    return { data: { items: [] }, warnings: [] };
  }

  async mutate(mutation: Mutation, operationId: string): Promise<CLIResponse> {
    this.mutations.push({ mutation, operationId });
    return { data: {}, warnings: [] };
  }

  async setSubscriptions(_queries: ReadQuery[]): Promise<void> {}
  onObservation(_listener: (event: ObservationEvent) => void): () => void {
    return () => {};
  }
  async close(): Promise<void> {}
}

describe("GET /api/files/:id/preview (Authorization, Fallbacks, Integrity & Actor Isolation)", () => {
  const ACTOR_A = "agent_founder";
  const ACTOR_B = "agent_delegate";

  const smallPng = makeSolidPng(24, 16);
  // Multi-chunk PNG (> 256 KiB): 400x260 RGBA uncompressed deflate (~416 KiB)
  const multiChunkPng = makeSolidPng(400, 260, { uncompressed: true });
  expect(multiChunkPng.length).toBeGreaterThan(SHARED_FILE_CHUNK_SIZE);

  const svgSecret = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><text>SECRET_SVG_PAYLOAD_DO_NOT_LEAK</text></svg>',
  );
  const corruptSecret = Buffer.from("NOT_A_PNG_SECRET_CORRUPT_BYTES_998877");
  const corruptJpegFixture = makeCorruptMinimalJpeg(10, 8);
  const corruptWebpFixture = makeCorruptMinimalWebpLossless(12, 10);
  const corruptGifFixture = makeCorruptMinimalGif(6, 5);
  const unknownCriticalPngFixture = (() => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(4, 0);
    ihdr.writeUInt32BE(4, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    return Buffer.concat([
      PNG_SIG,
      makePngChunk("IHDR", ihdr),
      makePngChunk("FAKE", Buffer.from("SECRET_CRITICAL_CHUNK")),
      makePngChunk("IDAT", zlib.deflateSync(Buffer.alloc(4 * (1 + 16)))),
      makePngChunk("IEND", Buffer.alloc(0)),
    ]);
  })();

  let filesStore: Map<string, MockStoredFile>;
  let adapters: Map<string, MockFoundationAdapter>;
  let server: FoundationLocalServer;
  let baseUrl = "";
  let storeRoot = "";

  function putFile(
    id: string,
    opts: {
      bytes: Buffer;
      mediaType: string;
      readers: string[];
      sizeOverride?: number;
      shaOverride?: string;
      state?: string;
      deleted?: boolean;
      revokeOnChunkOffset?: number;
      badChunkShaAtOffset?: number;
      badBase64AtOffset?: number;
      onChunkRead?: (offset: number) => Promise<void> | void;
    },
  ) {
    filesStore.set(id, {
      bytes: opts.bytes,
      readers: new Set(opts.readers),
      revokeOnChunkOffset: opts.revokeOnChunkOffset,
      badChunkShaAtOffset: opts.badChunkShaAtOffset,
      badBase64AtOffset: opts.badBase64AtOffset,
      onChunkRead: opts.onChunkRead,
      meta: {
        id,
        name: `${id}.bin`,
        media_type: opts.mediaType,
        size: opts.sizeOverride ?? opts.bytes.length,
        sha256: opts.shaOverride ?? sha256Hex(opts.bytes),
        state: opts.state ?? "ready",
        deleted: opts.deleted ?? false,
        revision: 1,
        owner_id: ACTOR_A,
      },
    });
  }

  async function connectAs(actorId: string) {
    const res = await fetch(`${baseUrl}/api/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        preview: false,
        settings: { executable: "/mock/agent-cli", configuration: actorId },
      }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { ok: boolean; snapshot: ConnectionSnapshot };
  }

  beforeAll(async () => {
    filesStore = new Map();
    adapters = new Map();

    putFile("file_valid_small", { bytes: smallPng, mediaType: "image/png", readers: [ACTOR_A, ACTOR_B] });
    putFile("file_valid_multi", { bytes: multiChunkPng, mediaType: "image/png", readers: [ACTOR_A] });
    putFile("file_private_a", { bytes: smallPng, mediaType: "image/png", readers: [ACTOR_A] });
    putFile("file_revoked_later", { bytes: smallPng, mediaType: "image/png", readers: [ACTOR_A] });
    putFile("file_revoked_mid", {
      bytes: multiChunkPng,
      mediaType: "image/png",
      readers: [ACTOR_A],
      revokeOnChunkOffset: SHARED_FILE_CHUNK_SIZE,
    });
    putFile("file_deleted", { bytes: smallPng, mediaType: "image/png", readers: [ACTOR_A], state: "deleted", deleted: true });
    putFile("file_uploading", { bytes: smallPng, mediaType: "image/png", readers: [ACTOR_A], state: "uploading" });
    putFile("file_oversized", {
      bytes: smallPng,
      mediaType: "image/png",
      readers: [ACTOR_A],
      sizeOverride: MAX_INLINE_IMAGE_BYTES + 1,
    });
    putFile("file_svg", { bytes: svgSecret, mediaType: "image/svg+xml", readers: [ACTOR_A] });
    putFile("file_html", { bytes: Buffer.from("<html>SECRET_HTML</html>"), mediaType: "text/html", readers: [ACTOR_A] });
    putFile("file_disguised_svg", { bytes: svgSecret, mediaType: "image/png", readers: [ACTOR_A] });
    putFile("file_corrupt_bytes", { bytes: corruptSecret, mediaType: "image/png", readers: [ACTOR_A] });
    putFile("file_bad_chunk_sha", {
      bytes: smallPng,
      mediaType: "image/png",
      readers: [ACTOR_A],
      badChunkShaAtOffset: 0,
    });
    putFile("file_bad_file_sha", {
      bytes: smallPng,
      mediaType: "image/png",
      readers: [ACTOR_A],
      shaOverride: "f".repeat(64),
    });
    putFile("file_bad_base64", {
      bytes: smallPng,
      mediaType: "image/png",
      readers: [ACTOR_A],
      badBase64AtOffset: 0,
    });
    putFile("file_corrupt_jpeg", {
      bytes: corruptJpegFixture,
      mediaType: "image/jpeg",
      readers: [ACTOR_A],
    });
    putFile("file_corrupt_webp", {
      bytes: corruptWebpFixture,
      mediaType: "image/webp",
      readers: [ACTOR_A],
    });
    putFile("file_corrupt_gif", {
      bytes: corruptGifFixture,
      mediaType: "image/gif",
      readers: [ACTOR_A],
    });
    putFile("file_disguised_jpeg_as_png", {
      bytes: corruptJpegFixture,
      mediaType: "image/png",
      readers: [ACTOR_A],
    });
    putFile("file_disguised_webp_as_png", {
      bytes: corruptWebpFixture,
      mediaType: "image/png",
      readers: [ACTOR_A],
    });
    putFile("file_png_unknown_critical", {
      bytes: unknownCriticalPngFixture,
      mediaType: "image/png",
      readers: [ACTOR_A],
    });

    storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-img-preview-store-"));
    server = new FoundationLocalServer({
      port: 0,
      initialPreview: false,
      storeRoot,
      createCliAdapter: (settings) => {
        const actorId = settings.configuration === ACTOR_B ? ACTOR_B : ACTOR_A;
        const gen = actorId === ACTOR_B ? 2 : 1;
        const adapter = new MockFoundationAdapter(
          actorId,
          actorId === ACTOR_B ? "Delegate" : "Founder",
          gen,
          filesStore,
        );
        adapters.set(actorId, adapter);
        return adapter;
      },
    });
    const bound = await server.start();
    baseUrl = bound.url;
  });

  afterAll(async () => {
    await server.stop();
    if (storeRoot) {
      fs.rmSync(storeRoot, { recursive: true, force: true });
    }
  });

  it("returns 401 when disconnected without disclosing any bytes", async () => {
    const res = await fetch(`${baseUrl}/api/files/file_valid_small/preview`);
    expect(res.status).toBe(401);
    const json = (await res.json()) as { ok: boolean; error: { reason: string } };
    expect(json.ok).toBe(false);
    expect(json.error.reason).toBe("disconnected");
  });

  it("reads single-chunk and multi-chunk PNGs read-only with zero mutations", async () => {
    await connectAs(ACTOR_A);
    const adapter = adapters.get(ACTOR_A)!;

    const r1 = await fetch(
      `${baseUrl}/api/files/file_valid_small/preview?actor=${ACTOR_A}&instance=inst_mock&device=dev_${ACTOR_A}&generation=1`,
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await r1.arrayBuffer()).equals(smallPng)).toBe(true);

    const r2 = await fetch(
      `${baseUrl}/api/files/file_valid_multi/preview?actor=${ACTOR_A}&generation=1`,
    );
    expect(r2.status).toBe(200);
    expect(r2.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await r2.arrayBuffer()).equals(multiChunkPng)).toBe(true);

    // Distinct from file export: zero mutations (e.g., fileDownloaded) were issued
    expect(adapter.mutations).toHaveLength(0);
    const multiChunks = adapter.queries.filter(
      (q) => q.kind === "fileChunk" && q.id === "file_valid_multi",
    );
    expect(multiChunks.map((q) => q.offset)).toEqual([0, SHARED_FILE_CHUNK_SIZE]);
  });

  it("blocks denied, revoked, mid-stream revoked, deleted, uploading, oversized, unsupported, corrupt, and invalid IDs without disclosing bytes", async () => {
    await connectAs(ACTOR_A);
    const adapter = adapters.get(ACTOR_A)!;

    // 1. Revoked after prior read
    const beforeRevoke = await fetch(`${baseUrl}/api/files/file_revoked_later/preview?actor=${ACTOR_A}`);
    expect(beforeRevoke.status).toBe(200);
    filesStore.get("file_revoked_later")!.readers.delete(ACTOR_A);
    const afterRevoke = await fetch(`${baseUrl}/api/files/file_revoked_later/preview?actor=${ACTOR_A}`);
    expect(afterRevoke.status).toBe(403);
    const afterRevokeText = await afterRevoke.text();
    expect(JSON.parse(afterRevokeText)).toMatchObject({ ok: false, error: { reason: "denied" } });
    expect(afterRevokeText).not.toContain(smallPng.toString("base64"));

    // 2. Revoked mid-stream between chunk 0 and chunk 1
    const midRevoke = await fetch(`${baseUrl}/api/files/file_revoked_mid/preview?actor=${ACTOR_A}`);
    expect(midRevoke.status).toBe(403);
    const midRevokeBody = await midRevoke.text();
    expect(JSON.parse(midRevokeBody)).toMatchObject({ ok: false, error: { reason: "denied" } });
    expect(midRevokeBody).not.toContain("IHDR");

    // 3. Deleted & uploading (0 chunk queries)
    const beforeMetaChecks = adapter.queries.length;
    const delRes = await fetch(`${baseUrl}/api/files/file_deleted/preview?actor=${ACTOR_A}`);
    expect(delRes.status).toBe(404);
    expect(await delRes.json()).toMatchObject({ ok: false, error: { reason: "unavailable" } });

    const upRes = await fetch(`${baseUrl}/api/files/file_uploading/preview?actor=${ACTOR_A}`);
    expect(upRes.status).toBe(409);
    expect(await upRes.json()).toMatchObject({ ok: false, error: { reason: "unavailable" } });

    // 4. Oversized (rejected before any chunk read)
    const overRes = await fetch(`${baseUrl}/api/files/file_oversized/preview?actor=${ACTOR_A}`);
    expect(overRes.status).toBe(413);
    expect(await overRes.json()).toMatchObject({ ok: false, error: { reason: "oversized" } });

    // 5. Unsupported SVG and HTML (rejected before any chunk read, zero secret bytes disclosed)
    const svgRes = await fetch(`${baseUrl}/api/files/file_svg/preview?actor=${ACTOR_A}`);
    expect(svgRes.status).toBe(415);
    const svgText = await svgRes.text();
    expect(JSON.parse(svgText)).toMatchObject({ ok: false, error: { reason: "unsupported" } });
    expect(svgText).not.toContain("SECRET_SVG_PAYLOAD");

    const htmlRes = await fetch(`${baseUrl}/api/files/file_html/preview?actor=${ACTOR_A}`);
    expect(htmlRes.status).toBe(415);
    const htmlText = await htmlRes.text();
    expect(JSON.parse(htmlText)).toMatchObject({ ok: false, error: { reason: "unsupported" } });
    expect(htmlText).not.toContain("SECRET_HTML");

    // Verify ZERO chunk reads happened for deleted, uploading, oversized, svg, html
    const chunkReadsForBlocked = adapter.queries
      .slice(beforeMetaChecks)
      .filter((q) => q.kind === "fileChunk");
    expect(chunkReadsForBlocked).toHaveLength(0);

    // 6. Corrupt: disguised SVG claiming image/png, raw garbage, bad chunk sha, bad file sha, bad base64
    for (const badId of [
      "file_disguised_svg",
      "file_corrupt_bytes",
      "file_bad_chunk_sha",
      "file_bad_file_sha",
      "file_bad_base64",
    ]) {
      const res = await fetch(`${baseUrl}/api/files/${badId}/preview?actor=${ACTOR_A}`);
      expect(res.status).toBe(422);
      const bodyText = await res.text();
      expect(JSON.parse(bodyText)).toMatchObject({ ok: false, error: { reason: "corrupt" } });
      expect(bodyText).not.toContain("SECRET_SVG_PAYLOAD");
      expect(bodyText).not.toContain("SECRET_CORRUPT_BYTES");
    }

    // 7. Invalid file IDs (path traversal / CLI flag injection) trigger 0 CLI queries
    const beforeInvalid = adapter.queries.length;
    for (const rawId of ["..%2Fetc%2Fpasswd", "--config", "task_123456"]) {
      const res = await fetch(`${baseUrl}/api/files/${rawId}/preview?actor=${ACTOR_A}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: { reason: "invalid-reference" } });
    }
    expect(adapter.queries.length).toBe(beforeInvalid);
  });

  it("rejects undecodable JPEG/WebP/GIF fixtures and PNG critical-chunk corruption with safe errors and zero disclosed bytes", async () => {
    await connectAs(ACTOR_A);
    const adapter = adapters.get(ACTOR_A)!;

    // Declared image/jpeg, image/webp, image/gif are rejected as 415 unsupported before reading any chunks
    const beforeUnsupported = adapter.queries.length;
    const unsupportedCases: Array<{ id: string; raw: Buffer; forbiddenTokens: string[] }> = [
      { id: "file_corrupt_jpeg", raw: corruptJpegFixture, forbiddenTokens: ["\xff\xd8", corruptJpegFixture.toString("base64")] },
      { id: "file_corrupt_webp", raw: corruptWebpFixture, forbiddenTokens: ["RIFF", "WEBP", "VP8L", corruptWebpFixture.toString("base64")] },
      { id: "file_corrupt_gif", raw: corruptGifFixture, forbiddenTokens: ["GIF89a", corruptGifFixture.toString("base64")] },
    ];

    for (const c of unsupportedCases) {
      const res = await fetch(`${baseUrl}/api/files/${c.id}/preview?actor=${ACTOR_A}`);
      expect(res.status).toBe(415);
      expect(res.headers.get("content-type")).toContain("application/json");
      const rawBuf = Buffer.from(await res.arrayBuffer());
      expect(rawBuf.includes(c.raw)).toBe(false);
      const bodyText = rawBuf.toString("utf8");
      expect(JSON.parse(bodyText)).toMatchObject({
        ok: false,
        error: { code: "invalid", reason: "unsupported", retryable: false },
      });
      for (const token of c.forbiddenTokens) {
        expect(bodyText).not.toContain(token);
      }
    }

    const unsupportedChunkReads = adapter.queries
      .slice(beforeUnsupported)
      .filter((q) => q.kind === "fileChunk");
    expect(unsupportedChunkReads).toHaveLength(0);

    // Same undecodable JPEG/WebP stubs disguised as image/png, plus unknown critical PNG chunk -> 422 corrupt, 0 disclosed bytes
    const corruptCases: Array<{ id: string; raw: Buffer; forbiddenTokens: string[] }> = [
      { id: "file_disguised_jpeg_as_png", raw: corruptJpegFixture, forbiddenTokens: [corruptJpegFixture.toString("base64")] },
      { id: "file_disguised_webp_as_png", raw: corruptWebpFixture, forbiddenTokens: ["RIFF", "WEBP", "VP8L", corruptWebpFixture.toString("base64")] },
      { id: "file_png_unknown_critical", raw: unknownCriticalPngFixture, forbiddenTokens: ["SECRET_CRITICAL_CHUNK", "IHDR", unknownCriticalPngFixture.toString("base64")] },
    ];

    for (const c of corruptCases) {
      const res = await fetch(`${baseUrl}/api/files/${c.id}/preview?actor=${ACTOR_A}`);
      expect(res.status).toBe(422);
      expect(res.headers.get("content-type")).toContain("application/json");
      const rawBuf = Buffer.from(await res.arrayBuffer());
      expect(rawBuf.includes(c.raw)).toBe(false);
      const bodyText = rawBuf.toString("utf8");
      expect(JSON.parse(bodyText)).toMatchObject({
        ok: false,
        error: { code: "invalid", reason: "corrupt", retryable: false },
      });
      for (const token of c.forbiddenTokens) {
        expect(bodyText).not.toContain(token);
      }
    }
  });

  it("enforces actor-change isolation including stale query params and mid-stream actor switch", async () => {
    await connectAs(ACTOR_A);

    // Actor A can read private file
    const okA = await fetch(`${baseUrl}/api/files/file_private_a/preview?actor=${ACTOR_A}&generation=1`);
    expect(okA.status).toBe(200);
    expect(Buffer.from(await okA.arrayBuffer()).equals(smallPng)).toBe(true);

    // Prepare a slow chunk read that switches actor mid-flight
    let releaseChunk!: () => void;
    let chunkStarted!: () => void;
    const chunkStartedPromise = new Promise<void>((resolve) => {
      chunkStarted = resolve;
    });
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    putFile("file_slow_switch", {
      bytes: smallPng,
      mediaType: "image/png",
      readers: [ACTOR_A],
      onChunkRead: async () => {
        chunkStarted();
        await chunkGate;
      },
    });

    const inFlightPromise = fetch(
      `${baseUrl}/api/files/file_slow_switch/preview?actor=${ACTOR_A}&generation=1`,
    );
    await chunkStartedPromise;

    // Switch active connection to Actor B while Actor A's chunk read is in flight
    await connectAs(ACTOR_B);
    releaseChunk();

    const abortedRes = await inFlightPromise;
    expect(abortedRes.status).toBe(409);
    const abortedText = await abortedRes.text();
    expect(JSON.parse(abortedText)).toMatchObject({ ok: false, error: { reason: "actor-changed" } });
    expect(abortedText).not.toContain(smallPng.toString("base64"));

    // Actor B sending stale Actor A query binding gets 409 actor-changed
    const staleBindingRes = await fetch(
      `${baseUrl}/api/files/file_valid_small/preview?actor=${ACTOR_A}&generation=1`,
    );
    expect(staleBindingRes.status).toBe(409);
    expect(await staleBindingRes.json()).toMatchObject({ ok: false, error: { reason: "actor-changed" } });

    // Actor B requesting Actor A's private file with Actor B binding gets 403 denied & 0 bytes
    const deniedB = await fetch(
      `${baseUrl}/api/files/file_private_a/preview?actor=${ACTOR_B}&generation=2`,
    );
    expect(deniedB.status).toBe(403);
    const deniedBText = await deniedB.text();
    expect(JSON.parse(deniedBText)).toMatchObject({ ok: false, error: { reason: "denied" } });
    expect(deniedBText).not.toContain(smallPng.toString("base64"));
  });
});
