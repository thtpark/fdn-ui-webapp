import crypto from "node:crypto";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type {
  AgentSnapshot,
  ChatAction,
  ChatActionRecord,
  ChatActionType,
  ChatConversation,
  ChatPendingConfirmation,
  ChatProviderId,
  ChatProviderOption,
  ChatTurn,
  CLIFailure,
  CLIResponse,
  JSONValue,
  Mutation,
  ProposalRecord,
  ReadQuery,
} from "../shared/types.js";
import { asArray, asObject, formatErrorMessage } from "../shared/types.js";
import { classifyChatAction } from "../shared/chatCommandPolicy.js";
import { DEFAULT_TASK_PRIORITY_RANK, TASK_PRIORITIES } from "../shared/taskDetail.js";
import type { AgentCLIAdapter } from "./cliClient.js";

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const MAX_LOCAL_MODEL_ROUNDS = 4;
const MAX_OBSERVATION_JSON_CHARS = 12000;

const CHAT_PROVIDER_CATALOG: ReadonlyArray<{ id: ChatProviderId; name: string }> = [
  { id: "copilot", name: "Copilot" },
  { id: "codex", name: "Codex" },
  { id: "antigravity", name: "Antigravity CLI" },
  { id: "local", name: "Local (Ollama)" },
];

export const CHAT_PROVIDER_IDS: readonly ChatProviderId[] = CHAT_PROVIDER_CATALOG.map((p) => p.id);

export const CONNECTED_CHAT_SUPPORTED_PROVIDERS: ReadonlySet<ChatProviderId> = new Set(["local"]);

const VALID_CHAT_ACTION_TYPES = new Set<ChatActionType>([
  "ui_navigate",
  "ui_task_filters",
  "ui_open_sheet",
  "read",
  "mutate",
  "transfer",
  "cli",
  "shell",
]);

export function isChatProviderId(value: unknown): value is ChatProviderId {
  return typeof value === "string" && (CHAT_PROVIDER_IDS as readonly string[]).includes(value);
}

export function isConnectedChatProviderSupported(provider: ChatProviderId): boolean {
  return CONNECTED_CHAT_SUPPORTED_PROVIDERS.has(provider);
}

function validateLoopbackOllamaBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw {
      code: "invalid",
      message: "Local Ollama base URL must be a valid loopback HTTP URL.",
      retryable: false,
    } satisfies CLIFailure;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw {
      code: "invalid",
      message: "Local Ollama base URL must use http or https.",
      retryable: false,
    } satisfies CLIFailure;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    throw {
      code: "permission-denied",
      message: "Local Ollama chat requests are restricted to loopback (127.0.0.1 / localhost).",
      retryable: false,
    } satisfies CLIFailure;
  }
  return parsed.toString().replace(/\/+$/, "");
}

function buildPreviewChatProviders(): ChatProviderOption[] {
  return [
    {
      id: "copilot",
      name: "Copilot",
      version: "1.14.0",
      path: "/usr/local/bin/copilot",
      authenticated: true,
      ready: true,
      chatSupported: true,
      statusText: "Authenticated (Preview)",
      models: ["claude-sonnet-4.5", "claude-opus-4.5", "gpt-5.3-codex", "gemini-2.5-pro"],
    },
    {
      id: "codex",
      name: "Codex",
      version: "0.18.0",
      path: "/usr/local/bin/codex",
      authenticated: true,
      ready: true,
      chatSupported: true,
      statusText: "Authenticated (Preview)",
      models: ["gpt-5.3-codex", "gpt-5.4"],
    },
    {
      id: "antigravity",
      name: "Antigravity CLI",
      authenticated: false,
      ready: false,
      chatSupported: true,
      statusText: "Not installed · Sign in or install in Providers",
      models: [],
    },
    {
      id: "local",
      name: "Local (Ollama)",
      version: "0.6.1",
      path: DEFAULT_OLLAMA_BASE_URL,
      authenticated: true,
      ready: true,
      chatSupported: true,
      statusText: "Ready on localhost",
      models: ["qwen3.8:27b-q8_0"],
    },
  ];
}

async function discoverSingleConnectedProvider(
  id: ChatProviderId,
  name: string,
  cli: AgentCLIAdapter,
): Promise<ChatProviderOption> {
  const chatSupported = isConnectedChatProviderSupported(id);
  try {
    const res = await cli.query({ kind: "provider", id });
    const obj = asObject(res.data);
    const auth = typeof obj?.authentication === "string" ? obj.authentication.trim() : "";
    const explicitAuth = typeof obj?.authenticated === "boolean" ? obj.authenticated : undefined;
    const explicitReady = typeof obj?.ready === "boolean" ? obj.ready : undefined;
    const pPath = typeof obj?.path === "string" ? obj.path : undefined;
    const version = typeof obj?.version === "string" ? obj.version : undefined;
    const models = Array.from(
      new Set(
        (asArray(obj?.models) ?? [])
          .filter((m): m is string => typeof m === "string")
          .map((m) => m.trim())
          .filter(Boolean),
      ),
    );
    const authenticated =
      auth === "authenticated" ||
      (id === "codex" && auth === "credentials-present-unverified") ||
      (auth === "" && explicitAuth === true);
    const ready = chatSupported && authenticated && models.length > 0 && explicitReady !== false;

    let statusText: string;
    if (!chatSupported) {
      if (authenticated && models.length > 0) {
        statusText =
          auth === "credentials-present-unverified"
            ? "Credentials present (unverified) · Not supported in connected Founder Chat (use Local Ollama)"
            : "Authenticated for CLI workers · Not supported in connected Founder Chat (use Local Ollama)";
      } else {
        statusText = auth
          ? `${auth} · Not supported in connected Founder Chat`
          : "Not supported in connected Founder Chat";
      }
    } else if (ready) {
      statusText = auth || "Ready";
    } else if (explicitReady === false) {
      statusText = auth && auth !== "authenticated" ? auth : "Local provider is not ready";
    } else if (authenticated && models.length === 0) {
      statusText = "No local models initialized · Run local-model init";
    } else {
      statusText = auth && auth !== "unknown" ? auth : "Not configured · Run local-model init";
    }

    return {
      id,
      name,
      version,
      path: pPath,
      authenticated,
      ready,
      chatSupported,
      statusText,
      models,
    };
  } catch (err) {
    const errText = formatErrorMessage(err, "Unavailable");
    return {
      id,
      name,
      authenticated: false,
      ready: false,
      chatSupported,
      statusText: chatSupported ? errText : `${errText} · Not supported in connected Founder Chat`,
      models: [],
      error: errText,
    };
  }
}

