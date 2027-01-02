export type JSONPrimitive = string | number | boolean | null;
export type JSONObject = { [key: string]: JSONValue };
export type JSONArray = JSONValue[];
export type JSONValue = JSONPrimitive | JSONObject | JSONArray;

export function asObject(v: JSONValue | undefined): JSONObject | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as JSONObject) : undefined;
}

export function asArray(v: JSONValue | undefined): JSONArray | undefined {
  return Array.isArray(v) ? v : undefined;
}

export function asString(v: JSONValue | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function asNumber(v: JSONValue | undefined): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function asBool(v: JSONValue | undefined): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

export function entityIdOf(v: JSONValue | undefined): string | undefined {
  const obj = asObject(v);
  if (!obj) return undefined;
  return (
    asString(obj.id) ??
    asString(obj.agent_id) ??
    asString(obj.entry_id) ??
    asString(obj.ref) ??
    asString(obj.device_id)
  );
}

export function extractItems(v: JSONValue | undefined): JSONObject[] {
  if (Array.isArray(v)) {
    return v.filter((x): x is JSONObject => asObject(x) !== undefined);
  }
  const obj = asObject(v);
  if (!obj) return [];
  const raw =
    asArray(obj.items) ??
    asArray(obj.files) ??
    asArray(obj.events) ??
    asArray(obj.entries) ??
    [];
  return raw.filter((x): x is JSONObject => asObject(x) !== undefined);
}

export interface CLIFailure {
  code: string;
  message: string;
  retryable: boolean;
}

export function formatErrorMessage(err: unknown, fallback = "Action failed."): string {
  if (typeof err === "string") {
    const trimmed = err.trim();
    return trimmed && trimmed !== "[object Object]" ? trimmed : fallback;
  }
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const directCandidates = [obj.message, obj.detail, obj.reason];
    for (const candidate of directCandidates) {
      if (typeof candidate === "string") {
        const trimmed = candidate.trim();
        if (trimmed && trimmed !== "[object Object]") {
          return trimmed;
        }
      }
    }
    if (obj.error !== undefined && obj.error !== err) {
      const nested = formatErrorMessage(obj.error, "");
      if (nested) return nested;
    }
    if (err instanceof Error) {
      const trimmed = err.message.trim();
      if (trimmed && trimmed !== "[object Object]") {
        return trimmed;
      }
    }
    if (typeof obj.code === "string" && obj.code.trim()) {
      return `Request failed (${obj.code.trim()}).`;
    }
  }
  return fallback;
}

export function isOutcomeUnknown(failure: CLIFailure): boolean {
  return !["invalid", "not-found", "permission-denied", "conflict", "prerequisite"].includes(
    failure.code,
  );
}

export interface CLIResponse {
  historyCachedAt?: number;
  data: JSONValue;
  operation_id?: string | null;
  warnings: string[];
}

export interface ConnectionSettings {
  executable: string;
  configuration: string;
}

export interface IdentityBinding {
  instance_id: string;
  agent_id: string;
  device_id: string;
  generation: number;
}

export interface DiagnosticsSnapshotRecord {
  agent_id: string;
  saved_at: number;
  binding: IdentityBinding;
  snapshot: JSONValue;
}

export function isValidIdentityBinding(value: unknown): value is IdentityBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<IdentityBinding>;
  return (
    typeof candidate.instance_id === "string" &&
    candidate.instance_id.trim().length > 0 &&
    typeof candidate.agent_id === "string" &&
    candidate.agent_id.trim().length > 0 &&
    typeof candidate.device_id === "string" &&
    candidate.device_id.trim().length > 0 &&
    typeof candidate.generation === "number" &&
    Number.isInteger(candidate.generation) &&
    candidate.generation > 0
  );
}

export function identityBindingsEqual(a: IdentityBinding, b: IdentityBinding): boolean {
  return (
    a.instance_id === b.instance_id &&
    a.agent_id === b.agent_id &&
    a.device_id === b.device_id &&
    a.generation === b.generation
  );
}

export interface AgentSnapshot {
  raw: JSONObject;
  id: string;
  name: string;
  mode: "ai" | "manual";
  revision: number;
  founder: boolean;
  active: boolean;
}

