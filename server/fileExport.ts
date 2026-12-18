import crypto from "node:crypto";
import fs from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import type {
  AgentSnapshot,
  CLIFailure,
  ConnectionSettings,
  IdentityBinding,
  JSONValue,
  Mutation,
  ProposalRecord,
} from "../shared/types.js";
import { isOutcomeUnknown } from "../shared/types.js";
import {
  FILE_CHUNK_SIZE,
  parseVerifiedFileMeta,
  sanitizeExportFilename,
  validateDecodedChunk,
  type VerifiedFileMeta,
} from "../shared/fileIntegrity.js";
import type { AgentCLIAdapter } from "./cliClient.js";
import type { PrivateStore } from "./privateStore.js";

const STAGED_EXPORT_TTL_MS = 10 * 60 * 1000;
const NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;

export interface PreparedExportSummary {
  export_id: string;
  file_id: string;
  name: string;
  media_type: string;
  size: number;
  sha256: string;
  chunks: number;
}

export interface CommittedExportResult {
  file_id: string;
  name: string;
  media_type: string;
  size: number;
  sha256: string;
  chunks: number;
  verified: true;
  saved_path?: string;
  receipt: JSONValue;
  proposal: ProposalRecord;
}

interface StagedExportRecord {
  exportId: string;
  fileId: string;
  meta: VerifiedFileMeta;
  chunks: number;
  stagingPath: string;
  bindingKey: string;
  actorId: string;
  createdAt: number;
}

function sha256Node(bytes: Uint8Array): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function makeBindingKey(binding: IdentityBinding): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        instance_id: binding.instance_id,
        agent_id: binding.agent_id,
        device_id: binding.device_id,
        generation: binding.generation,
      }),
    )
    .digest("hex")
    .slice(0, 32);
}

function makeCancelledError(): CLIFailure {
  return {
    code: "cancelled",
    message: "File export was cancelled before completion. No file was saved.",
    retryable: false,
  };
}

function ensureOwnerDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort on filesystems without POSIX permissions
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw {
      code: "permission-denied",
      message: "Local download storage directory is not a real directory.",
      retryable: false,
    } satisfies CLIFailure;
  }
  return fs.realpathSync(dir);
}

function fsyncDirBestEffort(dir: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems do not support fsync on directories
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

function writeAll(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = fs.writeSync(fd, data, offset, data.byteLength - offset);
    if (written <= 0) {
      throw {
        code: "internal",
        message: "Short write while saving verified file bytes.",
        retryable: false,
      } satisfies CLIFailure;
    }
    offset += written;
  }
}

export function verifyFileOnDisk(
  filePath: string,
  expectedSize: number,
  expectedSha256: string,
): { size: number; sha256: string } {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw {
        code: "permission-denied",
        message: "Saved export target is not a regular file.",
        retryable: false,
      } satisfies CLIFailure;
    }
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let totalRead = 0;
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      totalRead += read;
      hash.update(buffer.subarray(0, read));
    }
    const actualSha256 = hash.digest("hex");
    if (totalRead !== expectedSize || stat.size !== expectedSize) {
      throw {
        code: "integrity",
        message: `Saved file size verification failed: expected ${expectedSize} bytes, found ${totalRead} bytes.`,
        retryable: false,
      } satisfies CLIFailure;
    }
    if (actualSha256 !== expectedSha256) {
      throw {
        code: "integrity",
        message: "Saved file SHA-256 verification failed.",
        retryable: false,
      } satisfies CLIFailure;
    }
    return { size: totalRead, sha256: actualSha256 };
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && "message" in err && "retryable" in err) {
      throw err;
    }
    const code = (err as NodeJS.ErrnoException)?.code;
    throw {
      code: code === "EACCES" || code === "EPERM" || code === "ELOOP" ? "permission-denied" : "internal",
      message: err instanceof Error ? err.message : String(err),
      retryable: false,
    } satisfies CLIFailure;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors
      }
    }
  }
}

