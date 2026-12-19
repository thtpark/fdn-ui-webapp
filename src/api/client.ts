import type {
  ChatConversation,
  ChatProviderId,
  ChatProviderOption,
  CLIResponse,
  ConnectionSettings,
  ConnectionSnapshot,
  JSONValue,
  Mutation,
  ObservationEvent,
  ProposalRecord,
  ReadQuery,
} from "@shared/types";
import { isOutcomeUnknown } from "@shared/types";
import type { SavedTaskFilter } from "@shared/navigation";

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly proposal?: ProposalRecord;
  public readonly snapshot?: ConnectionSnapshot;
  public readonly outcomeUnknown: boolean;

  constructor(params: {
    message: string;
    status: number;
    code: string;
    retryable: boolean;
    proposal?: ProposalRecord;
    snapshot?: ConnectionSnapshot;
    outcomeUnknown: boolean;
  }) {
    super(params.message);
    this.name = "ApiError";
    this.status = params.status;
    this.code = params.code;
    this.retryable = params.retryable;
    this.proposal = params.proposal;
    this.snapshot = params.snapshot;
    this.outcomeUnknown = params.outcomeUnknown;
  }
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ApiError({
      message: msg || "Network request failed before a response was received.",
      status: 0,
      code: "transport",
      retryable: true,
      outcomeUnknown: true,
    });
  }

  let data:
    | (T & {
        ok?: boolean;
        error?: { code?: string; message?: string; retryable?: boolean };
        proposal?: ProposalRecord;
        snapshot?: ConnectionSnapshot;
      })
    | undefined;
  try {
    data = (await res.json()) as typeof data;
  } catch {
    if (!res.ok) {
      throw new ApiError({
        message: `HTTP ${res.status}`,
        status: res.status,
        code: "unavailable",
        retryable: res.status >= 500 || res.status === 408 || res.status === 429,
        outcomeUnknown: true,
      });
    }
    throw new ApiError({
      message: "Received an invalid JSON response from the local Foundation bridge.",
      status: res.status,
      code: "incompatible",
      retryable: false,
      outcomeUnknown: true,
    });
  }

  if (!res.ok) {
    const code =
      typeof data?.error?.code === "string" && data.error.code ? data.error.code : "unavailable";
    const msg = data?.error?.message ?? `HTTP ${res.status}`;
    const retryable = data?.error?.retryable === true;
    const proposal = data?.proposal;
    const outcomeUnknown =
      proposal?.state === "uncertain" ||
      proposal?.state === "sending" ||
      isOutcomeUnknown({ code, message: msg, retryable });
    throw new ApiError({
      message: msg,
      status: res.status,
      code,
      retryable,
      proposal,
      snapshot: data?.snapshot,
      outcomeUnknown,
    });
  }
  return data as T;
}