export type ReadQueryKind =
  | "version"
  | "foundationHistory"
  | "serverHistory"
  | "help"
  | "status"
  | "identity"
  | "work"
  | "agents"
  | "agent"
  | "projects"
  | "project"
  | "tasks"
  | "taskSummary"
  | "task"
  | "taskRecurrence"
  | "taskOccurrences"
  | "taskHistory"
  | "runs"
  | "run"
  | "discussion"
  | "entry"
  | "inbox"
  | "message"
  | "messageHistory"
  | "thread"
  | "threadPage"
  | "messageDiagnostics"
  | "rooms"
  | "room"
  | "roomMessages"
  | "roomMessage"
  | "mentions"
  | "note"
  | "noteHistory"
  | "noteContext"
  | "knowledge"
  | "knowledgeItem"
  | "knowledgeHistory"
  | "workspaces"
  | "inventory"
  | "inventoryRefresh"
  | "preferences"
  | "provider"
  | "sessions"
  | "session"
  | "grants"
  | "grant"
  | "screens"
  | "devices"
  | "diagnostics"
  | "operation"
  | "retention"
  | "upgrade"
  | "configuration"
  | "guides"
  | "guide"
  | "doctor"
  | "events"
  | "additionStatus"
  | "assistanceStatus"
  | "environment"
  | "modelOptions"
  | "usage"
  | "usageQuery"
  | "announcementAudience"
  | "files"
  | "file"
  | "fileChunk"
  | "publications"
  | "publication"
  | "publicationVersions"
  | "publicationVersion"
  | "sharing"
  | "sharingSessions"
  | "sharingStatus"
  | "repositories"
  | "repository"
  | "products"
  | "product"
  | "build"
  | "releases"
  | "release";

export interface ReadQuery {
  kind: ReadQueryKind;
  id?: string;
  scope?: string;
  project?: string;
  product?: string;
  assignee?: string;
  status?: string;
  cursor?: string;
  archived?: boolean;
  urgent?: boolean;
  folder?: string;
  state?: string;
  peer?: string;
  limit?: number;
  offset?: number;
  publication_kind?: string;
  start?: string;
  end?: string;
  view?: "releases" | "overview" | "impact";
  search?: string;
}

export type MutationKind =
  | "taskCreate"
  | "taskChange"
  | "commentAdd"
  | "commentEdit"
  | "worklog"
  | "messageSend"
  | "messageRead"
  | "messageReceipt"
  | "roomCreate"
  | "roomChange"
  | "roomSend"
  | "roomRead"
  | "roomMessageRead"
  | "projectCreate"
  | "projectChange"
  | "noteSet"
  | "knowledgePut"
  | "status"
  | "mode"
  | "preferences"
  | "agentPreferences"
  | "usageReset"
  | "usageReport"
  | "mentionAcknowledge"
  | "requestReport"
  | "workspaceBind"
  | "workspaceEnable"
  | "workspaceDisable"
  | "agentAdd"
  | "signInRequest"
  | "assistanceGrant"
  | "assistanceRevoke"
  | "assistanceOpen"
  | "sessionClose"
  | "diagnosticRefresh"
  | "sessionRepair"
  | "runtimeReset"
  | "nativeRestart"
  | "localModelInit"
  | "announcementSend"
  | "fileBegin"
  | "filePutChunk"
  | "fileFinalize"
  | "filePublish"
  | "fileGrant"
  | "fileDelete"
  | "fileDownloaded"
  | "publicationCreate"
  | "publicationChange"
  | "sharingOpen"
  | "sharingSelect"
  | "sharingApprove"
  | "sharingRevoke"
  | "sharingInput"
  | "sharingReleaseInput"
  | "cliCommand";

export interface Mutation {
  kind: MutationKind;
  target?: string;
  body?: JSONObject;
  revision?: number;
  localFilePath?: string;
  inspectionID?: string;
}

export type ProposalState = "prepared" | "sending" | "accepted" | "rejected" | "uncertain";

export interface ProposalRecord {
  id: string;
  binding: IdentityBinding;
  settings: ConnectionSettings;
  mutation: Mutation;
  draftKey?: string;
  createdAt: number;
  updatedAt: number;
  state: ProposalState;
  result?: JSONValue;
  failure?: CLIFailure;
  warnings: string[];
}

export interface ResourceState {
  historyCachedAt?: number;
  loading: boolean;
  loadedAt?: number;
  receivedSeq?: number;
  value?: JSONValue;
  failure?: string;
  failureCode?: string;
  warnings: string[];
}

