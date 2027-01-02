import type {
  ChatConversation,
  ChatProviderId,
  ChatProviderOption,
  CLIResponse,
  ConnectionSettings,
  ConnectionSnapshot,
  DiagnosticsSnapshotRecord,
  JSONValue,
  Mutation,
  ObservationEvent,
  ProposalRecord,
  ReadQuery,
} from "@shared/types";
import { formatErrorMessage } from "@shared/types";
import type { SavedTaskFilter } from "@shared/navigation";

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly retryable: boolean;
  public readonly snapshot?: ConnectionSnapshot;

  constructor(
    message: string,
    opts: {
      status?: number;
      code?: string;
      retryable?: boolean;
      snapshot?: ConnectionSnapshot;
    } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.status = opts.status ?? 500;
    this.code = opts.code ?? "internal";
    this.retryable = opts.retryable ?? false;
    this.snapshot = opts.snapshot;
  }
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const fallbackCode =
    res.status === 403
      ? "permission-denied"
      : res.status === 404
        ? "not-found"
        : res.status === 409
          ? "conflict"
          : res.status === 400
            ? "invalid"
            : "internal";
  let data: (T & { ok?: boolean; error?: unknown; snapshot?: ConnectionSnapshot }) | undefined;
  let rawText = "";
  if (typeof res.text === "function") {
    try {
      rawText = (await res.text()).trim();
      if (rawText) {
        data = JSON.parse(rawText) as T & {
          ok?: boolean;
          error?: unknown;
          snapshot?: ConnectionSnapshot;
        };
      }
    } catch {
      // Non-JSON body; handled below via rawText
    }
  } else if (typeof res.json === "function") {
    try {
      data = (await res.json()) as T & {
        ok?: boolean;
        error?: unknown;
        snapshot?: ConnectionSnapshot;
      };
    } catch {
      // Unreadable JSON body
    }
  }
  if (!res.ok) {
    const fallback = rawText || `HTTP ${res.status}`;
    const msg = formatErrorMessage(data?.error ?? data, fallback);
    const errObj =
      data?.error && typeof data.error === "object"
        ? (data.error as { code?: unknown; retryable?: unknown })
        : undefined;
    const errCode = typeof errObj?.code === "string" ? errObj.code : undefined;
    const errRetryable =
      typeof errObj?.retryable === "boolean" ? errObj.retryable : res.status >= 500;
    throw new ApiError(msg, {
      status: res.status,
      code: errCode ?? fallbackCode,
      retryable: errRetryable,
      snapshot: data?.snapshot,
    });
  }
  if (data === undefined) {
    throw new ApiError(`Invalid JSON response (HTTP ${res.status}).`, {
      status: res.status,
      retryable: false,
    });
  }
  return data;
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
    items: DiagnosticsSnapshotRecord[];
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
  | { type: "proposals_updated" }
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
