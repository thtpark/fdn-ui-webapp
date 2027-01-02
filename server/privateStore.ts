import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ChatConversation,
  CLIResponse,
  ReadQuery,
  ConnectionSettings,
  DiagnosticsSnapshotRecord,
  IdentityBinding,
  JSONValue,
  ProposalRecord,
} from "../shared/types.js";
import { identityBindingsEqual, isValidIdentityBinding } from "../shared/types.js";
import { publicDiagnostics } from "../shared/diagnostics.js";
import { historyArguments, historyPage } from "../shared/versionHistory.js";
import type { SavedTaskFilter } from "../shared/navigation.js";
import { isValidExecutablePath, pickBestInstalledCLI } from "./cliDiscovery.js";

function defaultDataRoot(preview: boolean): string {
  if (preview) {
    return fs.mkdtempSync(path.join(os.tmpdir(), "foundation-ui-preview-"));
  }
  if (process.platform === "linux") {
    const xdg = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
    return path.join(xdg, "foundation-ui");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "FoundationUI");
  }
  return path.join(os.homedir(), ".foundation-ui");
}

export function defaultConnectionSettings(): ConnectionSettings {
  const discovered = pickBestInstalledCLI();
  if (discovered) {
    return {
      executable: discovered.executable,
      configuration: discovered.configuration,
    };
  }
  return {
    executable: path.join(os.homedir(), ".foundation", "bin", "agent-cli"),
    configuration: "",
  };
}

