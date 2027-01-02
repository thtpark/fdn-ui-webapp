import type {
  CLIFailure,
  ConnectionSettings,
  JSONObject,
  Mutation,
  ReadQuery,
  ReadQueryKind,
} from "./types.js";
import { asBool, asNumber, asString } from "./types.js";
import { INVALID_REPLY_PARENT_ERROR, isValidCommentReplyParentId } from "./discussion.js";
import { isIdentityChangingFlag, resolveCliCommand } from "./commandPolicy.js";
import { historyArguments } from "./versionHistory.js";

function invalidMutationError(message: string): Error & { code: "invalid"; retryable: false } {
  return Object.assign(new Error(message), { code: "invalid" as const, retryable: false as const });
}

function permissionDeniedError(
  message: string,
): Error & { code: "permission-denied"; retryable: false } {
  return Object.assign(new Error(message), {
    code: "permission-denied" as const,
    retryable: false as const,
  });
}

const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GiB
const MAX_CHANGE_REASON_BYTES = 8192;
export const MAX_NOTE_CONTENT_BYTES = 64 * 1024;
export const MAX_NOTE_REASON_BYTES = 8192;
export const MAX_MODE_REASON_BYTES = MAX_CHANGE_REASON_BYTES;
const OP_ID_PATTERN = /^[A-Za-z0-9._-]{3,128}$/;

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function validateNoteChangeReason(reason: string): string | null {
  if (!reason.trim()) {
    return "A clear non-secret reason is required.";
  }
  if (reason.includes("\0") || utf8ByteLength(reason) > MAX_NOTE_REASON_BYTES) {
    return "Notes change reason must be 8192 bytes or fewer and cannot contain NUL bytes.";
  }
  return null;
}