export const api = {
  getConnection(): Promise<{ ok: boolean; snapshot: ConnectionSnapshot }> {
    return apiFetch("/api/connection");
  },

  discoverCli(): Promise<{
    ok: boolean;
    candidates: Array<{ executable: string; configuration: string; source: string }>;
    recommended: { executable: string; configuration: string; source: string } | null;
  }> {
    return apiFetch("/api/discover-cli");
  },

  connect(params: {
    preview?: boolean;
    settings?: ConnectionSettings;
  }): Promise<{ ok: boolean; snapshot: ConnectionSnapshot }> {
    return apiFetch("/api/connect", {
      method: "POST",
      body: JSON.stringify(params),
    });
  },

  disconnect(): Promise<{ ok: boolean; snapshot: ConnectionSnapshot }> {
    return apiFetch("/api/disconnect", { method: "POST" });
  },

  query(query: ReadQuery): Promise<{ ok: boolean; response: CLIResponse }> {
    return apiFetch("/api/query", {
      method: "POST",
      body: JSON.stringify(query),
    });
  },

  setSubscriptions(queries: ReadQuery[]): Promise<{ ok: boolean }> {
    return apiFetch("/api/subscriptions", {
      method: "POST",
      body: JSON.stringify({ queries }),
    });
  },

  mutate(params: {
    mutation: Mutation;
    operationId?: string;
    draftKey?: string;
  }): Promise<{
    ok: boolean;
    response: CLIResponse;
    proposal: ProposalRecord;
    snapshot: ConnectionSnapshot;
  }> {
    return apiFetch("/api/mutate", {
      method: "POST",
      body: JSON.stringify(params),
    });
  },

  listProposals(): Promise<{ ok: boolean; items: ProposalRecord[] }> {
    return apiFetch("/api/proposals");
  },

  listDiagnosticsCache(): Promise<{
    ok: boolean;
    items: Array<{ agent_id: string; saved_at: number; snapshot: JSONValue }>;
  }> {
    return apiFetch("/api/diagnostics-cache");
  },

  getDraft(key: string): Promise<{ ok: boolean; draft: JSONValue | null }> {
    return apiFetch(`/api/drafts?key=${encodeURIComponent(key)}`);
  },

  saveDraft(key: string, value: JSONValue): Promise<{ ok: boolean }> {
    return apiFetch("/api/drafts", {
      method: "PUT",
      body: JSON.stringify({ key, value }),
    });
  },

  deleteDraft(key: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/drafts?key=${encodeURIComponent(key)}`, {
      method: "DELETE",
    });
  },

  listSavedFilters(): Promise<{ ok: boolean; items: SavedTaskFilter[] }> {
    return apiFetch("/api/saved-filters");
  },

  saveFilters(items: SavedTaskFilter[]): Promise<{ ok: boolean; items: SavedTaskFilter[] }> {
    return apiFetch("/api/saved-filters", {
      method: "PUT",
      body: JSON.stringify({ items }),
    });
  },

  listChatProviders(): Promise<{ ok: boolean; providers: ChatProviderOption[] }> {
    return apiFetch("/api/chat/providers");
  },

  listChats(): Promise<{ ok: boolean; items: ChatConversation[] }> {
    return apiFetch("/api/chat/conversations");
  },

  createChat(params?: {
    provider?: ChatProviderId;
    model?: string;
  }): Promise<{ ok: boolean; conversation: ChatConversation }> {
    return apiFetch("/api/chat/conversations", {
      method: "POST",
      body: JSON.stringify(params ?? {}),
    });
  },

  deleteChat(id: string): Promise<{ ok: boolean }> {
    return apiFetch(`/api/chat/conversations/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  sendChatPrompt(params: {
    conversationId: string;
    prompt: string;
    provider: ChatProviderId;
    model: string;
  }): Promise<{ ok: boolean; conversation: ChatConversation }> {
    return apiFetch("/api/chat/send", {
      method: "POST",
      body: JSON.stringify(params),
    });
  },

  confirmChatAction(confirmationId: string, approved: boolean): Promise<{ ok: boolean }> {
    return apiFetch("/api/chat/confirm", {
      method: "POST",
      body: JSON.stringify({ confirmationId, approved }),
    });
  },

  openTerminal(title: string, args: string[]): Promise<{
    ok: boolean;
    session: { id: string; title: string; active: boolean; vncUrl?: string };
  }> {
    return apiFetch("/api/terminal/open", {
      method: "POST",
      body: JSON.stringify({ title, args }),
    });
  },

  closeTerminal(id: string): Promise<{ ok: boolean }> {
    return apiFetch("/api/terminal/close", {
      method: "POST",
      body: JSON.stringify({ id }),
    });
  },
};

export type ServerWsMessage =
  | { type: "connection_snapshot"; snapshot: ConnectionSnapshot }
  | { type: "observation"; event: ObservationEvent }
  | { type: "chat_update"; conversation: ChatConversation }
  | { type: "chat_ui_effect"; effect: { type: string; payload: Record<string, unknown> } };

export function connectEventSocket(
  onMessage: (msg: ServerWsMessage) => void,
  onReconnect?: () => void,
): () => void {
  if (typeof window === "undefined" || typeof WebSocket === "undefined") {
    return () => {};
  }
  let closed = false;
  let hasConnectedOnce = false;
  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const open = () => {
    if (closed) return;
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url = `${protocol}//${window.location.host}/ws`;
    ws = new WebSocket(url);
    ws.onopen = () => {
      if (hasConnectedOnce) {
        onReconnect?.();
      }
      hasConnectedOnce = true;
    };
    ws.onmessage = (ev) => {
      try {
        onMessage(JSON.parse(String(ev.data)) as ServerWsMessage);
      } catch {
        // Ignore malformed frame
      }
    };
    ws.onclose = () => {
      if (!closed) {
        retryTimer = setTimeout(open, 2000);
      }
    };
  };

  open();
  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    ws?.close();
  };
}