function stableHash(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

export class PrivateStore {
  public readonly root: string;
  public readonly preview: boolean;

  constructor(options?: { root?: string; preview?: boolean }) {
    this.preview = options?.preview ?? false;
    this.root = options?.root ?? defaultDataRoot(this.preview);
    this.ensureDir(this.root);
    this.ensureDir(path.join(this.root, "proposals"));
    this.ensureDir(path.join(this.root, "drafts"));
    this.ensureDir(path.join(this.root, "chats"));
    this.ensureDir(path.join(this.root, "diagnostics"));
    this.ensureDir(path.join(this.root, "filters"));
  }

  private ensureDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Best-effort on filesystems without POSIX permissions
    }
  }

  private writeAtomicJson(filePath: string, data: unknown): void {
    const dir = path.dirname(filePath);
    this.ensureDir(dir);
    const tmp = `${filePath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const serialized = JSON.stringify(data, null, 2);
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeFileSync(fd, serialized, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  }

  private readJson<T>(filePath: string): T | null {
    try {
      const stat = fs.lstatSync(filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024) {
        return null;
      }
      return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
    } catch {
      return null;
    }
  }

  public getSettings(): ConnectionSettings {
    const saved = this.readJson<ConnectionSettings>(path.join(this.root, "settings.json"));
    if (saved && isValidExecutablePath(saved.executable)) {
      return saved;
    }
    const discovered = pickBestInstalledCLI();
    if (discovered) {
      return {
        executable: discovered.executable,
        configuration: discovered.configuration,
      };
    }
    if (saved && saved.executable) {
      return saved;
    }
    return {
      executable: path.join(os.homedir(), ".foundation", "bin", "agent-cli"),
      configuration: "",
    };
  }

  public saveSettings(settings: ConnectionSettings): void {
    if (this.preview) return;
    this.writeAtomicJson(path.join(this.root, "settings.json"), settings);
  }

  private bindingScope(binding: IdentityBinding): string {
    return stableHash({
      instance_id: binding.instance_id,
      agent_id: binding.agent_id,
      device_id: binding.device_id,
      generation: binding.generation,
    });
  }

  public saveProposal(proposal: ProposalRecord): void {
    const safeId = proposal.id.replace(/[^A-Za-z0-9._-]/g, "_");
    this.writeAtomicJson(path.join(this.root, "proposals", `proposal_${safeId}.json`), proposal);
  }

  public listProposals(binding?: IdentityBinding): ProposalRecord[] {
    const dir = path.join(this.root, "proposals");
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir).filter((f) => f.startsWith("proposal_") && f.endsWith(".json"));
    } catch {
      return [];
    }
    const items: ProposalRecord[] = [];
    for (const file of entries) {
      const rec = this.readJson<ProposalRecord>(path.join(dir, file));
      if (!rec) continue;
      if (
        binding &&
        (rec.binding.instance_id !== binding.instance_id ||
          rec.binding.agent_id !== binding.agent_id ||
          rec.binding.device_id !== binding.device_id ||
          rec.binding.generation !== binding.generation)
      ) {
        continue;
      }
      items.push(rec);
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public getDraft(binding: IdentityBinding, draftKey: string): JSONValue | null {
    const hash = stableHash({ scope: this.bindingScope(binding), draftKey });
    return this.readJson<JSONValue>(path.join(this.root, "drafts", `draft_${hash}.json`));
  }

  public saveDraft(binding: IdentityBinding, draftKey: string, value: JSONValue): void {
    const hash = stableHash({ scope: this.bindingScope(binding), draftKey });
    this.writeAtomicJson(path.join(this.root, "drafts", `draft_${hash}.json`), value);
  }

  public deleteDraft(binding: IdentityBinding, draftKey: string): void {
    const hash = stableHash({ scope: this.bindingScope(binding), draftKey });
    const filePath = path.join(this.root, "drafts", `draft_${hash}.json`);
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Ignore missing draft
    }
  }

  private chatScope(binding: IdentityBinding, settings: ConnectionSettings): string {
    return stableHash({
      scope: this.bindingScope(binding),
      executable: settings.executable,
      configuration: settings.configuration,
    });
  }

  public listChats(binding: IdentityBinding, settings: ConnectionSettings): ChatConversation[] {
    const scope = this.chatScope(binding, settings);
    const dir = path.join(this.root, "chats", scope);
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const result: ChatConversation[] = [];
    for (const f of files) {
      const c = this.readJson<ChatConversation>(path.join(dir, f));
      if (c) result.push(c);
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public saveChat(
    binding: IdentityBinding,
    settings: ConnectionSettings,
    chat: ChatConversation,
  ): void {
    const scope = this.chatScope(binding, settings);
    const safeId = chat.id.replace(/[^A-Za-z0-9._-]/g, "_");
    this.writeAtomicJson(path.join(this.root, "chats", scope, `${safeId}.json`), chat);
  }

  public deleteChat(
    binding: IdentityBinding,
    settings: ConnectionSettings,
    chatId: string,
  ): void {
    const scope = this.chatScope(binding, settings);
    const safeId = chatId.replace(/[^A-Za-z0-9._-]/g, "_");
    try {
      fs.unlinkSync(path.join(this.root, "chats", scope, `${safeId}.json`));
    } catch {
      // Ignore missing chat
    }
  }

  // Electron binds an ephemeral origin on each launch. Keep server pages in
  // the private bridge store so offline browsing does not depend on the port.
  private historyKey(binding: IdentityBinding, q: ReadQuery): string | undefined {
    if (this.preview || !isValidIdentityBinding(binding) || q.kind !== "serverHistory" || q.search) return;
    return stableHash({ scope: this.bindingScope(binding), args: historyArguments(q) });
  }

  public cachedHistory(binding: IdentityBinding, q: ReadQuery): CLIResponse | undefined {
    try {
      const key = this.historyKey(binding, q);
      if (!key) return;
      const record = this.readJson<{ key: string; at: number; page: JSONValue }>(
        path.join(this.root, "history", key + ".json"),
      );
      if (record?.key !== key || !Number.isSafeInteger(record.at) || record.at < 1) return;
      const page = historyPage(record.page, q);
      return { data: page, historyCachedAt: record.at, warnings: ["Showing saved Foundation history."] };
    } catch {
      return;
    }
  }

  public saveHistory(binding: IdentityBinding, q: ReadQuery, data: JSONValue, at: number): void {
    try {
      const key = this.historyKey(binding, q);
      if (!key) return;
      const dir = path.join(this.root, "history");
      const file = path.join(dir, key + ".json");
      const record = { key, at, page: historyPage(data, q) };
      if (Buffer.byteLength(JSON.stringify(record, null, 2)) > 512 * 1024) return;
      if ((this.readJson<{ at: number }>(file)?.at ?? 0) > at) return;
      this.writeAtomicJson(file, record);
      const pages = fs.readdirSync(dir)
        .filter((name) => /^[a-f0-9]{32}\.json$/.test(name))
        .map((name) => path.join(dir, name))
        .map((file) => ({ file, time: fs.lstatSync(file).mtimeMs }))
        .sort((a, b) => b.time - a.time);
      for (const { file } of pages.slice(32)) fs.unlinkSync(file);
    } catch {
      // An inaccessible cache must not interfere with a live read.
    }
  }

  public saveDiagnosticsSnapshot(
    binding: IdentityBinding,
    agentId: string,
    snapshot: JSONValue,
  ): void {
    const normalizedAgentId = typeof agentId === "string" ? agentId.trim() : "";
    if (!isValidIdentityBinding(binding) || !normalizedAgentId) {
      return;
    }
    const safeSnapshot = publicDiagnostics(snapshot, normalizedAgentId, "cache");
    if (!safeSnapshot) return;
    const normalizedBinding: IdentityBinding = {
      instance_id: binding.instance_id,
      agent_id: binding.agent_id,
      device_id: binding.device_id,
      generation: binding.generation,
    };
    const key = stableHash({
      scope: this.bindingScope(normalizedBinding),
      agentId: normalizedAgentId,
    });
    this.writeAtomicJson(path.join(this.root, "diagnostics", `diag_${key}.json`), {
      agent_id: normalizedAgentId,
      saved_at: Math.floor(Date.now() / 1000),
      binding: normalizedBinding,
      snapshot: safeSnapshot,
    } satisfies DiagnosticsSnapshotRecord);
  }

  public listDiagnosticsSnapshots(binding?: IdentityBinding): DiagnosticsSnapshotRecord[] {
    if (!isValidIdentityBinding(binding)) {
      return [];
    }
    const dir = path.join(this.root, "diagnostics");
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const items: DiagnosticsSnapshotRecord[] = [];
    for (const f of files) {
      const rec = this.readJson<Partial<DiagnosticsSnapshotRecord>>(path.join(dir, f));
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
      if (
        typeof rec.agent_id !== "string" ||
        !rec.agent_id.trim() ||
        typeof rec.saved_at !== "number" ||
        !Number.isFinite(rec.saved_at) ||
        !isValidIdentityBinding(rec.binding) ||
        rec.snapshot === undefined
      ) {
        continue;
      }
      if (!identityBindingsEqual(rec.binding, binding)) {
        continue;
      }
      // Older cache records can predate the public diagnostics projection.
      const snapshot = publicDiagnostics(rec.snapshot, rec.agent_id, "cache");
      if (!snapshot) continue;
      items.push({
        agent_id: rec.agent_id,
        saved_at: rec.saved_at,
        binding: {
          instance_id: rec.binding.instance_id,
          agent_id: rec.binding.agent_id,
          device_id: rec.binding.device_id,
          generation: rec.binding.generation,
        },
        snapshot,
      });
    }
    return items.sort((a, b) => b.saved_at - a.saved_at || a.agent_id.localeCompare(b.agent_id));
  }

  public listSavedFilters(actorId: string): SavedTaskFilter[] {
    const safe = actorId.replace(/[^A-Za-z0-9._-]/g, "_");
    return this.readJson<SavedTaskFilter[]>(path.join(this.root, "filters", `${safe}.json`)) ?? [];
  }

  public saveFilters(actorId: string, filters: SavedTaskFilter[]): void {
    const safe = actorId.replace(/[^A-Za-z0-9._-]/g, "_");
    this.writeAtomicJson(path.join(this.root, "filters", `${safe}.json`), filters);
  }
}