export function validateDestinationPath(destinationPath: string): {
  resolvedPath: string;
  parentDir: string;
  existedBefore: boolean;
} {
  if (
    !destinationPath ||
    !path.isAbsolute(destinationPath) ||
    destinationPath.includes("\0")
  ) {
    throw {
      code: "invalid",
      message: "Choose an absolute local file path for the exported copy.",
      retryable: false,
    } satisfies CLIFailure;
  }
  const resolvedPath = path.resolve(destinationPath);
  const baseName = path.basename(resolvedPath);
  if (!baseName || baseName === "." || baseName === "..") {
    throw {
      code: "invalid",
      message: "Choose a regular file name, not a directory.",
      retryable: false,
    } satisfies CLIFailure;
  }
  const parentDir = path.dirname(resolvedPath);
  let parentStat: fs.Stats;
  try {
    parentStat = fs.lstatSync(parentDir);
  } catch {
    throw {
      code: "invalid",
      message: "The destination folder does not exist.",
      retryable: false,
    } satisfies CLIFailure;
  }
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    throw {
      code: "permission-denied",
      message: "Destination parent must be a real directory, not a symlink.",
      retryable: false,
    } satisfies CLIFailure;
  }

  let existedBefore = false;
  try {
    const destStat = fs.lstatSync(resolvedPath);
    if (destStat.isSymbolicLink() || destStat.isDirectory()) {
      throw {
        code: "permission-denied",
        message: "Destination path cannot be a directory or symbolic link.",
        retryable: false,
      } satisfies CLIFailure;
    }
    existedBefore = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  return { resolvedPath, parentDir, existedBefore };
}

