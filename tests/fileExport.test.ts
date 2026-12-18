// @vitest-environment node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import type { AgentCLIAdapter } from "../server/cliClient";
import { PREVIEW_IDS } from "../shared/previewData";
import {
  decodeStrictBase64,
  encodeBase64,
  FILE_CHUNK_SIZE,
  sanitizeExportFilename,
  sha256HexSync,
} from "../shared/fileIntegrity";
import type { CLIResponse, JSONObject, Mutation, ReadQuery } from "../shared/types";

function nodeSha256(buf: Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeBinaryFixture(size: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) {
    buf[i] = (i * 131 + (i >> 8) * 17 + 41) & 0xff;
  }
  return buf;
}

interface MockFileScenario {
  actorMode?: "ai" | "manual";
  actorActive?: boolean;
  fileMeta: JSONObject;
  content: Buffer;
  onFileQuery?: () => Promise<CLIResponse> | CLIResponse;
  onChunkQuery?: (offset: number) => Promise<CLIResponse> | CLIResponse;
  onDownloaded?: (mutation: Mutation, opId: string) => Promise<CLIResponse> | CLIResponse;
}

function createMockCliAdapter(scenario: MockFileScenario) {
  const actorId = "agent_11111111111111111111111111111111";
  const chunkOffsetsRequested: number[] = [];
  const downloadedMutations: Array<{ mutation: Mutation; operationId: string }> = [];

  const adapter: AgentCLIAdapter = {
    async query(q: ReadQuery): Promise<CLIResponse> {
      switch (q.kind) {
        case "version":
          return { data: { api_version: 2, schema_version: 2, version: "0.3.85" }, warnings: [] };
        case "help":
          return { data: { commands: ["file show", "file chunk", "file downloaded"] }, warnings: [] };
        case "identity":
          return {
            data: {
              instance_id: "inst_test",
              agent_id: actorId,
              device_id: "dev_test",
              generation: 1,
            },
            warnings: [],
          };
        case "status":
          return {
            data: {
              agent: {
                id: actorId,
                name: "TestActor",
                mode: scenario.actorMode ?? "manual",
                revision: 2,
                founder: false,
                active: scenario.actorActive ?? true,
              },
            },
            warnings: [],
          };
        case "file":
          if (scenario.onFileQuery) return await scenario.onFileQuery();
          return { data: scenario.fileMeta, warnings: [] };
        case "fileChunk": {
          const offset = q.offset ?? 0;
          chunkOffsetsRequested.push(offset);
          if (scenario.onChunkQuery) return await scenario.onChunkQuery(offset);
          const slice = scenario.content.subarray(
            offset,
            Math.min(offset + FILE_CHUNK_SIZE, scenario.content.byteLength),
          );
          return {
            data: {
              file_id: q.id ?? "",
              offset,
              data: encodeBase64(slice),
              sha256: nodeSha256(slice),
            },
            warnings: [],
          };
        }
        default:
          return { data: { items: [] }, warnings: [] };
      }
    },

    async mutate(m: Mutation, operationId: string): Promise<CLIResponse> {
      if (m.kind === "fileDownloaded") {
        downloadedMutations.push({ mutation: m, operationId });
        if (scenario.onDownloaded) return await scenario.onDownloaded(m, operationId);
        return {
          data: {
            file_id: m.target ?? "",
            reader_id: actorId,
            size: m.body?.size ?? 0,
            sha256: m.body?.sha256 ?? "",
            received_at: Math.floor(Date.now() / 1000),
            notification_id: "message_test_receipt",
            content_deleted: false,
          },
          operation_id: operationId,
          warnings: [],
        };
      }
      return { data: { ok: true }, operation_id: operationId, warnings: [] };
    },

    async setSubscriptions() {},
    onObservation(listener) {
      listener({ type: "connection", live: true });
      return () => {};
    },
    async close() {},
  };

  return { adapter, chunkOffsetsRequested, downloadedMutations };
}

