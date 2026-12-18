import type { ConnectionSettings, JSONObject, Mutation, ReadQuery, ReadQueryKind } from "./types.js";
import { asArray, asBool, asNumber, asString } from "./types.js";

const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GiB
const MAX_PUBLICATION_TITLE_BYTES = 512;
const MAX_PUBLICATION_BODY_BYTES = 65536;
const MAX_PUBLICATION_ATTACHMENTS = 32;
const OP_ID_PATTERN = /^[A-Za-z0-9._-]{3,128}$/;
const TARGET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

export const SUPPORTED_PUBLICATION_KINDS = new Set<string>(["file", "diary", "skill", "idea"]);
export const SUPPORTED_PUBLICATION_SCOPES = new Set<string>(["company", "project", "agent"]);
export const SUPPORTED_PUBLICATION_CREATE_FIELDS = new Set<string>([
  "operation_id",
  "expected_revision",
  "kind",
  "scope",
  "target_id",
  "title",
  "body",
  "attachment_ids",
  "allow_project_edits",
]);

export function isValidScopedTargetId(scope: "project" | "agent", value: string): boolean {
  const prefix = `${scope}_`;
  return value.startsWith(prefix) && value.length > prefix.length && TARGET_ID_PATTERN.test(value);
}

export function isEligiblePublicationProject(project: JSONObject | undefined): boolean {
  if (!project) return false;
  const id = asString(project.id)?.trim() ?? "";
  if (!isValidScopedTargetId("project", id)) return false;
  if (asBool(project.archived) === true) return false;
  return true;
}

export function getEligiblePublicationProjects(projects: JSONObject[]): JSONObject[] {
  const seen = new Set<string>();
  const eligible: JSONObject[] = [];
  for (const project of projects) {
    if (!isEligiblePublicationProject(project)) continue;
    const id = (asString(project.id) ?? "").trim();
    if (seen.has(id)) continue;
    seen.add(id);
    eligible.push(project);
  }
  return eligible;
}

export interface PublicationCreateInput {
  kind: string;
  scope: string;
  targetId?: string;
  title: string;
  body: string;
  attachmentIds?: string[];
  allowProjectEdits?: boolean;
  eligibleProjectIds?: ReadonlySet<string>;
}

export function buildPublicationCreatePayload(
  input: PublicationCreateInput,
): { ok: true; body: JSONObject } | { ok: false; error: string } {
  const kind = input.kind.trim();
  if (!SUPPORTED_PUBLICATION_KINDS.has(kind)) {
    return { ok: false, error: "Choose a supported publication kind (diary, skill, idea, or file)." };
  }
  const scope = input.scope.trim();
  if (scope !== "company" && scope !== "project") {
    return { ok: false, error: "Choose either Company or Project scope." };
  }

  let targetId: string | undefined;
  if (scope === "project") {
    const candidate = (input.targetId ?? "").trim();
    if (!candidate) {
      return {
        ok: false,
        error: "Select an eligible project before creating a project publication.",
      };
    }
    if (!isValidScopedTargetId("project", candidate)) {
      return {
        ok: false,
        error: "Select a valid project before creating a project publication.",
      };
    }
    if (input.eligibleProjectIds && !input.eligibleProjectIds.has(candidate)) {
      return {
        ok: false,
        error: "The selected project is archived or unavailable. Choose an active project.",
      };
    }
    targetId = candidate;
  } else if (input.allowProjectEdits) {
    return {
      ok: false,
      error: "Delegated editing is limited to an explicit project scope.",
    };
  }

  const title = input.title.trim();
  if (!title) {
    return { ok: false, error: "Publication title is required." };
  }
  if (utf8ByteLength(title) > MAX_PUBLICATION_TITLE_BYTES || title.includes("\0")) {
    return {
      ok: false,
      error: "Publication title must be 512 bytes or fewer and contain no NUL bytes.",
    };
  }

  const attachmentIds = (input.attachmentIds ?? []).map((id) => id.trim()).filter(Boolean);
  if (attachmentIds.length > MAX_PUBLICATION_ATTACHMENTS) {
    return { ok: false, error: "A publication may include at most 32 attachments." };
  }
  if (kind === "file" && attachmentIds.length === 0) {
    return { ok: false, error: "A file publication requires an explicitly published attachment." };
  }

  if (
    (attachmentIds.length === 0 && !input.body.trim()) ||
    utf8ByteLength(input.body) > MAX_PUBLICATION_BODY_BYTES ||
    input.body.includes("\0")
  ) {
    return {
      ok: false,
      error:
        "Publication Markdown content is required (unless attaching published files) and must be 65,536 bytes or fewer without NUL bytes.",
    };
  }

  const body: JSONObject = {
    kind,
    scope,
    title,
    body: input.body,
    attachment_ids: attachmentIds,
  };
  if (scope === "project" && targetId) {
    body.target_id = targetId;
  }
  if (typeof input.allowProjectEdits === "boolean") {
    body.allow_project_edits = scope === "project" ? input.allowProjectEdits : false;
  }
  return { ok: true, body };
}