export async function discoverChatProviders(
  preview: boolean,
  cli?: AgentCLIAdapter | null,
): Promise<ChatProviderOption[]> {
  if (preview) {
    return buildPreviewChatProviders();
  }

  if (!cli) {
    return CHAT_PROVIDER_CATALOG.map(({ id, name }) => {
      const chatSupported = isConnectedChatProviderSupported(id);
      return {
        id,
        name,
        authenticated: false,
        ready: false,
        chatSupported,
        statusText: chatSupported
          ? "Connect to Foundation to check local provider readiness"
          : "Not supported in connected Founder Chat",
        models: [],
      };
    });
  }

  return Promise.all(
    CHAT_PROVIDER_CATALOG.map(({ id, name }) => discoverSingleConnectedProvider(id, name, cli)),
  );
}

export type ChatProviderReadinessResult =
  | { ok: true; provider: ChatProviderOption; model: string }
  | { ok: false; status: number; error: CLIFailure };

export async function checkChatProviderReadiness(options: {
  preview: boolean;
  cli?: AgentCLIAdapter | null;
  provider: unknown;
  model?: unknown;
}): Promise<ChatProviderReadinessResult> {
  if (!isChatProviderId(options.provider)) {
    const label =
      typeof options.provider === "string" && options.provider.trim()
        ? options.provider.trim()
        : "(missing)";
    return {
      ok: false,
      status: 400,
      error: {
        code: "invalid",
        message: `Unsupported chat provider: ${label}.`,
        retryable: false,
      },
    };
  }

  const providerId = options.provider;
  const requestedModel = typeof options.model === "string" ? options.model.trim() : "";
  const catalogEntry = CHAT_PROVIDER_CATALOG.find((entry) => entry.id === providerId)!;

  if (options.preview) {
    const option = buildPreviewChatProviders().find((p) => p.id === providerId);
    if (!option || !option.ready) {
      return {
        ok: false,
        status: 400,
        error: {
          code: "prerequisite",
          message: `${option?.name ?? catalogEntry.name} is not ready in Preview mode: ${option?.statusText ?? "Unavailable"}.`,
          retryable: false,
        },
      };
    }
    if (requestedModel && !option.models.includes(requestedModel)) {
      return {
        ok: false,
        status: 400,
        error: {
          code: "invalid",
          message: `Model '${requestedModel}' is not available on ${option.name}. Available models: ${option.models.join(", ")}.`,
          retryable: false,
        },
      };
    }
    const resolvedModel = requestedModel || option.models[0] || "";
    if (!resolvedModel) {
      return {
        ok: false,
        status: 400,
        error: {
          code: "prerequisite",
          message: `${option.name} has no available models.`,
          retryable: false,
        },
      };
    }
    return { ok: true, provider: option, model: resolvedModel };
  }

  if (!isConnectedChatProviderSupported(providerId)) {
    return {
      ok: false,
      status: 400,
      error: {
        code: "prerequisite",
        message: `${catalogEntry.name} is not supported in connected Founder AI Chat. Select a ready Local (Ollama) provider or use Preview mode.`,
        retryable: false,
      },
    };
  }

  if (!options.cli) {
    return {
      ok: false,
      status: 400,
      error: {
        code: "prerequisite",
        message: "Connect to Foundation before sending Founder AI Chat prompts.",
        retryable: false,
      },
    };
  }

  const option = await discoverSingleConnectedProvider(providerId, catalogEntry.name, options.cli);
  if (!option.ready || option.chatSupported === false) {
    return {
      ok: false,
      status: 400,
      error: {
        code: "prerequisite",
        message: `${option.name} is unavailable: ${option.statusText}`,
        retryable: false,
      },
    };
  }

  if (requestedModel && !option.models.includes(requestedModel)) {
    return {
      ok: false,
      status: 400,
      error: {
        code: "invalid",
        message: `Model '${requestedModel}' is not available on ${option.name}. Available models: ${option.models.join(", ")}.`,
        retryable: false,
      },
    };
  }

  const resolvedModel = requestedModel || option.models[0] || "";
  if (!resolvedModel) {
    return {
      ok: false,
      status: 400,
      error: {
        code: "prerequisite",
        message: `${option.name} has no available models.`,
        retryable: false,
      },
    };
  }

  return { ok: true, provider: option, model: resolvedModel };
}