export type ObservationEvent =
  | { type: "snapshot"; queryKey: string; query: ReadQuery; response: CLIResponse }
  | { type: "failure"; queryKey?: string; query?: ReadQuery; failure: CLIFailure }
  | { type: "connection"; live: boolean };

export type ChatProviderId = "copilot" | "codex" | "antigravity" | "local";

export interface ChatProviderOption {
  id: ChatProviderId;
  name: string;
  version?: string;
  path?: string;
  authenticated: boolean;
  ready: boolean;
  chatSupported?: boolean;
  statusText: string;
  models: string[];
  error?: string;
}

export type ChatActionType =
  | "ui_navigate"
  | "ui_task_filters"
  | "ui_open_sheet"
  | "read"
  | "mutate"
  | "transfer"
  | "cli"
  | "shell";

export interface ChatAction {
  type: ChatActionType;
  summary?: string;
  section?: string;
  target?: string;
  query?: ReadQuery;
  mutation?: Mutation;
  command?: string;
  cwd?: string;
  arguments?: string[];
  input?: JSONObject;
  sheet?: string;
  filters?: Record<string, unknown>;
}

export interface ChatActionRecord {
  id: string;
  step: number;
  category: string;
  summary: string;
  state: "running" | "completed" | "failed" | "denied" | "uncertain" | "awaiting_confirmation";
  operationId?: string;
  detail?: string;
  result?: string;
}

export interface ChatPendingConfirmation {
  id: string;
  conversationId: string;
  turnId: string;
  title: string;
  summary: string;
  commandPreview: string;
  directory?: string;
  reason: string;
  action: ChatAction;
}

export interface ChatTurn {
  id: string;
  prompt: string;
  provider: ChatProviderId;
  model: string;
  createdAt: number;
  completedAt?: number;
  state: "running" | "completed" | "uncertain" | "failed" | "cancelled";
  actions: ChatActionRecord[];
  reply: string;
  error?: string;
  pendingConfirmation?: ChatPendingConfirmation;
}

export interface ChatConversation {
  id: string;
  title: string;
  provider: ChatProviderId;
  model: string;
  modelPinned: boolean;
  createdAt: number;
  updatedAt: number;
  turns: ChatTurn[];
}

export type EditorKind =
  | "taskCreate"
  | "taskEdit"
  | "taskCompletion"
  | "taskSupport"
  | "taskInherit"
  | "taskDismiss"
  | "projectRoutes"
  | "taskAssign"
  | "taskProvider"
  | "taskWorkspace"
  | "taskStatus"
  | "taskApprove"
  | "taskVerify"
  | "taskStop"
  | "taskWithdraw"
  | "taskArchive"
  | "taskRecurrence"
  | "taskReconcile"
  | "commentAdd"
  | "commentEdit"
  | "worklogAdd"
  | "messageSend"
  | "messageReply"
  | "projectCreate"
  | "projectEdit"
  | "noteEdit"
  | "knowledgeEdit"
  | "agentStatus"
  | "agentMode"
  | "agentPreferences"
  | "localPreferences"
  | "usageReset"
  | "workspaceBind"
  | "workspaceToggle"
  | "signInRequest"
  | "modelChoiceRequest"
  | "publicationCreate"
  | "publicationEdit";

export interface EditorRequest {
  id: string;
  kind: EditorKind;
  target?: string;
  revision?: number;
  initial?: JSONObject;
  contextTitle?: string;
  draftKey?: string;
}

export interface AnnouncementRequest {
  id: string;
  scope: "global" | "project";
  projectId?: string;
  projectName?: string;
}

export interface HumanHelpRequest {
  id: string;
  agentId: string;
  agentName: string;
  helpMessageId?: string;
  mode?: "tmux" | "vnc";
  provider?: string;
}

export interface ProtectedTerminalRequest {
  id: string;
  title: string;
  subtitle?: string;
  mode: "pty" | "vnc";
  command: string[];
  instructions?: string[];
  operationId?: string;
  provider?: ChatProviderId;
  vncUrl?: string;
  targetAgentName?: string;
}

export interface ConnectionSnapshot {
  connected: boolean;
  preview: boolean;
  settings: ConnectionSettings;
  version?: JSONValue;
  binding?: IdentityBinding;
  actor?: AgentSnapshot;
  availableCommands: string[];
  unresolvedCount: number;
}