describe("Web file export verification and integrity regressions", () => {
  const cleanupDirs: string[] = [];
  const servers: FoundationLocalServer[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(dir, 0o700);
    cleanupDirs.push(dir);
    return dir;
  }

  async function startServerWithScenario(scenario: MockFileScenario) {
    const storeRoot = makeTempDir("fdn-export-store-");
    const mock = createMockCliAdapter(scenario);
    const server = new FoundationLocalServer({
      port: 0,
      storeRoot,
      createCliAdapter: () => mock.adapter,
    });
    servers.push(server);
    const bound = await server.start();
    await server.connect({
      preview: false,
      settings: { executable: "/usr/bin/true", configuration: "" },
    });
    return { server, baseUrl: bound.url, storeRoot, ...mock };
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.stop();
    }
    while (cleanupDirs.length > 0) {
      const d = cleanupDirs.pop();
      if (d) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it("matches Node SHA-256 across boundary sizes and validates strict base64 & filenames", () => {
    for (const len of [0, 1, 55, 56, 63, 64, 65, 128, FILE_CHUNK_SIZE + 137]) {
      const buf = makeBinaryFixture(len);
      expect(sha256HexSync(buf)).toBe(nodeSha256(buf));
    }
    expect(() => decodeStrictBase64("not!valid@base64")).toThrow();
    expect(() => decodeStrictBase64("abc")).toThrow();
    expect(decodeStrictBase64("").byteLength).toBe(0);

    expect(sanitizeExportFilename("../../etc/passwd", "file_1")).toBe("passwd");
    expect(sanitizeExportFilename("dir/sub/report.pdf", "file_1")).toBe("report.pdf");
    expect(sanitizeExportFilename("..", "file_1")).toBe("file_1.bin");
    expect(sanitizeExportFilename("bad\x00name.txt", "file_1")).toBe("badname.txt");
  });

  it("exports a 3-chunk binary fixture via prepare -> bytes -> commit and verifies exact bytes, size, digest and owner-only receipt witness", async () => {
    const fileId = "file_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const fixture = makeBinaryFixture(FILE_CHUNK_SIZE * 2 + 75_835); // 600,123 bytes (3 chunks)
    const digest = nodeSha256(fixture);

    const { baseUrl, storeRoot, chunkOffsetsRequested, downloadedMutations } =
      await startServerWithScenario({
        fileMeta: {
          id: fileId,
          name: "multi-chunk-fixture.bin",
          media_type: "application/octet-stream",
          size: fixture.byteLength,
          sha256: digest,
          state: "ready",
        },
        content: fixture,
      });

    // Step 1: Prepare downloads and verifies all 3 chunks without sending fileDownloaded yet
    const prepRes = await fetch(`${baseUrl}/api/files/${fileId}/export/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(prepRes.status).toBe(200);
    const prepared = (await prepRes.json()) as {
      ok: boolean;
      export_id: string;
      file_id: string;
      name: string;
      size: number;
      sha256: string;
      chunks: number;
    };
    expect(prepared.ok).toBe(true);
    expect(prepared.file_id).toBe(fileId);
    expect(prepared.size).toBe(fixture.byteLength);
    expect(prepared.sha256).toBe(digest);
    expect(prepared.chunks).toBe(3);
    expect(chunkOffsetsRequested).toEqual([0, FILE_CHUNK_SIZE, FILE_CHUNK_SIZE * 2]);
    expect(downloadedMutations).toHaveLength(0);

    // Step 2: Stream verified bytes
    const bytesRes = await fetch(`${baseUrl}/api/files/export/${prepared.export_id}/bytes`);
    expect(bytesRes.status).toBe(200);
    expect(bytesRes.headers.get("x-foundation-file-sha256")).toBe(digest);
    expect(bytesRes.headers.get("x-foundation-file-size")).toBe(String(fixture.byteLength));
    const received = Buffer.from(await bytesRes.arrayBuffer());
    expect(received.byteLength).toBe(fixture.byteLength);
    expect(nodeSha256(received)).toBe(digest);
    expect(received.equals(fixture)).toBe(true);

    // Still no receipt until commit
    expect(downloadedMutations).toHaveLength(0);

    // Step 3: Commit records verified owner-only private copy and calls fileDownloaded
    const commitRes = await fetch(`${baseUrl}/api/files/export/${prepared.export_id}/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(commitRes.status).toBe(200);
    const committed = (await commitRes.json()) as {
      ok: boolean;
      verified: boolean;
      size: number;
      sha256: string;
      proposal: { id: string; state: string };
    };
    expect(committed.ok).toBe(true);
    expect(committed.verified).toBe(true);
    expect(committed.proposal.state).toBe("accepted");
    expect(downloadedMutations).toHaveLength(1);

    const witnessPath = downloadedMutations[0].mutation.localFilePath!;
    expect(path.isAbsolute(witnessPath)).toBe(true);
    const witnessStat = fs.lstatSync(witnessPath);
    expect(witnessStat.isFile()).toBe(true);
    expect(witnessStat.mode & 0o077).toBe(0); // owner-only 0600
    expect(fs.readFileSync(witnessPath).equals(fixture)).toBe(true);

    // Staging directory has no leftover .part files
    const stagingDir = path.join(storeRoot, "downloads", "staging");
    expect(fs.readdirSync(stagingDir)).toEqual([]);
  });

  it("exports a multi-chunk fixture directly to destinationPath (and supports 0-byte files and AI mode)", async () => {
    const fileId = "file_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const fixture = makeBinaryFixture(FILE_CHUNK_SIZE * 2 + 1234);
    const digest = nodeSha256(fixture);
    const outDir = makeTempDir("fdn-export-dest-");
    const destPath = path.join(outDir, "exported.bin");

    const { baseUrl, downloadedMutations } = await startServerWithScenario({
      actorMode: "ai", // fileDownloaded is allowed in AI mode
      fileMeta: {
        id: fileId,
        name: "exported.bin",
        media_type: "application/octet-stream",
        size: fixture.byteLength,
        sha256: digest,
        state: "ready",
      },
      content: fixture,
    });

    const res = await fetch(`${baseUrl}/api/files/${fileId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationPath: destPath }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; verified: boolean; saved_path: string; chunks: number };
    expect(body.ok).toBe(true);
    expect(body.verified).toBe(true);
    expect(body.chunks).toBe(3);
    expect(body.saved_path).toBe(destPath);

    const saved = fs.readFileSync(destPath);
    expect(saved.byteLength).toBe(fixture.byteLength);
    expect(nodeSha256(saved)).toBe(digest);
    expect(saved.equals(fixture)).toBe(true);
    expect(fs.readdirSync(outDir)).toEqual(["exported.bin"]);
    expect(downloadedMutations).toHaveLength(1);

    // Also verify 0-byte empty file + Unicode filename over browser prepare/bytes/commit
    const emptyId = "file_00000000000000000000000000000000";
    const emptySha = nodeSha256(Buffer.alloc(0));
    const emptySrv = await startServerWithScenario({
      fileMeta: {
        id: emptyId,
        name: "café-보고서.txt",
        media_type: "text/plain",
        size: 0,
        sha256: emptySha,
        state: "ready",
      },
      content: Buffer.alloc(0),
    });
    const prep0 = await fetch(`${emptySrv.baseUrl}/api/files/${emptyId}/export/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(prep0.status).toBe(200);
    const prep0Body = (await prep0.json()) as { export_id: string; chunks: number; size: number };
    expect(prep0Body.chunks).toBe(0);
    expect(prep0Body.size).toBe(0);
    const bytes0 = await fetch(`${emptySrv.baseUrl}/api/files/export/${prep0Body.export_id}/bytes`);
    expect(bytes0.status).toBe(200);
    expect(bytes0.headers.get("content-disposition")).toContain("filename*=UTF-8''");
    expect((await bytes0.arrayBuffer()).byteLength).toBe(0);
    const commit0 = await fetch(`${emptySrv.baseUrl}/api/files/export/${prep0Body.export_id}/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(commit0.status).toBe(200);
    expect(emptySrv.chunkOffsetsRequested).toEqual([]);
    expect(emptySrv.downloadedMutations).toHaveLength(1);
  });

  it("exports the multi-chunk preview transfer fixture and applies delete-after-download cleanup", async () => {
    const storeRoot = makeTempDir("fdn-preview-export-");
    const server = new FoundationLocalServer({ port: 0, initialPreview: true, storeRoot });
    servers.push(server);
    const { url } = await server.start();

    const prepRes = await fetch(`${url}/api/files/${PREVIEW_IDS.fileReport}/export/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(prepRes.status).toBe(200);
    const prep = (await prepRes.json()) as {
      export_id: string;
      size: number;
      sha256: string;
      chunks: number;
    };
    expect(prep.chunks).toBeGreaterThanOrEqual(2);
    expect(prep.size).toBeGreaterThan(FILE_CHUNK_SIZE);

    const bytesRes = await fetch(`${url}/api/files/export/${prep.export_id}/bytes`);
    const bytes = Buffer.from(await bytesRes.arrayBuffer());
    expect(bytes.byteLength).toBe(prep.size);
    expect(nodeSha256(bytes)).toBe(prep.sha256);

    const commitRes = await fetch(`${url}/api/files/export/${prep.export_id}/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(commitRes.status).toBe(200);
    const committed = (await commitRes.json()) as { receipt: { content_deleted: boolean } };
    expect(committed.receipt.content_deleted).toBe(true);

    // Subsequent export fails cleanly because transfer bytes were deleted
    const secondRes = await fetch(`${url}/api/files/${PREVIEW_IDS.fileReport}/export/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(secondRes.status).toBe(400);
    const secondBody = (await secondRes.json()) as { ok: boolean; error: { code: string } };
    expect(secondBody.ok).toBe(false);
    expect(secondBody.error.code).toBe("prerequisite");
  });

  it("fails cleanly on permission denial (initial and mid-download) without leaving staging or final files or sending receipts", async () => {
    const fileId = "file_cccccccccccccccccccccccccccccccc";
    const fixture = makeBinaryFixture(FILE_CHUNK_SIZE + 512);
    const digest = nodeSha256(fixture);
    const outDir = makeTempDir("fdn-export-denied-");
    const destPath = path.join(outDir, "denied.bin");

    // 1. Denied on file show
    const deniedShow = await startServerWithScenario({
      fileMeta: { id: fileId, name: "denied.bin", size: fixture.byteLength, sha256: digest, state: "ready" },
      content: fixture,
      onFileQuery: () => {
        throw { code: "permission-denied", message: "Reader lacks grant for this private file.", retryable: false };
      },
    });
    const res1 = await fetch(`${deniedShow.baseUrl}/api/files/${fileId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationPath: destPath }),
    });
    expect(res1.status).toBe(403);
    const body1 = (await res1.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(body1.ok).toBe(false);
    expect(body1.error.code).toBe("permission-denied");
    expect(fs.existsSync(destPath)).toBe(false);
    expect(deniedShow.chunkOffsetsRequested).toEqual([]);
    expect(deniedShow.downloadedMutations).toHaveLength(0);

    // 2. Grant revoked mid-download on chunk 2
    const deniedMid = await startServerWithScenario({
      fileMeta: { id: fileId, name: "denied.bin", size: fixture.byteLength, sha256: digest, state: "ready" },
      content: fixture,
      onChunkQuery: (offset) => {
        if (offset > 0) {
          throw { code: "permission-denied", message: "Access revoked during download.", retryable: false };
        }
        const slice = fixture.subarray(0, FILE_CHUNK_SIZE);
        return {
          data: { file_id: fileId, offset: 0, data: encodeBase64(slice), sha256: nodeSha256(slice) },
          warnings: [],
        };
      },
    });
    const res2 = await fetch(`${deniedMid.baseUrl}/api/files/${fileId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationPath: destPath }),
    });
    expect(res2.status).toBe(403);
    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.readdirSync(outDir)).toEqual([]);
    expect(fs.readdirSync(path.join(deniedMid.storeRoot, "downloads", "staging"))).toEqual([]);
    expect(deniedMid.downloadedMutations).toHaveLength(0);
  });

  it("cleans up on cancellation (both mid-download abort and post-prepare cancel) with zero corrupt files and zero receipts", async () => {
    const fileId = "file_dddddddddddddddddddddddddddddddd";
    const fixture = makeBinaryFixture(FILE_CHUNK_SIZE * 2 + 100);
    const digest = nodeSha256(fixture);
    const outDir = makeTempDir("fdn-export-cancel-");
    const destPath = path.join(outDir, "cancelled.bin");

    // 1. Mid-download abort while chunk 2 is in-flight
    let chunk2Started!: () => void;
    const chunk2StartedPromise = new Promise<void>((r) => {
      chunk2Started = r;
    });
    let releaseChunk2!: () => void;
    const chunk2ReleasePromise = new Promise<void>((r) => {
      releaseChunk2 = r;
    });

    const srv = await startServerWithScenario({
      fileMeta: { id: fileId, name: "cancelled.bin", size: fixture.byteLength, sha256: digest, state: "ready" },
      content: fixture,
      onChunkQuery: async (offset) => {
        if (offset === FILE_CHUNK_SIZE) {
          chunk2Started();
          await chunk2ReleasePromise;
        }
        const slice = fixture.subarray(offset, Math.min(offset + FILE_CHUNK_SIZE, fixture.byteLength));
        return {
          data: { file_id: fileId, offset, data: encodeBase64(slice), sha256: nodeSha256(slice) },
          warnings: [],
        };
      },
    });

    const abortController = new AbortController();
    const pendingFetch = fetch(`${srv.baseUrl}/api/files/${fileId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationPath: destPath }),
      signal: abortController.signal,
    }).catch((err) => err);

    await chunk2StartedPromise;
    abortController.abort();
    await pendingFetch;
    // Allow loopback TCP close to reach the server socket before releasing chunk 2
    await new Promise((r) => setTimeout(r, 80));
    releaseChunk2();
    // Give server cleanup microtasks a tick
    await new Promise((r) => setTimeout(r, 80));

    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.readdirSync(outDir)).toEqual([]);
    expect(fs.readdirSync(path.join(srv.storeRoot, "downloads", "staging"))).toEqual([]);
    expect(srv.downloadedMutations).toHaveLength(0);

    // 2. Post-prepare cancel (simulates user cancelling Save dialog)
    const srv2 = await startServerWithScenario({
      fileMeta: { id: fileId, name: "cancelled.bin", size: fixture.byteLength, sha256: digest, state: "ready" },
      content: fixture,
    });
    const prepRes = await fetch(`${srv2.baseUrl}/api/files/${fileId}/export/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const prep = (await prepRes.json()) as { export_id: string };
    expect(fs.readdirSync(path.join(srv2.storeRoot, "downloads", "staging")).length).toBe(1);

    const cancelRes = await fetch(`${srv2.baseUrl}/api/files/export/${prep.export_id}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(cancelRes.status).toBe(200);
    expect(fs.readdirSync(path.join(srv2.storeRoot, "downloads", "staging"))).toEqual([]);
    expect(srv2.downloadedMutations).toHaveLength(0);

    // Subsequent bytes/commit after cancel fail with 404
    const afterBytes = await fetch(`${srv2.baseUrl}/api/files/export/${prep.export_id}/bytes`);
    expect(afterBytes.status).toBe(404);
    const afterCommit = await fetch(`${srv2.baseUrl}/api/files/export/${prep.export_id}/commit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(afterCommit.status).toBe(404);
  });

  it("rejects truncated chunk content without reporting success or leaving/corrupting final files", async () => {
    const fileId = "file_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const fixture = makeBinaryFixture(FILE_CHUNK_SIZE + 8192);
    const digest = nodeSha256(fixture);
    const outDir = makeTempDir("fdn-export-trunc-");
    const destPath = path.join(outDir, "existing.bin");
    const originalExisting = Buffer.from("preserve-intact-prior-file");
    fs.writeFileSync(destPath, originalExisting);

    const { baseUrl, storeRoot, downloadedMutations } = await startServerWithScenario({
      fileMeta: { id: fileId, name: "truncated.bin", size: fixture.byteLength, sha256: digest, state: "ready" },
      content: fixture,
      onChunkQuery: (offset) => {
        if (offset === FILE_CHUNK_SIZE) {
          // Truncate the second chunk by 1000 bytes
          const shortSlice = fixture.subarray(offset, offset + 7192);
          return {
            data: {
              file_id: fileId,
              offset,
              data: encodeBase64(shortSlice),
              sha256: nodeSha256(shortSlice),
            },
            warnings: [],
          };
        }
        const slice = fixture.subarray(0, FILE_CHUNK_SIZE);
        return {
          data: { file_id: fileId, offset: 0, data: encodeBase64(slice), sha256: nodeSha256(slice) },
          warnings: [],
        };
      },
    });

    const res = await fetch(`${baseUrl}/api/files/${fileId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationPath: destPath }),
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("integrity");
    expect(body.error.message.toLowerCase()).toContain("truncated");

    // Existing file was not corrupted and no temp/staging files remain
    expect(fs.readFileSync(destPath).equals(originalExisting)).toBe(true);
    expect(fs.readdirSync(outDir)).toEqual(["existing.bin"]);
    expect(fs.readdirSync(path.join(storeRoot, "downloads", "staging"))).toEqual([]);
    expect(downloadedMutations).toHaveLength(0);
  });

  it("rejects both per-chunk and whole-file SHA-256 hash mismatches without saving corrupt bytes or sending receipts", async () => {
    const fileId = "file_ffffffffffffffffffffffffffffffff";
    const fixture = makeBinaryFixture(FILE_CHUNK_SIZE + 4096);
    const digest = nodeSha256(fixture);
    const outDir = makeTempDir("fdn-export-hash-");
    const destPath = path.join(outDir, "mismatch.bin");

    // 1. Per-chunk hash mismatch (corrupted byte in chunk 2)
    const badChunkSrv = await startServerWithScenario({
      fileMeta: { id: fileId, name: "mismatch.bin", size: fixture.byteLength, sha256: digest, state: "ready" },
      content: fixture,
      onChunkQuery: (offset) => {
        const slice = Buffer.from(
          fixture.subarray(offset, Math.min(offset + FILE_CHUNK_SIZE, fixture.byteLength)),
        );
        const expectedChunkHash = nodeSha256(slice);
        if (offset === FILE_CHUNK_SIZE) {
          slice[0] ^= 0xff; // Corrupt payload while keeping declared chunk sha256
        }
        return {
          data: { file_id: fileId, offset, data: encodeBase64(slice), sha256: expectedChunkHash },
          warnings: [],
        };
      },
    });
    const res1 = await fetch(`${badChunkSrv.baseUrl}/api/files/${fileId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationPath: destPath }),
    });
    expect(res1.status).toBe(422);
    const body1 = (await res1.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(body1.ok).toBe(false);
    expect(body1.error.code).toBe("integrity");
    expect(body1.error.message.toLowerCase()).toContain("sha-256");
    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.readdirSync(path.join(badChunkSrv.storeRoot, "downloads", "staging"))).toEqual([]);
    expect(badChunkSrv.downloadedMutations).toHaveLength(0);

    // 2. Whole-file hash mismatch (chunks self-consistent, but assembled bytes disagree with file.sha256)
    const wrongWholeHash = "0".repeat(64);
    const badWholeSrv = await startServerWithScenario({
      fileMeta: {
        id: fileId,
        name: "mismatch.bin",
        size: fixture.byteLength,
        sha256: wrongWholeHash,
        state: "ready",
      },
      content: fixture,
    });
    const res2 = await fetch(`${badWholeSrv.baseUrl}/api/files/${fileId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationPath: destPath }),
    });
    expect(res2.status).toBe(422);
    const body2 = (await res2.json()) as { ok: boolean; error: { code: string; message: string } };
    expect(body2.ok).toBe(false);
    expect(body2.error.code).toBe("integrity");
    expect(body2.error.message.toLowerCase()).toContain("sha-256");
    expect(fs.existsSync(destPath)).toBe(false);
    expect(fs.readdirSync(path.join(badWholeSrv.storeRoot, "downloads", "staging"))).toEqual([]);
    expect(badWholeSrv.downloadedMutations).toHaveLength(0);
  });

  it("refuses symlink destination targets without writing or sending receipts", async () => {
    const fileId = "file_12121212121212121212121212121212";
    const fixture = makeBinaryFixture(1024);
    const digest = nodeSha256(fixture);
    const outDir = makeTempDir("fdn-export-sym-");
    const targetFile = path.join(outDir, "real.bin");
    const linkPath = path.join(outDir, "link.bin");
    fs.writeFileSync(targetFile, "untouched");
    fs.symlinkSync(targetFile, linkPath);

    const { baseUrl, downloadedMutations } = await startServerWithScenario({
      fileMeta: { id: fileId, name: "safe.bin", size: fixture.byteLength, sha256: digest, state: "ready" },
      content: fixture,
    });

    const res = await fetch(`${baseUrl}/api/files/${fileId}/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ destinationPath: linkPath }),
    });
    expect(res.status).toBe(403);
    expect(fs.readFileSync(targetFile, "utf8")).toBe("untouched");
    expect(downloadedMutations).toHaveLength(0);
  });
});