// Matches Go's unicode.IsSpace (used by strings.TrimSpace in core domain.CheckText):
// ASCII whitespace (\t, \n, \v, \f, \r, space), U+0085 (NEL), U+00A0 (NBSP),
// and Unicode White_Space separators.
function isServerWhitespaceCodeUnit(code: number): boolean {
  return (
    (code >= 0x0009 && code <= 0x000d) ||
    code === 0x0020 ||
    code === 0x0085 ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

export function trimServerWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isServerWhitespaceCodeUnit(value.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isServerWhitespaceCodeUnit(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  return value.slice(start, end);
}

export function validateModeChangeReason(reason: string): string | null {
  if (!trimServerWhitespace(reason)) {
    return "A clear non-secret reason is required.";
  }
  if (reason.includes("\0") || utf8ByteLength(reason) > MAX_MODE_REASON_BYTES) {
    return "Mode change reason must be 8192 bytes or fewer and cannot contain NUL bytes.";
  }
  return null;
}

export type TaskVerifyDecision = "accept" | "rework";

export interface TaskVerifyPayload {
  kind: "verify";
  spec_generation: number;
  result_generation: number;
  decision: TaskVerifyDecision;
  reason: string;
}

const TASK_VERIFY_ALLOWED_KEYS = new Set([
  "kind",
  "spec_generation",
  "result_generation",
  "decision",
  "reason",
]);

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function buildTaskVerifyPayload(input: {
  decision: string;
  specGeneration: number | undefined;
  resultGeneration: number | undefined;
  reason: string;
}): TaskVerifyPayload {
  if (input.decision !== "accept" && input.decision !== "rework") {
    throw invalidMutationError("Verification decision must be accept or rework.");
  }
  if (!isPositiveInteger(input.specGeneration) || !isPositiveInteger(input.resultGeneration)) {
    throw invalidMutationError(
      "A current specification generation and completed result generation are required to verify this task.",
    );
  }
  const reason = input.reason.trim();
  if (!reason) {
    throw invalidMutationError("A clear non-secret reason is required.");
  }
  if (reason.includes("\0") || utf8ByteLength(reason) > MAX_CHANGE_REASON_BYTES) {
    throw invalidMutationError("Verification reason is too long or contains a NUL byte.");
  }
  return {
    kind: "verify",
    spec_generation: input.specGeneration,
    result_generation: input.resultGeneration,
    decision: input.decision,
    reason,
  };
}

export function validateTaskVerifyBody(body: JSONObject): TaskVerifyPayload {
  if (asString(body.kind) !== "verify") {
    throw invalidMutationError("Task verification requires kind 'verify'.");
  }
  for (const key of Object.keys(body)) {
    if (!TASK_VERIFY_ALLOWED_KEYS.has(key)) {
      throw invalidMutationError(`Field '${key}' is not supported for task verification.`);
    }
  }
  const decision = asString(body.decision) ?? "";
  const reason = typeof body.reason === "string" ? body.reason : "";
  return buildTaskVerifyPayload({
    decision,
    specGeneration: typeof body.spec_generation === "number" ? body.spec_generation : undefined,
    resultGeneration: typeof body.result_generation === "number" ? body.result_generation : undefined,
    reason,
  });
}

export const PAGED_QUERY_KINDS = new Set<ReadQueryKind>([
  "foundationHistory",
  "serverHistory",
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
  "repositories",
  "products",
  "releases",
]);

export const NON_SUBSCRIBABLE_QUERY_KINDS = new Set<ReadQueryKind>([
  "provider",
  "inventoryRefresh",
  "doctor",
  "version",
  "foundationHistory",
  "serverHistory",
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

function invalidQueryError(message: string): Error & CLIFailure {
  return Object.assign(new Error(message), {
    code: "invalid",
    retryable: false,
  });
}

function assertEntityId(id: string | undefined, label = "item ID"): string {
  if (!id || id.length > 512 || id.startsWith("-") || /[\0\r\n]/.test(id)) {
    throw invalidQueryError(`Choose a valid ${label}.`);
  }
  return id;
}

export function buildReadArguments(query: ReadQuery): string[] {
  if (!query || typeof query !== "object") {
    throw invalidQueryError("Read query must be a JSON object.");
  }
  const limit = query.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw invalidQueryError("Page size must be 1-200.");
  }
  if (query.cursor && (query.cursor.length > 512 || /[\0\r\n]/.test(query.cursor))) {
    throw invalidQueryError("Invalid pagination cursor.");
  }

  let args: string[];
  switch (query.kind) {
    case "version":
      return ["--version"];
    case "foundationHistory":
    case "serverHistory":
      return historyArguments(query);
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
        throw invalidQueryError("Choose a note scope (company, project, or agent).");
      }
      args = ["note", query.kind === "note" ? "show" : "history", scope];
      if (scope !== "company") {
        args.push(assertEntityId(query.id, `${scope} ID`));
      } else if (query.id) {
        throw invalidQueryError("Company notes have no target ID.");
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
        throw invalidQueryError("Choose a supported provider.");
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
        throw invalidQueryError("Invalid file chunk offset.");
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
    case "repositories":
      if (query.product) {
        throw invalidQueryError("Repository list does not accept a product filter.");
      }
      args = ["repository", "list"];
      if (query.project) args.push("--project", assertEntityId(query.project, "project ID"));
      break;
    case "repository":
      return ["repository", "show", assertEntityId(query.id, "repository ID")];
    case "products":
      if (query.product) {
        throw invalidQueryError("Software product list does not accept a product filter.");
      }
      args = ["software", "list"];
      if (query.project) args.push("--project", assertEntityId(query.project, "project ID"));
      break;
    case "product":
      return ["software", "show", assertEntityId(query.id, "product ID")];
    case "build":
      return ["build", "show", assertEntityId(query.id, "build ID")];
    case "releases":
      if (query.project) {
        throw invalidQueryError("Release list requires a product ID and does not accept a project filter.");
      }
      args = ["release", "list", "--product", assertEntityId(query.product, "product ID")];
      break;
    case "release":
      return ["release", "show", assertEntityId(query.id, "release ID")];
    default: {
      const unknownKind = String((query as { kind?: unknown }).kind ?? "");
      throw invalidQueryError(`Unsupported read query kind: ${unknownKind || "(empty)"}`);
    }
  }

  args.push("--limit", String(limit));
  if (query.cursor) {
    args.push(query.kind === "events" ? "--since" : "--cursor", query.cursor);
  }
  return args;
}

export function requiresProtectedTerminal(mutation: Mutation): boolean {
  if (
    mutation.kind === "agentAdd" ||
    mutation.kind === "assistanceOpen" ||
    mutation.kind === "sharingOpen"
  ) {
    return true;
  }
  if (mutation.kind === "cliCommand") {
    return resolveCliCommand(mutation).status === "protected_terminal";
  }
  return false;
}

export function supportsExactReplay(mutation: Mutation): boolean {
  let kind: Mutation["kind"] = mutation.kind;
  if (kind === "cliCommand") {
    const resolved = resolveCliCommand(mutation);
    if (resolved.status !== "mutation") {
      return false;
    }
    kind = resolved.mutation.kind;
  }
  return ![
    "knowledgePut",
    "preferences",
    "workspaceBind",
    "workspaceEnable",
    "workspaceDisable",
    "agentAdd",
    "assistanceOpen",
    "sharingOpen",
  ].includes(kind);
}

export function buildMutationArguments(mutation: Mutation): { args: string[]; usesStdin: boolean } {
  const body = mutation.body ?? {};
  const target = mutation.target;

  if (mutation.kind === "cliCommand") {
    const resolved = resolveCliCommand(mutation);
    if (resolved.status === "protected_terminal") {
      throw invalidMutationError(resolved.reason);
    }
    if (resolved.status === "denied") {
      throw resolved.code === "permission-denied"
        ? permissionDeniedError(resolved.reason)
        : invalidMutationError(resolved.reason);
    }
    return buildMutationArguments(resolved.mutation);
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

  if (mutation.kind === "commentAdd") {
    if (body.parent_id !== undefined && body.parent_id !== null) {
      const parentId = asString(body.parent_id)?.trim();
      if (!parentId || !isValidCommentReplyParentId(parentId)) {
        throw invalidMutationError(INVALID_REPLY_PARENT_ERROR);
      }
    }
  }
  if (mutation.kind === "worklog") {
    if (
      (body.parent_id !== undefined && body.parent_id !== null) ||
      (body.reply_to_id !== undefined && body.reply_to_id !== null)
    ) {
      throw invalidMutationError("Worklogs cannot submit a reply parent ID.");
    }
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

  if (
    mutation.kind === "taskChange" &&
    (asString(body.kind) === "verify" || "verified" in body || "verification_note" in body)
  ) {
    validateTaskVerifyBody(body);
  }

  const spec = table[mutation.kind];
  if (!spec) {
    throw invalidMutationError(`Unsupported mutation kind: ${String(mutation.kind)}`);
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
  validateSettings(settings);
  if (!Array.isArray(commandArgs) || commandArgs.length === 0) {
    throw invalidMutationError("CLI command arguments must be a non-empty array.");
  }
  for (const arg of commandArgs) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw invalidMutationError("CLI command arguments must be strings without NUL bytes.");
    }
    if (isIdentityChangingFlag(arg)) {
      throw permissionDeniedError(
        "Overriding CLI configuration (--config) outside the connected account is not permitted.",
      );
    }
  }
  if (
    commandArgs[0].startsWith("-") &&
    !(commandArgs.length === 1 && commandArgs[0] === "--version")
  ) {
    throw invalidMutationError("CLI invocation must begin with a supported subcommand.");
  }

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