function runShellBounded(command: string, cwd?: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-lc", command], {
      cwd: cwd || os.homedir(),
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ ok: false, output: `${out}\n[Command timed out after 25s]`.trim() });
    }, 25000);
    const append = (chunk: Buffer) => {
      if (out.length < 24000) out += chunk.toString("utf8");
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: out.trim() || `(exit ${code ?? 0})` });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ ok: false, output: formatErrorMessage(err, "Shell command failed.") });
    });
  });
}

interface OllamaChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface ParsedModelEnvelope {
  reply: string;
  actions: ChatAction[];
  done: boolean;
}

function sanitizeParsedActions(rawActions: unknown): ChatAction[] {
  if (!Array.isArray(rawActions)) return [];
  const valid: ChatAction[] = [];
  for (const item of rawActions.slice(0, 12)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const type = (item as { type?: unknown }).type;
    if (typeof type === "string" && VALID_CHAT_ACTION_TYPES.has(type as ChatActionType)) {
      valid.push(item as ChatAction);
    }
  }
  return valid;
}

function parseEnvelope(raw: string): ParsedModelEnvelope {
  const trimmed = raw.trim();
  const tryParse = (candidate: string): ParsedModelEnvelope | null => {
    try {
      const obj = JSON.parse(candidate) as Record<string, unknown>;
      if (typeof obj === "object" && obj !== null && !Array.isArray(obj) && ("reply" in obj || "actions" in obj)) {
        const reply = typeof obj.reply === "string" ? obj.reply : "";
        const actions = sanitizeParsedActions(obj.actions);
        const hasReadAction = actions.some((a) => a.type === "read");
        const done = hasReadAction
          ? false
          : typeof obj.done === "boolean"
            ? obj.done
            : !(actions.length > 0 && !reply.trim());
        return { reply, actions, done };
      }
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced) {
    const parsed = tryParse(fenced[1]);
    if (parsed) return parsed;
  }
  return { reply: trimmed, actions: [], done: true };
}

function boundObservationPayload(data: JSONValue | undefined): JSONValue | string | undefined {
  if (data === undefined) return undefined;
  try {
    const encoded = JSON.stringify(data);
    if (encoded.length <= MAX_OBSERVATION_JSON_CHARS) {
      return data;
    }
    return `${encoded.slice(0, MAX_OBSERVATION_JSON_CHARS)}... [truncated]`;
  } catch {
    return undefined;
  }
}

async function callOllama(
  baseUrl: string,
  model: string,
  messages: OllamaChatMessage[],
): Promise<{ envelope: ParsedModelEnvelope; rawContent: string }> {
  const validatedUrl = validateLoopbackOllamaBaseUrl(baseUrl);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(`${validatedUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        stream: false,
        format: "json",
        options: { temperature: 0.2 },
        messages,
      }),
    });
    if (!res.ok) {
      let detail = "";
      try {
        const bodyText = (await res.text()).trim();
        if (bodyText) {
          try {
            const parsed = JSON.parse(bodyText) as unknown;
            detail = formatErrorMessage(parsed, bodyText.slice(0, 300));
          } catch {
            detail = bodyText.slice(0, 300);
          }
        }
      } catch {
        // Ignore unreadable error response body
      }
      throw {
        code: res.status === 404 ? "not-found" : res.status >= 500 ? "unavailable" : "invalid",
        message: detail
          ? `Local Ollama returned HTTP ${res.status}: ${detail}`
          : `Local Ollama returned HTTP ${res.status}.`,
        retryable: res.status >= 500,
      } satisfies CLIFailure;
    }
    const payload = (await res.json()) as { message?: { content?: unknown }; error?: unknown };
    if (payload.error !== undefined && payload.error !== null && payload.error !== "") {
      throw {
        code: "provider",
        message: formatErrorMessage(payload.error, "Local Ollama returned an error."),
        retryable: false,
      } satisfies CLIFailure;
    }
    const rawContent = typeof payload.message?.content === "string" ? payload.message.content : "";
    if (!rawContent.trim()) {
      throw {
        code: "provider",
        message: "Local Ollama returned an empty response.",
        retryable: false,
      } satisfies CLIFailure;
    }
    return { envelope: parseEnvelope(rawContent), rawContent };
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      typeof (err as { code?: unknown }).code === "string" &&
      "message" in err &&
      typeof (err as { message?: unknown }).message === "string"
    ) {
      throw err;
    }
    const detail = formatErrorMessage(err, "Request failed.");
    throw {
      code: "unavailable",
      message: `Local Ollama is unavailable: ${detail}`,
      retryable: true,
    } satisfies CLIFailure;
  } finally {
    clearTimeout(timer);
  }
}

export interface ChatTurnPlan {
  actions: ChatAction[];
  reply: string;
}

export type ChatTurnPlanner = (input: {
  prompt: string;
  provider: ChatProviderId;
  model: string;
  preview: boolean;
  actor: AgentSnapshot;
}) => Promise<ChatTurnPlan> | ChatTurnPlan;

export interface FounderChatServiceOptions {
  planner?: ChatTurnPlanner;
  ollamaBaseUrl?: string;
}

export type ChatPolicyDecision =
  | { allowed: true; actor: AgentSnapshot }
  | { allowed: false; reason: string };

export type ChatMutationExecutionOutcome =
  | { outcome: "accepted"; response: CLIResponse; proposal: ProposalRecord }
  | { outcome: "denied"; error: CLIFailure }
  | { outcome: "rejected" | "uncertain"; error: CLIFailure; proposal: ProposalRecord };

interface PendingConfirmationEntry {
  confirmation: ChatPendingConfirmation;
  sessionEpoch: number;
  resolve: (decision: { approved: boolean; reason?: string }) => void;
}

interface ActionObservationForModel {
  step: number;
  type: ChatActionType;
  summary: string;
  state: ChatActionRecord["state"];
  ok: boolean;
  result?: string;
  operationId?: string;
  count?: number;
  data?: JSONValue | string;
}

export class FounderChatService {
  private readonly planner?: ChatTurnPlanner;
  private readonly ollamaBaseUrl: string;
  private pendingConfirmations = new Map<string, PendingConfirmationEntry>();

  constructor(options: FounderChatServiceOptions = {}) {
    this.planner = options.planner;
    this.ollamaBaseUrl =
      options.ollamaBaseUrl?.trim() ||
      process.env.FDN_OLLAMA_BASE_URL?.trim() ||
      DEFAULT_OLLAMA_BASE_URL;
  }

  public getPendingConfirmation(
    confirmationId: string,
    sessionEpoch?: number,
  ): ChatPendingConfirmation | undefined {
    const entry = this.pendingConfirmations.get(confirmationId);
    if (!entry) return undefined;
    if (sessionEpoch !== undefined && entry.sessionEpoch !== sessionEpoch) {
      return undefined;
    }
    return entry.confirmation;
  }

  public cancelPendingConfirmation(confirmationId: string, reason: string): boolean {
    const entry = this.pendingConfirmations.get(confirmationId);
    if (!entry) return false;
    this.pendingConfirmations.delete(confirmationId);
    entry.resolve({ approved: false, reason });
    return true;
  }

  public cancelAllPendingConfirmations(reason: string): void {
    const entries = Array.from(this.pendingConfirmations.values());
    this.pendingConfirmations.clear();
    for (const entry of entries) {
      entry.resolve({ approved: false, reason });
    }
  }

  public async resolveConfirmation(
    confirmationId: string,
    approved: boolean,
    sessionEpoch?: number,
  ): Promise<boolean> {
    const entry = this.pendingConfirmations.get(confirmationId);
    if (!entry) return false;
    this.pendingConfirmations.delete(confirmationId);
    if (sessionEpoch !== undefined && entry.sessionEpoch !== sessionEpoch) {
      entry.resolve({ approved: false, reason: "Connection changed before confirmation." });
      return false;
    }
    entry.resolve({ approved });
    return true;
  }

  public async executeTurn(options: {
    conversation: ChatConversation;
    prompt: string;
    provider: ChatProviderId;
    model: string;
    preview: boolean;
    actor: AgentSnapshot;
    sessionEpoch: number;
    executeRead: (query: ReadQuery) => Promise<CLIResponse>;
    checkAuthority: () => Promise<ChatPolicyDecision>;
    checkMutationPolicy: (mutation: Mutation) => Promise<ChatPolicyDecision>;
    executeMutation: (
      mutation: Mutation,
      opts?: { onProposalPrepared?: (proposal: ProposalRecord) => void },
    ) => Promise<ChatMutationExecutionOutcome>;
    onUpdate: (conversation: ChatConversation) => void;
    onUiEffect: (effect: { type: string; payload: Record<string, unknown> }) => void;
  }): Promise<ChatTurn> {
    const now = Math.floor(Date.now() / 1000);
    const turn: ChatTurn = {
      id: `turn_${crypto.randomUUID()}`,
      prompt: options.prompt,
      provider: options.provider,
      model: options.model,
      createdAt: now,
      state: "running",
      actions: [],
      reply: "",
    };

    if (options.conversation.turns.length === 0) {
      options.conversation.title = options.prompt.replace(/\s+/g, " ").trim().slice(0, 60) || "New chat";
    }
    options.conversation.turns.push(turn);
    options.conversation.updatedAt = now;
    options.onUpdate(options.conversation);

    try {
      const observationSummaries: string[] = [];
      let step = 1;
      let finalReply = "";
      let replyGeneratedBeforeRoundActions = false;
      let finalRoundHadBlockedOrFailed = false;
      let finalRoundNeedsObservationSummary = false;
      let haltedOnUncertainty = false;

      const executeActionBatch = async (
        batch: ChatAction[],
      ): Promise<{
        observations: ActionObservationForModel[];
        hadBlockedOrFailed: boolean;
        hadReadActions: boolean;
        hadUncertainMutation: boolean;
      }> => {
        const roundObservations: ActionObservationForModel[] = [];
        let batchBlockedOrFailed = false;
        let batchReadActions = false;
        let batchUncertainMutation = false;

        for (const action of batch) {
          if (action.type === "read") {
            batchReadActions = true;
          }
          const classification = classifyChatAction(action);
          const record: ChatActionRecord = {
            id: `act_${crypto.randomUUID()}`,
            step: step++,
            category: action.type,
            summary: action.summary || this.describeAction(action),
            state: "running",
          };
          turn.actions.push(record);
          options.onUpdate(options.conversation);

          if (classification.decision === "forbidden") {
            record.state = "denied";
            record.detail = classification.reason;
            batchBlockedOrFailed = true;
            const summaryLine = `Blocked (${record.summary}): ${classification.reason}`;
            observationSummaries.push(summaryLine);
            roundObservations.push({
              step: record.step,
              type: action.type,
              summary: record.summary,
              state: record.state,
              ok: false,
              result: classification.reason,
            });
            options.onUpdate(options.conversation);
            continue;
          }

          if (classification.decision === "protected_human_flow") {
            record.state = "completed";
            record.detail = classification.reason;
            options.onUiEffect({ type: "open_sheet", payload: { sheet: classification.sheet } });
            const summaryLine = `Opened native protected flow (${classification.sheet}).`;
            observationSummaries.push(summaryLine);
            roundObservations.push({
              step: record.step,
              type: action.type,
              summary: record.summary,
              state: record.state,
              ok: true,
              result: summaryLine,
            });
            options.onUpdate(options.conversation);
            continue;
          }

          if (classification.decision === "confirm") {
            if (action.type === "mutate" && action.mutation) {
              const precheck = await options.checkMutationPolicy(action.mutation);
              if (!precheck.allowed) {
                record.state = "denied";
                record.detail = precheck.reason;
                batchBlockedOrFailed = true;
                const summaryLine = `Blocked (${record.summary}): ${precheck.reason}`;
                observationSummaries.push(summaryLine);
                roundObservations.push({
                  step: record.step,
                  type: action.type,
                  summary: record.summary,
                  state: record.state,
                  ok: false,
                  result: precheck.reason,
                });
                options.onUpdate(options.conversation);
                continue;
              }
            } else {
              const authCheck = await options.checkAuthority();
              if (!authCheck.allowed) {
                record.state = "denied";
                record.detail = authCheck.reason;
                batchBlockedOrFailed = true;
                const summaryLine = `Blocked (${record.summary}): ${authCheck.reason}`;
                observationSummaries.push(summaryLine);
                roundObservations.push({
                  step: record.step,
                  type: action.type,
                  summary: record.summary,
                  state: record.state,
                  ok: false,
                  result: authCheck.reason,
                });
                options.onUpdate(options.conversation);
                continue;
              }
            }

            record.state = "awaiting_confirmation";
            const confirmation: ChatPendingConfirmation = {
              id: `confirm_${crypto.randomUUID()}`,
              conversationId: options.conversation.id,
              turnId: turn.id,
              title: classification.title,
              summary: record.summary,
              commandPreview:
                action.command ||
                (action.mutation
                  ? `${action.mutation.kind} ${action.mutation.target ?? ""}`.trim()
                  : (action.arguments ?? []).join(" ")),
              directory: action.cwd,
              reason: classification.reason,
              action,
            };
            turn.pendingConfirmation = confirmation;
            options.onUpdate(options.conversation);

            const decision = await new Promise<{ approved: boolean; reason?: string }>((resolve) => {
              this.pendingConfirmations.set(confirmation.id, {
                confirmation,
                sessionEpoch: options.sessionEpoch,
                resolve,
              });
            });
            turn.pendingConfirmation = undefined;
            if (!decision.approved) {
              record.state = "denied";
              record.result = decision.reason ?? "Denied by Founder.";
              batchBlockedOrFailed = true;
              const summaryLine = decision.reason
                ? `Blocked (${record.summary}): ${decision.reason}`
                : `Founder denied destructive action: ${record.summary}`;
              observationSummaries.push(summaryLine);
              roundObservations.push({
                step: record.step,
                type: action.type,
                summary: record.summary,
                state: record.state,
                ok: false,
                result: record.result,
              });
              options.onUpdate(options.conversation);
              continue;
            }
            if (action.type !== "mutate") {
              const recheckAuth = await options.checkAuthority();
              if (!recheckAuth.allowed) {
                record.state = "denied";
                record.detail = recheckAuth.reason;
                batchBlockedOrFailed = true;
                const summaryLine = `Blocked (${record.summary}): ${recheckAuth.reason}`;
                observationSummaries.push(summaryLine);
                roundObservations.push({
                  step: record.step,
                  type: action.type,
                  summary: record.summary,
                  state: record.state,
                  ok: false,
                  result: recheckAuth.reason,
                });
                options.onUpdate(options.conversation);
                continue;
              }
            }
            record.state = "running";
            options.onUpdate(options.conversation);
          }

          // Execute approved action
          if (action.type === "mutate" && action.mutation) {
            const outcome = await options.executeMutation(action.mutation, {
              onProposalPrepared: (proposal) => {
                record.operationId = proposal.id;
                options.onUpdate(options.conversation);
              },
            });
            if (outcome.outcome === "denied") {
              const errMsg = formatErrorMessage(outcome.error, "Write policy denied.");
              record.state = "denied";
              record.operationId = undefined;
              record.detail = errMsg;
              batchBlockedOrFailed = true;
              observationSummaries.push(`Blocked (${record.summary}): ${errMsg}`);
              roundObservations.push({
                step: record.step,
                type: action.type,
                summary: record.summary,
                state: record.state,
                ok: false,
                result: errMsg,
              });
            } else if (outcome.outcome === "accepted") {
              record.state = "completed";
              record.operationId = outcome.proposal.id;
              record.result = `Executed ${action.mutation.kind} (${outcome.proposal.id}).`;
              observationSummaries.push(record.result);
              roundObservations.push({
                step: record.step,
                type: action.type,
                summary: record.summary,
                state: record.state,
                ok: true,
                operationId: outcome.proposal.id,
                result: record.result,
                data: boundObservationPayload(outcome.response.data),
              });
            } else if (outcome.outcome === "uncertain") {
              const errMsg = formatErrorMessage(outcome.error, "Uncertain write outcome.");
              record.state = "uncertain";
              record.operationId = outcome.proposal.id;
              record.detail = errMsg;
              record.result = `Uncertain outcome (${outcome.error.code}): ${errMsg} Retained proposal ${outcome.proposal.id} for exact reconciliation without automatic retry.`;
              batchBlockedOrFailed = true;
              batchUncertainMutation = true;
              observationSummaries.push(record.result);
              roundObservations.push({
                step: record.step,
                type: action.type,
                summary: record.summary,
                state: record.state,
                ok: false,
                operationId: outcome.proposal.id,
                result: record.result,
              });
              options.onUpdate(options.conversation);
              break;
            } else {
              const errMsg = formatErrorMessage(outcome.error, "Mutation rejected.");
              record.state = "failed";
              record.operationId = outcome.proposal.id;
              record.detail = errMsg;
              record.result = `Rejected (${outcome.error.code}): ${errMsg}`;
              batchBlockedOrFailed = true;
              observationSummaries.push(
                `Rejected ${action.mutation.kind} (${outcome.proposal.id}): ${errMsg}`,
              );
              roundObservations.push({
                step: record.step,
                type: action.type,
                summary: record.summary,
                state: record.state,
                ok: false,
                operationId: outcome.proposal.id,
                result: record.result,
              });
            }
            options.onUpdate(options.conversation);
            continue;
          }

          const outcome = await this.runNonMutateAction(
            action,
            options.executeRead,
            options.preview,
            options.onUiEffect,
          );
          record.state = outcome.ok ? "completed" : "failed";
          record.result = outcome.summary;
          if (!outcome.ok) {
            record.detail = outcome.summary;
            batchBlockedOrFailed = true;
          }
          observationSummaries.push(outcome.summary);
          roundObservations.push({
            step: record.step,
            type: action.type,
            summary: record.summary,
            state: record.state,
            ok: outcome.ok,
            result: outcome.summary,
            count: outcome.count,
            data: boundObservationPayload(outcome.data),
          });
          options.onUpdate(options.conversation);
        }

        return {
          observations: roundObservations,
          hadBlockedOrFailed: batchBlockedOrFailed,
          hadReadActions: batchReadActions,
          hadUncertainMutation: batchUncertainMutation,
        };
      };

      if (this.planner) {
        const plan = await this.planner({
          prompt: options.prompt,
          provider: options.provider,
          model: options.model,
          preview: options.preview,
          actor: options.actor,
        });
        finalReply = plan.reply;
        replyGeneratedBeforeRoundActions = plan.actions.length > 0;
        const batchResult = await executeActionBatch(plan.actions);
        finalRoundHadBlockedOrFailed = batchResult.hadBlockedOrFailed;
        haltedOnUncertainty = batchResult.hadUncertainMutation;
      } else if (options.preview) {
        const plan = this.buildPreviewPlan(options.prompt, options.preview);
        finalReply = plan.reply;
        replyGeneratedBeforeRoundActions = plan.actions.length > 0;
        const batchResult = await executeActionBatch(plan.actions);
        finalRoundHadBlockedOrFailed = batchResult.hadBlockedOrFailed;
        haltedOnUncertainty = batchResult.hadUncertainMutation;
      } else if (isConnectedChatProviderSupported(options.provider)) {
        const systemPrompt = [
          `You are Foundation Founder AI Assistant for ${options.actor.name} (mode: ${options.actor.mode}).`,
          `Respond ONLY with JSON: {"reply": string, "actions": Array<ChatAction>, "done": boolean}.`,
          `Never invent or fabricate tasks, agents, projects, IDs, or counts. Run read actions with "done": false first, then summarize the exact observed results (including 0 items when lists are empty) with "done": true and "actions": [].`,
          `When action_results are returned, base your final reply strictly on those completed observations and replace any earlier unverified assumptions.`,
          `Supported action types: read, mutate, ui_navigate, ui_open_sheet, shell.`,
          `P1 is highest and P4 lowest. Report task priorities using P labels. Read and write the numeric priority field as a scheduling rank (${TASK_PRIORITIES.map((p) => p.label + "=" + p.rank).join(", ")}). Use kind "edit" and a reason for specification or priority changes. For priority-only edits omit specification fields to preserve approval.`,
          `For "finish it", "own to completion", "collaborative" or "review only", read the exact task, project and agents first. Resolve a unique target and owner or ask. Propose {type:"mutate",mutation:{kind:"taskChange",target:TASK_ID,revision:CURRENT_REVISION,body:{kind:"completion-mode",completion_mode:"finish-it"|"collaborative"|"review-only",reason:REASON}}}. Only finish-it takes agent_id in body, defaulting to the current assignee. On taskCreate use completion_mode and for finish-it coordination:{owner_id:ID}. Never mark the task done, change priority, grant permissions or bypass approvals to satisfy a completion instruction. Review-only allows advice without tools.`,
          `For a capability gap on a finish-it outcome, use a revision-bound taskChange with body {kind:"request-support",support_request:{capability:NAME,outcome:OUTCOME,acceptance_criteria:CRITERIA},reason:REASON}. Project delegates coordinate the helper. Keep the owner assigned. Inspect support_requests for escalations, pending acceptance and evidence. Requests inherit priority unless a delegate overrides it. If handoff_count or rework_count is high, suggest Finish it without automatically changing modes.`,
          `Never attempt sudo or credential extraction. Protected flows (agent add, assistance open, share open, provider login) must use ui_open_sheet.`,
        ].join("\n");
        const messages: OllamaChatMessage[] = [
          { role: "system", content: systemPrompt },
          { role: "user", content: options.prompt },
        ];

        for (let round = 1; round <= MAX_LOCAL_MODEL_ROUNDS; round++) {
          const { envelope, rawContent } = await callOllama(
            this.ollamaBaseUrl,
            options.model,
            messages,
          );
          messages.push({ role: "assistant", content: rawContent });

          finalReply = envelope.reply;
          if (envelope.actions.length === 0) {
            replyGeneratedBeforeRoundActions = false;
            finalRoundHadBlockedOrFailed = false;
            finalRoundNeedsObservationSummary = false;
            break;
          }

          replyGeneratedBeforeRoundActions = true;
          const batchResult = await executeActionBatch(envelope.actions);
          finalRoundHadBlockedOrFailed = batchResult.hadBlockedOrFailed;

          if (batchResult.hadUncertainMutation) {
            haltedOnUncertainty = true;
            finalRoundNeedsObservationSummary = true;
            break;
          }

          const mustConsumeObservations = batchResult.hadReadActions || !envelope.done;
          if (!mustConsumeObservations) {
            finalRoundNeedsObservationSummary = false;
            break;
          }

          if (round === MAX_LOCAL_MODEL_ROUNDS) {
            finalRoundNeedsObservationSummary = true;
            break;
          }

          messages.push({
            role: "user",
            content: JSON.stringify({
              type: "action_results",
              results: batchResult.observations,
            }),
          });
        }
      } else {
        throw {
          code: "prerequisite",
          message: `Provider '${options.provider}' is not supported in connected Founder AI Chat. Select a ready Local (Ollama) provider or use Preview mode.`,
          retryable: false,
        } satisfies CLIFailure;
      }

      const suppressPreExecutionReply =
        haltedOnUncertainty ||
        (replyGeneratedBeforeRoundActions &&
          (finalRoundHadBlockedOrFailed || finalRoundNeedsObservationSummary));
      const uniqueObservations = Array.from(new Set(observationSummaries));
      turn.reply =
        !suppressPreExecutionReply && finalReply.trim()
          ? finalReply
          : uniqueObservations.length > 0
            ? uniqueObservations.join("\n\n")
            : suppressPreExecutionReply
              ? haltedOnUncertainty
                ? "Execution stopped after an uncertain write. Reconcile the retained proposal in Diagnostics before retrying."
                : "Completed observed actions."
              : finalReply || "Done.";
      const settledAt = Math.floor(Date.now() / 1000);
      if (haltedOnUncertainty) {
        turn.state = "uncertain";
      } else {
        turn.state = "completed";
        turn.completedAt = settledAt;
      }
      options.conversation.updatedAt = settledAt;
      options.onUpdate(options.conversation);
      return turn;
    } catch (err) {
      const errMessage = formatErrorMessage(err, "Turn failed.");
      turn.pendingConfirmation = undefined;
      for (const act of turn.actions) {
        if (act.state === "running" || act.state === "awaiting_confirmation") {
          act.state = "failed";
          act.detail = errMessage;
        }
      }
      turn.state = "failed";
      turn.error = errMessage;
      turn.completedAt = Math.floor(Date.now() / 1000);
      options.conversation.updatedAt = turn.completedAt;
      options.onUpdate(options.conversation);
      return turn;
    }
  }

  private describeAction(action: ChatAction): string {
    if (action.type === "read" && action.query) return `Read ${action.query.kind}`;
    if (action.type === "mutate" && action.mutation) return `Mutate ${action.mutation.kind}`;
    if (action.type === "shell") return `Run shell: ${action.command ?? ""}`;
    if (action.type === "ui_navigate") return `Navigate to ${action.section ?? "workspace"}`;
    if (action.type === "ui_open_sheet") return `Open ${action.sheet ?? "sheet"}`;
    return action.type;
  }

  private async runNonMutateAction(
    action: ChatAction,
    executeRead: (query: ReadQuery) => Promise<CLIResponse>,
    preview: boolean,
    onUiEffect: (effect: { type: string; payload: Record<string, unknown> }) => void,
  ): Promise<{ ok: boolean; summary: string; count?: number; data?: JSONValue }> {
    if (action.type === "read") {
      if (!action.query || typeof action.query.kind !== "string" || !action.query.kind.trim()) {
        return { ok: false, summary: "Read query payload is missing." };
      }
      try {
        const res = await executeRead(action.query);
        const items = Array.isArray(res.data)
          ? res.data
          : asArray(asObject(res.data)?.items);
        const summary = items
          ? `Loaded ${items.length} ${action.query.kind} record(s).`
          : `Loaded ${action.query.kind}.`;
        return { ok: true, summary, count: items?.length, data: res.data };
      } catch (err) {
        return { ok: false, summary: formatErrorMessage(err, "Read query failed.") };
      }
    }
    if (action.type === "ui_navigate") {
      onUiEffect({
        type: "navigate",
        payload: { section: action.section ?? "tasks", target: action.target ?? "" },
      });
      return { ok: true, summary: `Navigated to ${action.section ?? "tasks"}.` };
    }
    if (action.type === "ui_open_sheet") {
      onUiEffect({ type: "open_sheet", payload: { sheet: action.sheet ?? "" } });
      return { ok: true, summary: `Opened ${action.sheet ?? "sheet"}.` };
    }
    if (action.type === "shell") {
      if (!action.command || !action.command.trim()) {
        return { ok: false, summary: "Shell command is missing." };
      }
      if (preview) {
        return {
          ok: true,
          summary: `Preview shell executed: \`${action.command}\` (simulated in preview mode).`,
        };
      }
      const res = await runShellBounded(action.command, action.cwd);
      return { ok: res.ok, summary: res.output.slice(0, 1200) };
    }
    if (action.type === "mutate") {
      return { ok: false, summary: "Mutation payload is missing." };
    }
    return { ok: true, summary: `Completed ${action.type}` };
  }

  private buildPreviewPlan(prompt: string, preview: boolean): { actions: ChatAction[]; reply: string } {
    if (!preview) {
      throw {
        code: "prerequisite",
        message: "Preview planning is available only in Preview mode.",
        retryable: false,
      } satisfies CLIFailure;
    }

    const lower = prompt.toLowerCase();

    if (/\b(rm |delete|reset|restart|archive|git reset|force push)\b/.test(lower)) {
      const isFile = lower.includes("file") || lower.includes("rm ");
      return {
        actions: [
          {
            type: "read",
            summary: "Inspect current tasks & files before destructive action",
            query: { kind: isFile ? "files" : "tasks", limit: 20 },
          },
          isFile
            ? {
                type: "shell",
                summary: "Remove temporary preview artifact",
                command: "rm -rf /tmp/foundation-preview-scratch",
                cwd: path.join(os.homedir(), "workspace"),
              }
            : {
                type: "mutate",
                summary: "Reset Atlas credit usage counter",
                mutation: {
                  kind: "usageReset",
                  target: "agent_22222222222222222222222222222222",
                  body: { reason: "Founder requested counter reset from AI Chat" },
                },
              },
        ],
        reply:
          "Processed your request for @{Atlas} and @project_44444444444444444444444444444444. Review the action cards above for confirmation status and exact `ui_...` operation IDs.",
      };
    }

    if (/\b(add agent|sign in|login|vnc|terminal|share)\b/.test(lower)) {
      return {
        actions: [
          {
            type: "ui_open_sheet",
            summary: "Open native protected flow sheet",
            sheet: lower.includes("add agent") ? "agent_add" : "providers",
          },
        ],
        reply:
          "Protected human-only flows (`agent add`, `assistance open`, `share open`, `provider login`) never pass credentials through model context. I opened the dedicated native sheet so you can complete it safely.",
      };
    }

    if (/\b(credit|usage|cost|token)\b/.test(lower)) {
      return {
        actions: [
          {
            type: "read",
            summary: "Query credit usage across agents",
            query: { kind: "usageQuery", start: "2026-12-01", end: "2026-12-31" },
          },
          {
            type: "ui_navigate",
            summary: "Open Credit usage explorer",
            section: "usage",
          },
        ],
        reply:
          "Checked current period credit usage across @{Atlas} (`2.40 credits`, Copilot) and @{Ember} (`0.20 credits`, Codex), and opened **Credit usage** for full ledger inspection.",
      };
    }

    if (/\b(create task|new task)\b/.test(lower)) {
      const label = lower.match(/\bp[1-4]\b/)?.[0].toUpperCase();
      const rank = TASK_PRIORITIES.find((p) => p.label === label)?.rank ?? DEFAULT_TASK_PRIORITY_RANK;
      return {
        actions: [
          {
            type: "mutate",
            summary: "Create reversible task in Fieldwork",
            mutation: {
              kind: "taskCreate",
              body: {
                title: prompt.replace(/create task[:\s]*/i, "").trim() || "Follow-up task from AI Chat",
                project_id: "project_44444444444444444444444444444444",
                assignee_id: "agent_22222222222222222222222222222222",
                status: "todo",
                priority: rank,
                description: "Created from Founder AI Chat.",
              },
            },
          },
        ],
        reply:
          "Created the new task under @project_44444444444444444444444444444444 and assigned it to @{Atlas}. Because task creation is reversible, it executed automatically with a recorded `ui_...` proposal.",
      };
    }

    return {
      actions: [
        {
          type: "read",
          summary: "Check awaiting-verification tasks",
          query: { kind: "tasks", status: "completed", limit: 20 },
        },
        {
          type: "read",
          summary: "Check active agents",
          query: { kind: "agents" },
        },
      ],
      reply:
        "Here is the current workspace summary:\n\n- **Awaiting verification:** @task_55555555555555555555555555555555 (*Polish the onboarding flow*, assigned to @{Atlas} in @project_44444444444444444444444444444444)\n- **In progress:** @task_66666666666666666666666666666666 (*Clarify the review checklist*, assigned to @{Ember})\n- **Tip:** Ask me to *create a task*, *check credit usage*, or try a destructive command like *delete temp files* to see the Founder confirmation card in action.",
    };
  }
}
