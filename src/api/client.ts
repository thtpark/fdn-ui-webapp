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
import type { SavedTaskFilter } from "@shared/navigation";

export class ApiError extends Error {
  public readonly code: string;
  public readonly status: number;
  public readonly retryable: boolean;

  constructor(
    message: string,
    opts: { code?: string; status?: number; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.code = opts.code ?? "internal";
    this.status = opts.status ?? 500;
    this.retryable = opts.retryable ?? false;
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
  const data = (await res.json()) as T & {
    ok?: boolean;
    error?: { code?: string; message?: string; retryable?: boolean };
  };
  if (!res.ok) {
    const msg = data?.error?.message ?? `HTTP ${res.status}`;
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
    throw new ApiError(msg, {
      code: data?.error?.code ?? fallbackCode,
      status: res.status,
      retryable: data?.error?.retryable ?? false,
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