export function validatePublicationCreateBody(body: JSONObject): string | null {
  for (const key of Object.keys(body)) {
    if (!SUPPORTED_PUBLICATION_CREATE_FIELDS.has(key)) {
      return `invalid JSON or unknown fields (unsupported field: ${key})`;
    }
  }

  const kind = asString(body.kind) ?? "";
  if (!SUPPORTED_PUBLICATION_KINDS.has(kind)) {
    return "publication kind must be file, diary, skill or idea";
  }

  const scope = asString(body.scope) ?? "";
  if (!SUPPORTED_PUBLICATION_SCOPES.has(scope)) {
    return "publication scope must be company, project or agent";
  }

  const rawTarget = body.target_id;
  if (rawTarget !== undefined && typeof rawTarget !== "string") {
    return "publication target_id must be a string";
  }
  const targetId = typeof rawTarget === "string" ? rawTarget : "";
  if (scope === "company") {
    if (targetId !== "") {
      return "company publications must not specify target_id";
    }
  } else if (scope === "project") {
    if (!targetId) {
      return "project publications require an eligible project target_id";
    }
    if (!isValidScopedTargetId("project", targetId)) {
      return "publication target_id must be a valid project ID";
    }
  } else if (scope === "agent") {
    if (!isValidScopedTargetId("agent", targetId)) {
      return "publication target_id must be a valid agent ID";
    }
  }

  if (body.allow_project_edits !== undefined && typeof body.allow_project_edits !== "boolean") {
    return "allow_project_edits must be a boolean";
  }
  if (body.allow_project_edits === true && scope !== "project") {
    return "delegated editing is limited to an explicit project scope";
  }

  const title = asString(body.title);
  if (
    title === undefined ||
    !title.trim() ||
    utf8ByteLength(title) > MAX_PUBLICATION_TITLE_BYTES ||
    title.includes("\0")
  ) {
    return "publication title is empty, too long, or contains a NUL byte";
  }

  let attachmentCount = 0;
  if (body.attachment_ids !== undefined) {
    const attachments = asArray(body.attachment_ids);
    if (!attachments || attachments.some((item) => typeof item !== "string")) {
      return "attachment_ids must be an array of file IDs";
    }
    if (attachments.length > MAX_PUBLICATION_ATTACHMENTS) {
      return "a publication may include at most 32 attachments";
    }
    attachmentCount = attachments.length;
  }

  if (kind === "file" && attachmentCount === 0) {
    return "a file publication requires an explicitly published attachment";
  }

  const content = asString(body.body);
  if (
    content === undefined ||
    (attachmentCount === 0 && !content.trim()) ||
    utf8ByteLength(content) > MAX_PUBLICATION_BODY_BYTES ||
    content.includes("\0")
  ) {
    return "publication Markdown is empty, too long, or contains a NUL byte";
  }

  return null;
}