export function writeAtomicVerifiedCopy(
  sourcePath: string,
  destinationPath: string,
  expectedSize: number,
  expectedSha256: string,
  signal?: AbortSignal,
): string {
  const { resolvedPath, parentDir, existedBefore } = validateDestinationPath(destinationPath);
  if (signal?.aborted) throw makeCancelledError();

  const tempPath = path.join(parentDir, `.fdn-export-${crypto.randomBytes(8).toString("hex")}.tmp`);
  let srcFd: number | null = null;
  let dstFd: number | null = null;
  let renamed = false;

  try {
    srcFd = fs.openSync(sourcePath, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
    dstFd = fs.openSync(
      tempPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW_FLAG,
      0o600,
    );
    const hash = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let copied = 0;

    while (true) {
      if (signal?.aborted) throw makeCancelledError();
      const read = fs.readSync(srcFd, buf, 0, buf.length, null);
      if (read === 0) break;
      const slice = buf.subarray(0, read);
      writeAll(dstFd, slice);
      hash.update(slice);
      copied += read;
    }

    if (copied !== expectedSize) {
      throw {
        code: "integrity",
        message: `Export save truncated: expected ${expectedSize} bytes, wrote ${copied} bytes.`,
        retryable: false,
      } satisfies CLIFailure;
    }
    const actualSha256 = hash.digest("hex");
    if (actualSha256 !== expectedSha256) {
      throw {
        code: "integrity",
        message: "Export copy SHA-256 verification failed before commit.",
        retryable: false,
      } satisfies CLIFailure;
    }

    fs.fsyncSync(dstFd);
    fs.closeSync(dstFd);
    dstFd = null;
    fs.closeSync(srcFd);
    srcFd = null;

    if (signal?.aborted) throw makeCancelledError();

    fs.renameSync(tempPath, resolvedPath);
    renamed = true;
    fsyncDirBestEffort(parentDir);

    // Post-save readback verification against actual persisted bytes on disk
    verifyFileOnDisk(resolvedPath, expectedSize, expectedSha256);
    return resolvedPath;
  } catch (err) {
    if (dstFd !== null) {
      try {
        fs.closeSync(dstFd);
      } catch {
        // Ignore close errors
      }
    }
    if (srcFd !== null) {
      try {
        fs.closeSync(srcFd);
      } catch {
        // Ignore close errors
      }
    }
    if (!renamed) {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    } else if (!existedBefore) {
      try {
        fs.rmSync(resolvedPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
    if (err && typeof err === "object" && "code" in err && "message" in err && "retryable" in err) {
      throw err;
    }
    const errno = (err as NodeJS.ErrnoException)?.code;
    throw {
      code: errno === "EACCES" || errno === "EPERM" ? "permission-denied" : "internal",
      message: err instanceof Error ? err.message : String(err),
      retryable: false,
    } satisfies CLIFailure;
  }
}

export class FileExportManager {
  private readonly staged = new Map<string, StagedExportRecord>();

  private sweepExpired(): void {
    const cutoff = Date.now() - STAGED_EXPORT_TTL_MS;
    for (const [id, rec] of this.staged.entries()) {
      if (rec.createdAt < cutoff) {
        this.staged.delete(id);
        try {
          fs.rmSync(rec.stagingPath, { force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  public cleanupAll(): void {
    for (const rec of this.staged.values()) {
      try {
        fs.rmSync(rec.stagingPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
    this.staged.clear();
  }

  private stagingDirFor(store: PrivateStore): string {
    const root = ensureOwnerDir(store.root);
    ensureOwnerDir(path.join(root, "downloads"));
    return ensureOwnerDir(path.join(root, "downloads", "staging"));
  }

  private verifiedCachePathFor(
    store: PrivateStore,
    binding: IdentityBinding,
    fileId: string,
    fileName: string,
  ): string {
    const root = ensureOwnerDir(store.root);
    ensureOwnerDir(path.join(root, "downloads"));
    ensureOwnerDir(path.join(root, "downloads", "verified"));
    const scopeDir = ensureOwnerDir(path.join(root, "downloads", "verified", makeBindingKey(binding)));
    const safeFileId = fileId.replace(/[^A-Za-z0-9._-]/g, "_") || "file";
    const fileDir = ensureOwnerDir(path.join(scopeDir, safeFileId));
    return path.join(fileDir, sanitizeExportFilename(fileName, fileId));
  }

  private async downloadVerifiedToStage(params: {
    cli: AgentCLIAdapter;
    store: PrivateStore;
    fileId: string;
    signal?: AbortSignal;
  }): Promise<{ meta: VerifiedFileMeta; chunks: number; stagingPath: string }> {
    const { cli, store, fileId, signal } = params;
    if (signal?.aborted) throw makeCancelledError();

    const metaRes = await cli.query({ kind: "file", id: fileId });
    if (signal?.aborted) throw makeCancelledError();
    const meta = parseVerifiedFileMeta(metaRes.data, fileId);

    const stagingDir = this.stagingDirFor(store);
    const stagingPath = path.join(stagingDir, `exp_${crypto.randomBytes(12).toString("hex")}.part`);

    let fd: number | null = null;
    try {
      fd = fs.openSync(
        stagingPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW_FLAG,
        0o600,
      );

      const fullHash = crypto.createHash("sha256");
      let bytesWritten = 0;
      let chunks = 0;

      for (let offset = 0; offset < meta.size; ) {
        if (signal?.aborted) throw makeCancelledError();
        const chunkRes = await cli.query({ kind: "fileChunk", id: fileId, offset });
        if (signal?.aborted) throw makeCancelledError();

        const expectedLen = Math.min(FILE_CHUNK_SIZE, meta.size - offset);
        const { bytes } = validateDecodedChunk(
          chunkRes.data,
          fileId,
          offset,
          expectedLen,
          sha256Node,
        );

        writeAll(fd, bytes);
        fullHash.update(bytes);
        bytesWritten += bytes.byteLength;
        offset += bytes.byteLength;
        chunks += 1;
      }

      if (signal?.aborted) throw makeCancelledError();

      if (bytesWritten !== meta.size) {
        throw {
          code: "integrity",
          message: `Truncated file content: expected ${meta.size} bytes, received ${bytesWritten} bytes.`,
          retryable: false,
        } satisfies CLIFailure;
      }

      const computedSha256 = fullHash.digest("hex");
      if (computedSha256 !== meta.sha256) {
        throw {
          code: "integrity",
          message: `File SHA-256 hash mismatch: expected ${meta.sha256.slice(0, 12)}…, computed ${computedSha256.slice(0, 12)}….`,
          retryable: false,
        } satisfies CLIFailure;
      }

      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;

      // Independent disk readback verification before exposing staged bytes
      verifyFileOnDisk(stagingPath, meta.size, meta.sha256);

      return { meta, chunks, stagingPath };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors
        }
      }
      try {
        fs.rmSync(stagingPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
      throw err;
    }
  }

  private async finalizePrivateCacheAndReceipt(params: {
    cli: AgentCLIAdapter;
    store: PrivateStore;
    binding: IdentityBinding;
    settings: ConnectionSettings;
    meta: VerifiedFileMeta;
    chunks: number;
    stagingPath: string;
    savedPath?: string;
    operationId?: string;
  }): Promise<CommittedExportResult> {
    const { cli, store, binding, settings, meta, chunks, stagingPath, savedPath } = params;

    // Verify staged copy before moving into verified private cache
    verifyFileOnDisk(stagingPath, meta.size, meta.sha256);
    const verifiedPrivatePath = this.verifiedCachePathFor(store, binding, meta.id, meta.name);
    fs.renameSync(stagingPath, verifiedPrivatePath);
    try {
      fs.chmodSync(verifiedPrivatePath, 0o600);
    } catch {
      // Best-effort POSIX permission
    }
    fsyncDirBestEffort(path.dirname(verifiedPrivatePath));

    // Re-verify persisted private copy before invoking fileDownloaded receipt
    verifyFileOnDisk(verifiedPrivatePath, meta.size, meta.sha256);

    const opId = params.operationId || `ui_${crypto.randomUUID()}`;
    const mutation: Mutation = {
      kind: "fileDownloaded",
      target: meta.id,
      localFilePath: verifiedPrivatePath,
      body: {
        size: meta.size,
        sha256: meta.sha256,
      },
    };
    const now = Math.floor(Date.now() / 1000);
    const proposal: ProposalRecord = {
      id: opId,
      binding,
      settings,
      mutation,
      createdAt: now,
      updatedAt: now,
      state: "sending",
      warnings: [],
    };
    store.saveProposal(proposal);

    try {
      const receiptRes = await cli.mutate(mutation, opId);
      proposal.state = "accepted";
      proposal.result = receiptRes.data;
      proposal.warnings = receiptRes.warnings;
      proposal.updatedAt = Math.floor(Date.now() / 1000);
      store.saveProposal(proposal);
      return {
        file_id: meta.id,
        name: meta.name,
        media_type: meta.mediaType,
        size: meta.size,
        sha256: meta.sha256,
        chunks,
        verified: true,
        saved_path: savedPath,
        receipt: receiptRes.data,
        proposal,
      };
    } catch (err) {
      const failure: CLIFailure = {
        code: (err as CLIFailure)?.code ?? "internal",
        message: (err as CLIFailure)?.message ?? (err instanceof Error ? err.message : String(err)),
        retryable: (err as CLIFailure)?.retryable ?? false,
      };
      proposal.state = isOutcomeUnknown(failure) ? "uncertain" : "rejected";
      proposal.failure = failure;
      proposal.updatedAt = Math.floor(Date.now() / 1000);
      store.saveProposal(proposal);
      throw failure;
    }
  }

  public async prepareExport(params: {
    cli: AgentCLIAdapter;
    store: PrivateStore;
    binding: IdentityBinding;
    actor: AgentSnapshot;
    fileId: string;
    signal?: AbortSignal;
  }): Promise<PreparedExportSummary> {
    this.sweepExpired();
    const { cli, store, binding, actor, fileId, signal } = params;
    const { meta, chunks, stagingPath } = await this.downloadVerifiedToStage({
      cli,
      store,
      fileId,
      signal,
    });
    const exportId = `exp_${crypto.randomBytes(16).toString("hex")}`;
    this.staged.set(exportId, {
      exportId,
      fileId: meta.id,
      meta,
      chunks,
      stagingPath,
      bindingKey: makeBindingKey(binding),
      actorId: actor.id,
      createdAt: Date.now(),
    });
    return {
      export_id: exportId,
      file_id: meta.id,
      name: meta.name,
      media_type: meta.mediaType,
      size: meta.size,
      sha256: meta.sha256,
      chunks,
    };
  }

  public streamStagedBytes(params: {
    exportId: string;
    binding: IdentityBinding;
    actor: AgentSnapshot;
    res: ServerResponse;
  }): void {
    this.sweepExpired();
    const { exportId, binding, actor, res } = params;
    const rec = this.staged.get(exportId);
    if (!rec || rec.bindingKey !== makeBindingKey(binding) || rec.actorId !== actor.id) {
      throw {
        code: "not-found",
        message: "Staged file export was not found or has expired.",
        retryable: false,
      } satisfies CLIFailure;
    }

    // Verify staged file on disk before streaming bytes to browser
    verifyFileOnDisk(rec.stagingPath, rec.meta.size, rec.meta.sha256);

    const safeName = sanitizeExportFilename(rec.meta.name, rec.fileId);
    const asciiName = safeName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(safeName);
    res.statusCode = 200;
    res.setHeader("Content-Type", rec.meta.mediaType || "application/octet-stream");
    res.setHeader("Content-Length", String(rec.meta.size));
    res.setHeader("X-Foundation-File-Id", rec.fileId);
    res.setHeader("X-Foundation-File-Size", String(rec.meta.size));
    res.setHeader("X-Foundation-File-SHA256", rec.meta.sha256);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
    );
    res.setHeader("Cache-Control", "no-store");

    if (rec.meta.size === 0) {
      res.end();
      return;
    }

    const stream = fs.createReadStream(rec.stagingPath);
    stream.on("error", () => {
      if (!res.writableEnded) {
        res.destroy();
      }
    });
    res.on("close", () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });
    stream.pipe(res);
  }

  public cancelExport(exportId: string): boolean {
    const rec = this.staged.get(exportId);
    if (!rec) return false;
    this.staged.delete(exportId);
    try {
      fs.rmSync(rec.stagingPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    return true;
  }

  public async commitExport(params: {
    exportId: string;
    cli: AgentCLIAdapter;
    store: PrivateStore;
    binding: IdentityBinding;
    actor: AgentSnapshot;
    settings: ConnectionSettings;
    operationId?: string;
  }): Promise<CommittedExportResult> {
    this.sweepExpired();
    const { exportId, cli, store, binding, actor, settings, operationId } = params;
    const rec = this.staged.get(exportId);
    if (!rec || rec.bindingKey !== makeBindingKey(binding) || rec.actorId !== actor.id) {
      throw {
        code: "not-found",
        message: "Staged file export was not found or has expired.",
        retryable: false,
      } satisfies CLIFailure;
    }
    this.staged.delete(exportId);
    try {
      return await this.finalizePrivateCacheAndReceipt({
        cli,
        store,
        binding,
        settings,
        meta: rec.meta,
        chunks: rec.chunks,
        stagingPath: rec.stagingPath,
        operationId,
      });
    } catch (err) {
      try {
        fs.rmSync(rec.stagingPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
      throw err;
    }
  }

  public async exportToPath(params: {
    cli: AgentCLIAdapter;
    store: PrivateStore;
    binding: IdentityBinding;
    settings: ConnectionSettings;
    fileId: string;
    destinationPath: string;
    operationId?: string;
    signal?: AbortSignal;
  }): Promise<CommittedExportResult> {
    const { cli, store, binding, settings, fileId, destinationPath, operationId, signal } = params;
    // Validate destination path before downloading chunks
    validateDestinationPath(destinationPath);

    const { meta, chunks, stagingPath } = await this.downloadVerifiedToStage({
      cli,
      store,
      fileId,
      signal,
    });

    try {
      const savedPath = writeAtomicVerifiedCopy(
        stagingPath,
        destinationPath,
        meta.size,
        meta.sha256,
        signal,
      );
      return await this.finalizePrivateCacheAndReceipt({
        cli,
        store,
        binding,
        settings,
        meta,
        chunks,
        stagingPath,
        savedPath,
        operationId,
      });
    } catch (err) {
      try {
        fs.rmSync(stagingPath, { force: true });
      } catch {
        // Ignore cleanup errors
      }
      throw err;
    }
  }
}
