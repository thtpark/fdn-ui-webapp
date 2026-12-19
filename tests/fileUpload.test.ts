// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import { PREVIEW_IDS } from "../shared/previewData";
import type { JSONObject, JSONValue, Mutation } from "../shared/types";
import { asBool, asNumber, asObject, asString } from "../shared/types";
import {
  base64ToBytes,
  buildFileBeginBody,
  bytesToBase64,
  canonicalizeMediaType,
  deriveFileOperationId,
  FILE_CHUNK_SIZE,
  sha256Hex,
  StreamingSha256,
  uploadFileWithContract,
  type FileSliceSource,
} from "../shared/fileUpload";

function makeDeterministicBinary(size: number, seed = 17): Uint8Array {
  const bytes = new Uint8Array(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i++) {
    // Cover all 256 byte values early, then mix deterministically with LCG
    if (i < 256) {
      bytes[i] = i;
    } else {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      bytes[i] = (x >>> 24) & 0xff;
    }
  }
  return bytes;
}

function makeSliceSource(name: string, bytes: Uint8Array, type = ""): FileSliceSource {
  return {
    name,
    type,
    size: bytes.length,
    sliceBytes: async (start, end) => bytes.subarray(start, end),
  };
}

describe("file upload primitives and fdn contract", () => {
  it("matches Node crypto SHA-256 across padding boundaries and streaming multi-chunk buffers", () => {
    const sizes = [0, 1, 3, 55, 56, 63, 64, 65, 128, 1024, FILE_CHUNK_SIZE + 137];
    for (const size of sizes) {
      const data = makeDeterministicBinary(size, size + 1);
      const expected = crypto.createHash("sha256").update(data).digest("hex");
      expect(sha256Hex(data)).toBe(expected);

      // Verify streaming across irregular chunk sizes
      const streamer = new StreamingSha256();
      for (let off = 0; off < data.length; off += 4099) {
        streamer.update(data.subarray(off, Math.min(off + 4099, data.length)));
      }
      expect(streamer.digestHex()).toBe(expected);
    }
    expect(sha256Hex(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("round-trips base64 identically to Node Buffer for full 256 KiB binary chunks", () => {
    for (const size of [0, 1, 2, 3, 4, 255, 256, 257, FILE_CHUNK_SIZE]) {
      const data = makeDeterministicBinary(size, size + 99);
      const expected = Buffer.from(data).toString("base64");
      const encoded = bytesToBase64(data);
      expect(encoded).toBe(expected);
      const decoded = base64ToBytes(encoded);
      expect(Buffer.compare(Buffer.from(decoded), Buffer.from(data))).toBe(0);
    }
  });

  it("canonicalizes MIME types and derives exact fdn-compatible stage operation IDs", () => {
    expect(canonicalizeMediaType("")).toBe("application/octet-stream");
    expect(canonicalizeMediaType(undefined)).toBe("application/octet-stream");
    expect(canonicalizeMediaType("Text/Plain; charset=utf-8")).toBe("text/plain");
    expect(canonicalizeMediaType("IMAGE/PNG")).toBe("image/png");
    expect(canonicalizeMediaType("not a mime type")).toBe("application/octet-stream");

    const baseOp = "ui_test_op_123";
    const expected = `op_${crypto.createHash("sha256").update(`${baseOp}:chunk:262144`).digest("hex")}`;
    expect(deriveFileOperationId(baseOp, "chunk:262144")).toBe(expected);
  });

  it("emits only supported FileUploadRequest fields in fileBegin", () => {
    const privateBody = buildFileBeginBody({
      name: "fixture.bin",
      media_type: "application/octet-stream",
      size: 600000,
      sha256: "a".repeat(64),
      transfer_to: "",
      delete_after_download: false,
    });
    expect(Object.keys(privateBody).sort()).toEqual([
      "delete_after_download",
      "media_type",
      "name",
      "sha256",
      "size",
    ]);

    const transferBody = buildFileBeginBody({
      name: "fixture.bin",
      media_type: "application/octet-stream",
      size: 600000,
      sha256: "a".repeat(64),
      transfer_to: PREVIEW_IDS.atlas,
      delete_after_download: true,
    });
    expect(Object.keys(transferBody).sort()).toEqual([
      "delete_after_download",
      "media_type",
      "name",
      "sha256",
      "size",
      "transfer_to",
    ]);
  });
});

describe("Shared Files chunked upload through finalization against localhost API", () => {
  let server: FoundationLocalServer;
  let baseUrl = "";
  let storeRoot = "";

  beforeAll(async () => {
    storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-ui-upload-test-"));
    server = new FoundationLocalServer({ port: 0, initialPreview: true, storeRoot });
    const bound = await server.start();
    baseUrl = bound.url;
  });

  afterAll(async () => {
    await server.stop();
    fs.rmSync(storeRoot, { recursive: true, force: true });
  });

  async function apiPost<T>(route: string, body: unknown): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseUrl}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as T };
  }

  async function serverMutate(mutation: Mutation, operationId: string): Promise<{ data: JSONValue }> {
    const res = await apiPost<{
      ok: boolean;
      response?: { data: JSONValue };
      error?: { code: string; message: string; retryable: boolean };
    }>("/api/mutate", { mutation, operationId });
    if (!res.data.ok || !res.data.response) {
      throw res.data.error ?? { code: "internal", message: `HTTP ${res.status}`, retryable: false };
    }
    return { data: res.data.response.data };
  }

  async function listFiles(): Promise<JSONObject[]> {
    const res = await apiPost<{ ok: boolean; response: { data: { items: JSONObject[] } } }>(
      "/api/query",
      { kind: "files", limit: 200 },
    );
    expect(res.status).toBe(200);
    return res.data.response.data.items;
  }

  async function downloadAllChunks(fileId: string, size: number): Promise<Uint8Array> {
    const pieces: Uint8Array[] = [];
    for (let offset = 0; offset < size; offset += FILE_CHUNK_SIZE) {
      const res = await apiPost<{ ok: boolean; response: { data: JSONObject } }>("/api/query", {
        kind: "fileChunk",
        id: fileId,
        offset,
      });
      expect(res.status).toBe(200);
      const chunkObj = res.data.response.data;
      const chunkBytes = base64ToBytes(asString(chunkObj.data) ?? "");
      expect(sha256Hex(chunkBytes)).toBe(asString(chunkObj.sha256));
      pieces.push(chunkBytes);
    }
    const merged = new Uint8Array(size);
    let cursor = 0;
    for (const p of pieces) {
      merged.set(p, cursor);
      cursor += p.length;
    }
    return merged;
  }

  it("rejects legacy unsupported fileBegin fields and creates zero files", async () => {
    const before = await listFiles();
    const res = await apiPost<{ ok: boolean; error?: { code: string; message: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "fileBegin",
          body: {
            name: "legacy.bin",
            size: 16,
            mime_type: "application/octet-stream",
            published: true,
            recipient_id: null,
            shared_with: [],
            auto_delete_after_download: false,
            preview_url: null,
          },
        },
        operationId: "ui_test_reject_legacy_fields",
      },
    );
    expect(res.status).toBe(400);
    expect(res.data.ok).toBe(false);
    expect(res.data.error?.code).toBe("invalid");
    const after = await listFiles();
    expect(after.length).toBe(before.length);
  });

  it("uploads a multi-chunk binary fixture through finalization and team publication with exact bytes", async () => {
    const fixture = makeDeterministicBinary(FILE_CHUNK_SIZE * 2 + 88949, 42);
    const expectedDigest = crypto.createHash("sha256").update(fixture).digest("hex");
    const beforeIds = new Set((await listFiles()).map((f) => asString(f.id)));
    const stages: string[] = [];

    const outcome = await uploadFileWithContract({
      source: makeSliceSource("multi-chunk-team.bin", fixture, ""),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      onProgress: (p) => stages.push(`${p.stage}:${p.uploadedBytes}`),
      mutate: serverMutate,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const fileId = asString(outcome.file.id) ?? "";
    expect(fileId).toMatch(/^file_/);
    expect(asString(outcome.file.state)).toBe("ready");
    expect(asNumber(outcome.file.size)).toBe(fixture.length);
    expect(asNumber(outcome.file.uploaded_bytes)).toBe(fixture.length);
    expect(asString(outcome.file.sha256)).toBe(expectedDigest);
    expect(asString(outcome.file.media_type)).toBe("application/octet-stream");
    expect(asBool(outcome.file.team_readable)).toBe(true);
    expect(stages.some((s) => s.startsWith("uploading:"))).toBe(true);
    expect(stages.some((s) => s.startsWith("finalizing:"))).toBe(true);
    expect(stages.some((s) => s.startsWith("publishing:"))).toBe(true);

    // Exactly one new file exists in the list
    const afterFiles = await listFiles();
    const added = afterFiles.filter((f) => !beforeIds.has(asString(f.id)));
    expect(added.length).toBe(1);
    expect(asString(added[0].id)).toBe(fileId);

    // Verify full round-tripped binary bytes
    const downloaded = await downloadAllChunks(fileId, fixture.length);
    expect(Buffer.compare(Buffer.from(downloaded), Buffer.from(fixture))).toBe(0);

    // Verify proposals do not persist raw filePutChunk bytes
    const proposalsRes = await fetch(`${baseUrl}/api/proposals`);
    const proposalsJson = (await proposalsRes.json()) as { items: Array<{ mutation: Mutation }> };
    expect(proposalsJson.items.some((p) => p.mutation.kind === "filePutChunk")).toBe(false);
    expect(proposalsJson.items.some((p) => p.mutation.kind === "fileBegin")).toBe(true);
    expect(proposalsJson.items.some((p) => p.mutation.kind === "fileFinalize")).toBe(true);
    expect(proposalsJson.items.some((p) => p.mutation.kind === "filePublish")).toBe(true);
  });

  it("uploads private and direct-transfer multi-chunk fixtures with intended visibility", async () => {
    const privBytes = makeDeterministicBinary(FILE_CHUNK_SIZE + 513, 101);
    const privDigest = crypto.createHash("sha256").update(privBytes).digest("hex");
    const privOutcome = await uploadFileWithContract({
      source: makeSliceSource("private-fixture.bin", privBytes),
      visibility: "private",
      actorId: PREVIEW_IDS.mira,
      mutate: serverMutate,
    });
    expect(privOutcome.ok).toBe(true);
    if (privOutcome.ok) {
      expect(asString(privOutcome.file.state)).toBe("ready");
      expect(asBool(privOutcome.file.team_readable)).toBe(false);
      expect(asString(privOutcome.file.transfer_to) ?? "").toBe("");
      expect(asString(privOutcome.file.sha256)).toBe(privDigest);
      const bytes = await downloadAllChunks(asString(privOutcome.file.id) ?? "", privBytes.length);
      expect(Buffer.compare(Buffer.from(bytes), Buffer.from(privBytes))).toBe(0);
    }

    const xferBytes = makeDeterministicBinary(FILE_CHUNK_SIZE * 2, 202);
    const xferDigest = crypto.createHash("sha256").update(xferBytes).digest("hex");
    const xferOutcome = await uploadFileWithContract({
      source: makeSliceSource("transfer-fixture.bin", xferBytes),
      visibility: "transfer",
      recipientId: PREVIEW_IDS.atlas,
      autoDelete: true,
      actorId: PREVIEW_IDS.mira,
      mutate: serverMutate,
    });
    expect(xferOutcome.ok).toBe(true);
    if (xferOutcome.ok) {
      expect(asString(xferOutcome.file.state)).toBe("ready");
      expect(asBool(xferOutcome.file.team_readable)).toBe(false);
      expect(asString(xferOutcome.file.transfer_to)).toBe(PREVIEW_IDS.atlas);
      expect(asBool(xferOutcome.file.delete_after_download)).toBe(true);
      expect(asString(xferOutcome.file.sha256)).toBe(xferDigest);
      const bytes = await downloadAllChunks(asString(xferOutcome.file.id) ?? "", xferBytes.length);
      expect(Buffer.compare(Buffer.from(bytes), Buffer.from(xferBytes))).toBe(0);
    }
  });

  it("handles rejected begin cleanly without chunk transfer, finalization, or new file", async () => {
    const before = await listFiles();
    const calls: string[] = [];
    const fixture = makeDeterministicBinary(1024, 303);

    const outcome = await uploadFileWithContract({
      source: makeSliceSource("rejected-begin.bin", fixture),
      visibility: "transfer",
      recipientId: "agent_99999999999999999999999999999999", // non-existent recipient -> rejected by server
      autoDelete: false,
      actorId: PREVIEW_IDS.mira,
      mutate: async (m, opId) => {
        calls.push(m.kind);
        return serverMutate(m, opId);
      },
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.stage).toBe("begin");
      expect(outcome.error).toMatch(/not an active agent/i);
      expect(outcome.resumeState).toBeNull();
    }
    expect(calls).toEqual(["fileBegin"]);
    const after = await listFiles();
    expect(after.length).toBe(before.length);
  });

  it("handles interrupted transfer without false success and resumes cleanly with zero duplicate files", async () => {
    const fixture = makeDeterministicBinary(FILE_CHUNK_SIZE * 2 + 4096, 404);
    const expectedDigest = crypto.createHash("sha256").update(fixture).digest("hex");
    const beforeIds = new Set((await listFiles()).map((f) => asString(f.id)));
    const firstPassCalls: string[] = [];
    let chunkCalls = 0;

    // Pass 1: fail on the second chunk to simulate an interrupted transfer
    const interrupted = await uploadFileWithContract({
      source: makeSliceSource("interrupted-resume.bin", fixture),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      mutate: async (m, opId) => {
        firstPassCalls.push(m.kind);
        if (m.kind === "filePutChunk") {
          chunkCalls++;
          if (chunkCalls === 2) {
            throw { code: "unavailable", message: "Simulated transport drop on chunk 2", retryable: true };
          }
        }
        return serverMutate(m, opId);
      },
    });

    expect(interrupted.ok).toBe(false);
    if (interrupted.ok) return;
    expect(interrupted.stage).toBe("uploading");
    expect(interrupted.error).toContain("Simulated transport drop on chunk 2");
    expect(interrupted.uploadedBytes).toBe(FILE_CHUNK_SIZE);
    expect(interrupted.fileId).toMatch(/^file_/);
    expect(interrupted.resumeState).not.toBeNull();
    expect(firstPassCalls).toEqual(["fileBegin", "filePutChunk", "filePutChunk"]);

    // Verify staged file is NOT finalized and NOT published, and only 1 staged file exists
    const midFiles = (await listFiles()).filter((f) => !beforeIds.has(asString(f.id)));
    expect(midFiles.length).toBe(1);
    expect(asString(midFiles[0].id)).toBe(interrupted.fileId);
    expect(asString(midFiles[0].state)).toBe("uploading");
    expect(asNumber(midFiles[0].uploaded_bytes)).toBe(FILE_CHUNK_SIZE);
    expect(asBool(midFiles[0].team_readable)).toBe(false);

    // Pass 2: resume using retained resumeState -> replays exact begin, skips chunk 0, finalizes & publishes
    const resumeCalls: Array<{ kind: string; offset?: number }> = [];
    const resumed = await uploadFileWithContract({
      source: makeSliceSource("interrupted-resume.bin", fixture),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      resumeState: interrupted.resumeState,
      mutate: async (m, opId) => {
        resumeCalls.push({ kind: m.kind, offset: asNumber(asObject(m.body)?.offset) });
        return serverMutate(m, opId);
      },
    });

    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(asString(resumed.file.id)).toBe(interrupted.fileId);
    expect(asString(resumed.file.state)).toBe("ready");
    expect(asBool(resumed.file.team_readable)).toBe(true);
    expect(asString(resumed.file.sha256)).toBe(expectedDigest);
    expect(asNumber(resumed.file.size)).toBe(fixture.length);

    // Chunk 0 was skipped; only offsets 262144 and 524288 were uploaded
    expect(resumeCalls).toEqual([
      { kind: "fileBegin", offset: undefined },
      { kind: "filePutChunk", offset: FILE_CHUNK_SIZE },
      { kind: "filePutChunk", offset: FILE_CHUNK_SIZE * 2 },
      { kind: "fileFinalize", offset: undefined },
      { kind: "filePublish", offset: undefined },
    ]);

    // Still exactly 1 file (zero duplicates!) and exact bytes match
    const finalAdded = (await listFiles()).filter((f) => !beforeIds.has(asString(f.id)));
    expect(finalAdded.length).toBe(1);
    expect(asString(finalAdded[0].id)).toBe(interrupted.fileId);
    const bytes = await downloadAllChunks(interrupted.fileId!, fixture.length);
    expect(Buffer.compare(Buffer.from(bytes), Buffer.from(fixture))).toBe(0);
  });

  it("handles aborted transfer mid-upload and interrupted team publication without duplicates", async () => {
    const fixture = makeDeterministicBinary(FILE_CHUNK_SIZE + 2048, 505);
    const beforeIds = new Set((await listFiles()).map((f) => asString(f.id)));
    const abortController = new AbortController();
    let seenFinalize = false;

    const aborted = await uploadFileWithContract({
      source: makeSliceSource("abort-mid-upload.bin", fixture),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      signal: abortController.signal,
      mutate: async (m, opId) => {
        if (m.kind === "fileFinalize") seenFinalize = true;
        const res = await serverMutate(m, opId);
        if (m.kind === "filePutChunk") {
          abortController.abort();
        }
        return res;
      },
    });

    expect(aborted.ok).toBe(false);
    if (aborted.ok) return;
    expect(aborted.aborted).toBe(true);
    expect(seenFinalize).toBe(false);
    expect(aborted.resumeState).not.toBeNull();

    // Now resume, but fail on filePublish after finalize succeeds
    const publishFail = await uploadFileWithContract({
      source: makeSliceSource("abort-mid-upload.bin", fixture),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      resumeState: aborted.resumeState,
      mutate: async (m, opId) => {
        if (m.kind === "filePublish") {
          throw { code: "unavailable", message: "Simulated publish drop", retryable: true };
        }
        return serverMutate(m, opId);
      },
    });

    expect(publishFail.ok).toBe(false);
    if (publishFail.ok) return;
    expect(publishFail.stage).toBe("publishing");
    expect(publishFail.error).toContain("Simulated publish drop");
    expect(publishFail.resumeState?.stage).toBe("publishing");

    // Final resume skips chunks & finalize and only calls begin (replay) + publish
    const finalPassKinds: string[] = [];
    const done = await uploadFileWithContract({
      source: makeSliceSource("abort-mid-upload.bin", fixture),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      resumeState: publishFail.resumeState,
      mutate: async (m, opId) => {
        finalPassKinds.push(m.kind);
        return serverMutate(m, opId);
      },
    });

    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(finalPassKinds).toEqual(["fileBegin", "filePublish"]);
    expect(asString(done.file.id)).toBe(aborted.fileId);
    expect(asBool(done.file.team_readable)).toBe(true);

    const added = (await listFiles()).filter((f) => !beforeIds.has(asString(f.id)));
    expect(added.length).toBe(1);
  });

  it("reconciles actual team visibility after a lost publish reply and rejects false private success", async () => {
    const fixture = makeDeterministicBinary(FILE_CHUNK_SIZE + 6144, 606);
    const expectedDigest = crypto.createHash("sha256").update(fixture).digest("hex");
    const beforeIds = new Set((await listFiles()).map((f) => asString(f.id)));

    // Pass 1: filePublish commits on the server, then its response is lost in transit.
    const lostPublish = await uploadFileWithContract({
      source: makeSliceSource("lost-publish-reply.bin", fixture),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      mutate: async (m, opId) => {
        const res = await serverMutate(m, opId);
        if (m.kind === "filePublish") {
          throw {
            code: "unavailable",
            message: "Simulated lost publish response after server commit",
            retryable: true,
          };
        }
        return res;
      },
    });

    expect(lostPublish.ok).toBe(false);
    if (lostPublish.ok) return;
    expect(lostPublish.stage).toBe("publishing");
    expect(lostPublish.error).toContain("Simulated lost publish response after server commit");
    expect(lostPublish.error).not.toMatch(/finalized privately/i);
    expect(lostPublish.fileId).toMatch(/^file_/);
    expect(lostPublish.resumeState?.stage).toBe("publishing");

    // Server actually committed team publication even though the client lost the reply.
    const afterCommit = (await listFiles()).filter((f) => !beforeIds.has(asString(f.id)));
    expect(afterCommit.length).toBe(1);
    expect(asString(afterCommit[0].state)).toBe("ready");
    expect(asBool(afterCommit[0].team_readable)).toBe(true);

    // Pass 2: retrying with visibility="private" must NOT report private success for a team-readable file.
    const privateRetryCalls: string[] = [];
    const privateRetry = await uploadFileWithContract({
      source: makeSliceSource("lost-publish-reply.bin", fixture),
      visibility: "private",
      actorId: PREVIEW_IDS.mira,
      resumeState: lostPublish.resumeState,
      mutate: async (m, opId) => {
        privateRetryCalls.push(m.kind);
        return serverMutate(m, opId);
      },
    });

    expect(privateRetry.ok).toBe(false);
    if (privateRetry.ok) return;
    expect(privateRetry.code).toBe("conflict");
    expect(privateRetry.stage).toBe("publishing");
    expect(privateRetry.error).toMatch(/already published to the team/i);
    expect(privateRetry.fileId).toBe(lostPublish.fileId);
    expect(privateRetry.resumeState).toEqual(lostPublish.resumeState);
    expect(privateRetryCalls).toEqual(["fileBegin"]);

    // Still exactly 1 file (zero duplicates).
    const midFiles = (await listFiles()).filter((f) => !beforeIds.has(asString(f.id)));
    expect(midFiles.length).toBe(1);

    // Pass 3: retrying with visibility="team" reconciles actual team visibility via fileBegin replay.
    const teamRetryCalls: string[] = [];
    const teamRetry = await uploadFileWithContract({
      source: makeSliceSource("lost-publish-reply.bin", fixture),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      resumeState: privateRetry.resumeState,
      mutate: async (m, opId) => {
        teamRetryCalls.push(m.kind);
        return serverMutate(m, opId);
      },
    });

    expect(teamRetry.ok).toBe(true);
    if (!teamRetry.ok) return;
    expect(teamRetryCalls).toEqual(["fileBegin"]);
    expect(asString(teamRetry.file.id)).toBe(lostPublish.fileId);
    expect(asString(teamRetry.file.state)).toBe("ready");
    expect(asBool(teamRetry.file.team_readable)).toBe(true);
    expect(asString(teamRetry.file.sha256)).toBe(expectedDigest);
    expect(asNumber(teamRetry.file.size)).toBe(fixture.length);

    const finalFiles = (await listFiles()).filter((f) => !beforeIds.has(asString(f.id)));
    expect(finalFiles.length).toBe(1);
    const bytes = await downloadAllChunks(lostPublish.fileId!, fixture.length);
    expect(Buffer.compare(Buffer.from(bytes), Buffer.from(fixture))).toBe(0);
  });

  it("preserves upload checkpoint when a resumed upload is cancelled during hashing and avoids duplicates", async () => {
    const fixture = makeDeterministicBinary(FILE_CHUNK_SIZE * 2 + 3072, 707);
    const expectedDigest = crypto.createHash("sha256").update(fixture).digest("hex");
    const beforeIds = new Set((await listFiles()).map((f) => asString(f.id)));
    let chunkCalls = 0;

    // Pass 1: fail on chunk 2 to leave a staged partial upload checkpoint.
    const interrupted = await uploadFileWithContract({
      source: makeSliceSource("cancel-resume-hash.bin", fixture),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      mutate: async (m, opId) => {
        if (m.kind === "filePutChunk") {
          chunkCalls++;
          if (chunkCalls === 2) {
            throw { code: "unavailable", message: "Interrupted on chunk 2", retryable: true };
          }
        }
        return serverMutate(m, opId);
      },
    });

    expect(interrupted.ok).toBe(false);
    if (interrupted.ok) return;
    expect(interrupted.stage).toBe("uploading");
    expect(interrupted.fileId).toMatch(/^file_/);
    expect(interrupted.resumeState).not.toBeNull();

    // Pass 2: resume, then cancel mid-hashing. Checkpoint must be preserved and zero mutations sent.
    const abortController = new AbortController();
    const cancelledPassCalls: string[] = [];
    let hashSlices = 0;
    const cancellingSource: FileSliceSource = {
      name: "cancel-resume-hash.bin",
      type: "",
      size: fixture.length,
      sliceBytes: async (start, end) => {
        hashSlices++;
        if (hashSlices === 2) {
          abortController.abort();
        }
        return fixture.subarray(start, end);
      },
    };

    const cancelled = await uploadFileWithContract({
      source: cancellingSource,
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      resumeState: interrupted.resumeState,
      signal: abortController.signal,
      mutate: async (m, opId) => {
        cancelledPassCalls.push(m.kind);
        return serverMutate(m, opId);
      },
    });

    expect(cancelled.ok).toBe(false);
    if (cancelled.ok) return;
    expect(cancelled.stage).toBe("hashing");
    expect(cancelled.aborted).toBe(true);
    expect(cancelled.fileId).toBe(interrupted.fileId);
    expect(cancelled.resumeState).toEqual(interrupted.resumeState);
    expect(cancelledPassCalls).toEqual([]);

    // Pass 3: retry with the preserved checkpoint -> replays begin, skips chunk 0, zero duplicates.
    const resumeCalls: Array<{ kind: string; offset?: number }> = [];
    const resumed = await uploadFileWithContract({
      source: makeSliceSource("cancel-resume-hash.bin", fixture),
      visibility: "team",
      actorId: PREVIEW_IDS.mira,
      resumeState: cancelled.resumeState,
      mutate: async (m, opId) => {
        resumeCalls.push({ kind: m.kind, offset: asNumber(asObject(m.body)?.offset) });
        return serverMutate(m, opId);
      },
    });

    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(asString(resumed.file.id)).toBe(interrupted.fileId);
    expect(asString(resumed.file.state)).toBe("ready");
    expect(asBool(resumed.file.team_readable)).toBe(true);
    expect(asString(resumed.file.sha256)).toBe(expectedDigest);
    expect(resumeCalls).toEqual([
      { kind: "fileBegin", offset: undefined },
      { kind: "filePutChunk", offset: FILE_CHUNK_SIZE },
      { kind: "filePutChunk", offset: FILE_CHUNK_SIZE * 2 },
      { kind: "fileFinalize", offset: undefined },
      { kind: "filePublish", offset: undefined },
    ]);

    const finalFiles = (await listFiles()).filter((f) => !beforeIds.has(asString(f.id)));
    expect(finalFiles.length).toBe(1);
    expect(asString(finalFiles[0].id)).toBe(interrupted.fileId);
    const bytes = await downloadAllChunks(interrupted.fileId!, fixture.length);
    expect(Buffer.compare(Buffer.from(bytes), Buffer.from(fixture))).toBe(0);
  });
});