export const PAGED_QUERY_KINDS = new Set<ReadQueryKind>([
  "tasks",
  "taskOccurrences",
  "inbox",
  "messageHistory",
  "threadPage",
  "roomMessages",
  "discussion",
  "mentions",
  "events",
  "files",
  "publications",
  "publicationVersions",
]);

export const NON_SUBSCRIBABLE_QUERY_KINDS = new Set<ReadQueryKind>([
  "provider",
  "inventoryRefresh",
  "doctor",
  "version",
  "help",
  "additionStatus",
  "assistanceStatus",
  "announcementAudience",
  "fileChunk",
  "publicationVersion",
  "sharingStatus",
]);

export function isPagedQuery(kind: ReadQueryKind): boolean {
  return PAGED_QUERY_KINDS.has(kind);
}

export function isSubscribableQuery(kind: ReadQueryKind): boolean {
  return !NON_SUBSCRIBABLE_QUERY_KINDS.has(kind);
}

export function queryKey(query: ReadQuery): string {
  const ordered: Record<string, unknown> = { kind: query.kind };
  const record = query as unknown as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => {
      if (k === "kind") return false;
      const v = record[k];
      return v !== undefined && v !== "" && v !== false && v !== 0;
    })
    .sort();
  for (const k of keys) {
    ordered[k] = record[k];
  }
  return JSON.stringify(ordered);
}

export function validateOperationId(opId: string): void {
  if (!OP_ID_PATTERN.test(opId)) {
    throw new Error(`Invalid operation ID '${opId}'.`);
  }
}

export function validateSettings(settings: ConnectionSettings): void {
  if (!settings.executable.startsWith("/") || settings.executable.includes("\0")) {
    throw new Error("Choose an absolute path to the installed agent-cli executable.");
  }
  if (
    settings.configuration &&
    (!settings.configuration.startsWith("/") || settings.configuration.includes("\0"))
  ) {
    throw new Error("The configuration must be an absolute path, or empty for the CLI default.");
  }
}

function assertEntityId(id: string | undefined, label = "item ID"): string {
  if (!id || id.startsWith("-") || id.includes("\0")) {
    throw new Error(`Choose a valid ${label}.`);
  }
  return id;
}

export function buildReadArguments(query: ReadQuery): string[] {
  const limit = query.limit ?? 50;
  if (limit < 1 || limit > 200) {
    throw new Error("Page size must be 1-200.");
  }

  let args: string[];
  switch (query.kind) {
    case "version":
      return ["--version"];
    case "help":
      return ["help"];
    case "status":
      return ["status"];
    case "identity":
      return ["agent", "identity"];
    case "work":
      return ["work", "status"];
    case "agents":
      return ["agent", "list"];
    case "agent":
      return ["agent", "show", assertEntityId(query.id, "agent ID")];
    case "environment":
      return ["agent", "environment", assertEntityId(query.id, "agent ID")];
    case "modelOptions":
      return ["agent", "model-options", assertEntityId(query.id, "agent ID")];
    case "usage":
      return ["agent", "usage", assertEntityId(query.id, "agent ID")];
    case "usageQuery": {
      const start = assertEntityId(query.start, "start date");
      const end = assertEntityId(query.end, "end date");
      args = ["agent", "usage-query", "--start", start, "--end", end];
      if (query.id) {
        args.push("--agent", assertEntityId(query.id, "agent ID"));
      }
      return args;
    }
    case "announcementAudience":
      args = ["announcement", "audience", "--scope", query.scope || "global"];
      if (query.project) args.push("--project", query.project);
      return args;
    case "additionStatus":
      return ["agent", "add-status", assertEntityId(query.id, "operation ID")];
    case "assistanceStatus":
      return ["assistance", "status", assertEntityId(query.id, "operation ID")];
    case "sharingStatus":
      return ["share", "status", assertEntityId(query.id, "operation ID")];
    case "sharing":
      return ["share", "show", assertEntityId(query.id, "agent ID")];
    case "sharingSessions":
      return ["share", "sessions", assertEntityId(query.id, "agent ID")];
    case "projects":
      return ["project", "list"];
    case "project":
      return ["project", "show", assertEntityId(query.id, "project ID")];
    case "tasks":
      args = ["task", "list"];
      if (query.project) args.push("--project", query.project);
      if (query.assignee) args.push("--assignee", query.assignee);
      if (query.status) args.push("--status", query.status);
      if (query.archived) args.push("--include-archived");
      break;
    case "taskSummary":
      args = ["task", "summary"];
      if (query.project) args.push("--project", query.project);
      if (query.assignee) args.push("--assignee", query.assignee);
      if (query.archived) args.push("--include-archived");
      return args;
    case "task":
      return ["task", "show", assertEntityId(query.id, "task ID")];
    case "taskRecurrence":
      return ["task", "recurrence", assertEntityId(query.id, "task ID")];
    case "taskOccurrences":
      args = ["task", "occurrences", assertEntityId(query.id, "task ID")];
      break;
    case "taskHistory":
      return ["task", "history", assertEntityId(query.id, "task ID")];
    case "runs":
      return ["task", "runs", assertEntityId(query.id, "task ID")];
    case "run":
      return ["task", "run", assertEntityId(query.id, "run ID")];
    case "discussion":
      args = ["discussion", "list", assertEntityId(query.id, "task ID")];
      break;
    case "entry":
      return ["discussion", "show", assertEntityId(query.id, "entry ID")];
    case "inbox":
      args = ["message", "inbox"];
      if (query.urgent) args.push("--urgent");
      break;
    case "message":
      return ["message", "show", assertEntityId(query.id, "message ID")];
    case "messageHistory":
      args = [
        "message",
        "list",
        "--folder",
        query.folder || "received",
        "--state",
        query.state || "all",
      ];
      if (query.peer) args.push("--peer", query.peer);
      break;
    case "threadPage":
      args = ["message", "thread-page", assertEntityId(query.id, "message ID")];
      break;
    case "thread":
      return ["message", "thread", assertEntityId(query.id, "message ID")];
    case "messageDiagnostics":
      return ["message", "diagnose", assertEntityId(query.id, "message ID")];
    case "rooms":
      args = ["room", "list"];
      if (query.scope) args.push("--kind", query.scope);
      if (query.project) args.push("--project", query.project);
      return args;
    case "room":
      return ["room", "show", assertEntityId(query.id, "room ID")];
    case "roomMessages":
      args = ["room", "messages", assertEntityId(query.id, "room ID")];
      break;
    case "roomMessage":
      return ["room", "message", assertEntityId(query.id, "room message ID")];
    case "mentions":
      args = ["mention", "list"];
      break;
    case "note":
    case "noteHistory": {
      const scope = query.scope ?? "";
      if (!["company", "project", "agent"].includes(scope)) {
        throw new Error("Choose a note scope (company, project, or agent).");
      }
      args = ["note", query.kind === "note" ? "show" : "history", scope];
      if (scope !== "company") {
        args.push(assertEntityId(query.id, `${scope} ID`));
      } else if (query.id) {
        throw new Error("Company notes have no target ID.");
      }
      return args;
    }
    case "noteContext":
      args = ["note", "context"];
      if (query.project) args.push("--project", query.project);
      return args;
    case "knowledge":
      return query.archived ? ["knowledge", "list", "--include-archived"] : ["knowledge", "list"];
    case "knowledgeItem":
      return ["knowledge", "show", assertEntityId(query.id, "knowledge ID")];
    case "knowledgeHistory":
      return ["knowledge", "history", assertEntityId(query.id, "knowledge ID")];
    case "workspaces":
      return ["workspace", "list"];
    case "inventory":
      return ["inventory", "show"];
    case "inventoryRefresh":
      return ["inventory", "refresh"];
    case "preferences":
      return ["preferences", "show"];
    case "provider":
      if (!query.id) return ["provider", "status"];
      if (!["codex", "copilot", "antigravity", "local"].includes(query.id)) {
        throw new Error("Choose a supported provider.");
      }
      return ["provider", "status", "--provider", query.id];
    case "sessions":
      return ["session", "list"];
    case "session":
      return ["session", "show", assertEntityId(query.id, "session ID")];
    case "grants":
      return ["assistance", "list"];
    case "grant":
      return ["assistance", "show", assertEntityId(query.id, "grant ID")];
    case "screens":
      return ["screen", "list"];
    case "devices":
      return ["device", "list"];
    case "diagnostics":
      return ["agent", "diagnose", assertEntityId(query.id, "agent ID")];
    case "operation":
      return ["agent", "operation", assertEntityId(query.id, "operation ID")];
    case "retention":
      return ["retention", "status"];
    case "upgrade":
      return ["upgrade", "status"];
    case "configuration":
      return ["config", "show"];
    case "guides":
      return ["guide", "list"];
    case "guide":
      return ["guide", "show", assertEntityId(query.id, "guide ID")];
    case "doctor":
      return ["doctor"];
    case "events":
      args = ["watch", "--once"];
      if (query.project) args.push("--project", query.project);
      break;
    case "files":
      args = query.archived ? ["file", "list", "--include-deleted"] : ["file", "list"];
      break;
    case "file":
      return ["file", "show", assertEntityId(query.id, "file ID")];
    case "fileChunk": {
      const offset = query.offset ?? 0;
      if (offset < 0 || offset > MAX_FILE_SIZE) {
        throw new Error("Invalid file chunk offset.");
      }
      return ["file", "chunk", assertEntityId(query.id, "file ID"), "--offset", String(offset)];
    }
    case "publications":
      args = ["publication", "list"];
      if (query.publication_kind) args.push("--kind", query.publication_kind);
      if (query.scope) args.push("--scope", query.scope);
      if (query.id) args.push("--target", query.id);
      if (query.archived) args.push("--include-archived");
      break;
    case "publication":
      return ["publication", "show", assertEntityId(query.id, "publication ID")];
    case "publicationVersion":
      return ["publication", "version", assertEntityId(query.id, "version ID")];
    case "publicationVersions":
      args = ["publication", "versions", assertEntityId(query.id, "publication ID")];
      break;
  }

  args.push("--limit", String(limit));
  if (query.cursor) {
    args.push(query.kind === "events" ? "--since" : "--cursor", query.cursor);
  }
  return args;
}

export function requiresProtectedTerminal(mutation: Mutation): boolean {
  return (
    mutation.kind === "agentAdd" ||
    mutation.kind === "assistanceOpen" ||
    mutation.kind === "sharingOpen"
  );
}

export function supportsExactReplay(mutation: Mutation): boolean {
  return ![
    "knowledgePut",
    "preferences",
    "workspaceBind",
    "workspaceEnable",
    "workspaceDisable",
    "agentAdd",
    "assistanceOpen",
    "sharingOpen",
  ].includes(mutation.kind);
}

export function buildMutationArguments(mutation: Mutation): { args: string[]; usesStdin: boolean } {
  const body = mutation.body ?? {};
  const target = mutation.target;

  if (mutation.kind === "cliCommand") {
    const rawArgs = asArray(body.arguments)?.map((a) => asString(a) ?? "").filter(Boolean) ?? [];
    if (rawArgs.length === 0) throw new Error("CLI command requires arguments.");
    const hasInput = body.input !== undefined;
    return {
      args: hasInput ? [...rawArgs, "--input", "-"] : rawArgs,
      usesStdin: hasInput,
    };
  }

  if (mutation.kind === "diagnosticRefresh") {
    return {
      args: ["agent", "diagnose", assertEntityId(target, "agent ID"), "--refresh"],
      usesStdin: false,
    };
  }
  if (mutation.kind === "messageRead") {
    return { args: ["message", "read", assertEntityId(target, "message ID")], usesStdin: false };
  }
  if (mutation.kind === "roomMessageRead") {
    return {
      args: ["room", "message-read", assertEntityId(target, "room message ID")],
      usesStdin: false,
    };
  }
  if (mutation.kind === "workspaceBind") {
    const wsPath = asString(body.path) ?? "";
    if (!wsPath.startsWith("/")) {
      throw new Error("Workspace binding requires an absolute folder path.");
    }
    const args = ["workspace", "bind", "--path", wsPath];
    if (asBool(body.allow_tools) !== false) {
      args.push("--allow-tools");
    }
    return { args, usesStdin: false };
  }
  if (mutation.kind === "workspaceEnable") {
    return { args: ["workspace", "enable", assertEntityId(target, "workspace ID")], usesStdin: false };
  }
  if (mutation.kind === "workspaceDisable") {
    return { args: ["workspace", "disable", assertEntityId(target, "workspace ID")], usesStdin: false };
  }
  if (mutation.kind === "agentAdd") {
    const host = asString(body.host) ?? "";
    const user = asString(body.user) ?? "";
    const name = asString(body.name) ?? "";
    const port = asNumber(body.port) ?? 22;
    if (!host || !user || !name || port < 1 || port > 65535) {
      throw new Error("Review the SSH target before adding an agent.");
    }
    const args = [
      "agent",
      "add",
      "--host",
      host,
      "--user",
      user,
      "--name",
      name,
      "--port",
      String(port),
    ];
    const key = asString(body.identity_file);
    if (key) args.push("--identity-file", key);
    if (asBool(body.via_foundation)) args.push("--via-foundation");
    return { args, usesStdin: false };
  }
  if (mutation.kind === "sharingOpen") {
    const mode = asString(body.mode) ?? "";
    if (!["tmux", "vnc"].includes(mode)) throw new Error("Choose tmux or vnc sharing mode.");
    const args = ["share", "open", assertEntityId(target, "agent ID"), "--mode", mode];
    const grant = asString(body.grant_id);
    if (grant) args.push("--grant", grant);
    if (mode === "vnc") {
      const assets = asString(body.assets_dir) ?? "";
      if (!assets.startsWith("/")) {
        throw new Error("Bundled trusted VNC viewer assets are required.");
      }
      args.push("--viewer", "browser", "--listen", "127.0.0.1:0", "--assets-dir", assets);
    }
    return { args, usesStdin: false };
  }
  if (mutation.kind === "assistanceOpen") {
    const mode = asString(body.mode) ?? "";
    const provider = asString(body.provider) ?? "";
    const args = ["assistance", "open", assertEntityId(target, "grant ID"), "--ttl", "300"];
    if (provider) args.push("--provider", provider);
    const help = asString(body.help_message_id);
    if (help) args.push("--help-message", help);
    if (mode === "vnc") {
      const assets = asString(body.assets_dir) ?? "";
      if (!assets.startsWith("/")) {
        throw new Error("Bundled trusted VNC viewer assets are required.");
      }
      args.push("--viewer", "browser", "--listen", "127.0.0.1:0", "--assets-dir", assets);
    }
    return { args, usesStdin: false };
  }

  const table: Partial<Record<Mutation["kind"], { prefix: string[]; needsTarget?: boolean }>> = {
    taskCreate: { prefix: ["task", "create"] },
    taskChange: { prefix: ["task", "change"], needsTarget: true },
    commentAdd: { prefix: ["comment", "add"], needsTarget: true },
    commentEdit: { prefix: ["comment", "edit"], needsTarget: true },
    worklog: { prefix: ["worklog", "add"], needsTarget: true },
    messageSend: { prefix: ["message", "send"] },
    messageReceipt: { prefix: ["message", "receipt"], needsTarget: true },
    roomCreate: { prefix: ["room", "create"] },
    roomChange: { prefix: ["room", "change"], needsTarget: true },
    roomSend: { prefix: ["room", "send"], needsTarget: true },
    roomRead: { prefix: ["room", "read"], needsTarget: true },
    projectCreate: { prefix: ["project", "create"] },
    projectChange: { prefix: ["project", "change"], needsTarget: true },
    noteSet: { prefix: ["note", "set"] },
    knowledgePut: { prefix: ["knowledge", "put"] },
    status: { prefix: ["agent", "status"] },
    mode: { prefix: ["agent", "mode"], needsTarget: true },
    preferences: { prefix: ["preferences", "set"] },
    agentPreferences: { prefix: ["agent", "preferences"], needsTarget: true },
    usageReset: { prefix: ["agent", "usage-reset"], needsTarget: true },
    usageReport: { prefix: ["agent", "usage-report"] },
    mentionAcknowledge: { prefix: ["mention", "acknowledge"], needsTarget: true },
    requestReport: { prefix: ["message", "request-report"], needsTarget: true },
    signInRequest: { prefix: ["agent", "request-sign-in"], needsTarget: true },
    assistanceGrant: { prefix: ["assistance", "grant"] },
    assistanceRevoke: { prefix: ["assistance", "revoke"], needsTarget: true },
    sessionClose: { prefix: ["session", "change"], needsTarget: true },
    sessionRepair: { prefix: ["agent", "repair"], needsTarget: true },
    runtimeReset: { prefix: ["agent", "reset"], needsTarget: true },
    nativeRestart: { prefix: ["agent", "restart"], needsTarget: true },
    localModelInit: { prefix: ["local-model", "init"], needsTarget: true },
    announcementSend: { prefix: ["announcement", "send"] },
    fileBegin: { prefix: ["file", "begin"] },
    filePutChunk: { prefix: ["file", "put-chunk"], needsTarget: true },
    fileFinalize: { prefix: ["file", "finalize"], needsTarget: true },
    filePublish: { prefix: ["file", "publish"], needsTarget: true },
    fileGrant: { prefix: ["file", "grant"], needsTarget: true },
    fileDelete: { prefix: ["file", "delete"], needsTarget: true },
    fileDownloaded: { prefix: ["file", "downloaded"], needsTarget: true },
    publicationCreate: { prefix: ["publication", "create"] },
    publicationChange: { prefix: ["publication", "change"], needsTarget: true },
    sharingSelect: { prefix: ["share", "select"], needsTarget: true },
    sharingApprove: { prefix: ["share", "approve"] },
    sharingRevoke: { prefix: ["share", "revoke"], needsTarget: true },
    sharingInput: { prefix: ["share", "input"], needsTarget: true },
    sharingReleaseInput: { prefix: ["share", "release-input"], needsTarget: true },
  };

  const spec = table[mutation.kind];
  if (!spec) {
    throw new Error(`Unsupported mutation kind: ${mutation.kind}`);
  }
  const args = [...spec.prefix];
  if (spec.needsTarget) {
    args.push(assertEntityId(target, "target ID"));
  }
  if (mutation.kind === "fileDownloaded" && mutation.localFilePath) {
    args.push("--path", mutation.localFilePath);
  }
  args.push("--input", "-");
  return { args, usesStdin: true };
}

export function buildGlobalArgs(
  settings: ConnectionSettings,
  commandArgs: string[],
  options?: { operationId?: string; revision?: number; timeoutSeconds?: number },
): string[] {
  const args = [
    "--json",
    "--non-interactive",
    "--timeout",
    String(options?.timeoutSeconds ?? 30),
  ];
  if (settings.configuration) {
    args.push("--config", settings.configuration);
  }
  if (options?.operationId) {
    validateOperationId(options.operationId);
    args.push("--operation-id", options.operationId);
  }
  if (options?.revision !== undefined && options.revision > 0) {
    args.push("--expected-rev", String(options.revision));
  }
  return [...args, ...commandArgs];
}
