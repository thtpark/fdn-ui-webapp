import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type {
  AnnouncementRequest,
  ChatConversation,
  ChatProviderId,
  ChatProviderOption,
  ConnectionSettings,
  ConnectionSnapshot,
  EditorRequest,
  HumanHelpRequest,
  JSONObject,
  JSONValue,
  Mutation,
  ProposalRecord,
  ProtectedTerminalRequest,
  ReadQuery,
  ResourceState,
} from "@shared/types";
import { asNumber, asString, extractItems } from "@shared/types";
import { queryKey } from "@shared/commands";
import {
  DEFAULT_TASK_FILTERS,
  type SavedTaskFilter,
  type TaskFilters,
  type WorkspaceRoute,
  type WorkspaceSection,
} from "@shared/navigation";
import { parseEntityId, type EntityReference } from "@shared/entityReference";
import { resolveEntityTitleFromCache } from "@shared/previewData";
import {
  canActorInspectTargetSharingSessions,
  isAuthorizationClearedFailure,
} from "@shared/sharing";
import { api, ApiError, connectEventSocket } from "../api/client";

declare global {
  interface Window {
    foundationDesktop?: {
      isElectron: true;
      platform: string;
      pickFile(options?: {
        title?: string;
        filters?: Array<{ name: string; extensions: string[] }>;
      }): Promise<string | null>;
      saveFile(options?: {
        title?: string;
        defaultPath?: string;
        contentBase64?: string;
      }): Promise<string | null>;
      onMenuAction(
        callback: (event: { action: string; payload?: Record<string, unknown> }) => void,
      ): () => void;
    };
  }
}

export interface AppContextValue {
  snapshot: ConnectionSnapshot;
  connecting: boolean;
  writing: boolean;
  connectionError: string | null;
  notice: string | null;
  setNotice: (msg: string | null) => void;
  theme: "light" | "dark";
  toggleTheme: () => void;

  // Navigation
  section: WorkspaceSection;
  navigate: (section: WorkspaceSection, opts?: Partial<WorkspaceRoute>) => void;
  canGoBack: boolean;
  goBack: () => void;
  selectedTaskId: string | undefined;
  setSelectedTaskId: (id: string | undefined) => void;
  selectedRoomId: string | undefined;
  setSelectedRoomId: (id: string | undefined) => void;
  selectedChatId: string | undefined;
  setSelectedChatId: (id: string | undefined) => void;
  selectedAgentId: string | undefined;
  setSelectedAgentId: (id: string | undefined) => void;
  selectedProjectId: string | undefined;
  setSelectedProjectId: (id: string | undefined) => void;
  selectedFileId: string | undefined;
  setSelectedFileId: (id: string | undefined) => void;
  selectedReference: EntityReference | null;
  openEntityReference: (ref: EntityReference) => void;
  taskTab: "focus" | "board" | "list";
  setTaskTab: (tab: "focus" | "board" | "list") => void;
  taskFilters: TaskFilters;
  setTaskFilters: React.Dispatch<React.SetStateAction<TaskFilters>>;
  savedFilters: SavedTaskFilter[];
  saveTaskFilter: (name: string, filters: TaskFilters) => Promise<void>;
  deleteTaskFilter: (id: string) => Promise<void>;
  roomFilter: "all" | "direct" | "group" | "project";
  setRoomFilter: (f: "all" | "direct" | "group" | "project") => void;
  usageAgentId: string;
  setUsageAgentId: (id: string) => void;
  diagnosticsAgentId: string;
  setDiagnosticsAgentId: (id: string) => void;
  assistanceAgentId: string;
  setAssistanceAgentId: (id: string) => void;
  reconnectVersion: number;

  // Connection & Resources
  connect: (opts: { preview?: boolean; settings?: ConnectionSettings }) => Promise<void>;
  disconnect: () => Promise<void>;
  getResource: (query: ReadQuery) => ResourceState;
  loadResource: (query: ReadQuery) => Promise<ResourceState>;
  refreshCore: () => Promise<void>;
  executeMutation: (
    mutation: Mutation,
    opts?: { operationId?: string; draftKey?: string; refreshQueries?: ReadQuery[] },
  ) => Promise<{ ok: boolean; error?: string; operationId?: string; result?: JSONValue }>;
  acknowledgeRoomRead: (roomId: string, upToMessageId?: string) => Promise<void>;
  proposals: ProposalRecord[];
  refreshProposals: () => Promise<void>;

  // Convenience caches
  agents: JSONObject[];
  projects: JSONObject[];
  rooms: JSONObject[];
  files: JSONObject[];
  publications: JSONObject[];
  totalUnreadMessages: number;
  manualAvailable: boolean;
  isFounder: boolean;
  resolveEntityLabel: (id: string) => string;
  resolveAgentByName: (name: string) => EntityReference | null;

  // Founder AI Chat
  chatProviders: ChatProviderOption[];
  refreshChatProviders: () => Promise<void>;
  chats: ChatConversation[];
  createChat: (provider?: ChatProviderId, model?: string) => Promise<ChatConversation | null>;
  deleteChat: (id: string) => Promise<void>;
  sendChatPrompt: (
    conversationId: string,
    prompt: string,
    provider: ChatProviderId,
    model: string,
  ) => Promise<void>;
  confirmChatAction: (confirmationId: string, approved: boolean) => Promise<void>;

  // Modals / Sheets
  editorRequest: EditorRequest | null;
  openEditor: (req: Omit<EditorRequest, "id">) => void;
  closeEditor: () => void;
  announcementRequest: AnnouncementRequest | null;
  openAnnouncement: (req: Omit<AnnouncementRequest, "id">) => void;
  closeAnnouncement: () => void;
  showAgentAddition: boolean;
  setShowAgentAddition: (open: boolean) => void;
  humanHelpRequest: HumanHelpRequest | null;
  openHumanHelp: (req: Omit<HumanHelpRequest, "id">) => void;
  closeHumanHelp: () => void;
  terminalRequest: ProtectedTerminalRequest | null;
  openProtectedTerminal: (req: Omit<ProtectedTerminalRequest, "id">) => void;
  closeProtectedTerminal: () => void;
}

const EMPTY_RESOURCE: ResourceState = { loading: false, warnings: [] };

function shouldClearValueOnFailure(kind: ReadQuery["kind"] | undefined, code?: string): boolean {
  return (
    isAuthorizationClearedFailure(code) ||
    kind === "sharing" ||
    kind === "sharingSessions"
  );
}

function failureCodeFromError(err: unknown): string | undefined {
  if (err instanceof ApiError) {
    if (err.code) return err.code;
    if (err.status === 403) return "permission-denied";
    if (err.status === 404) return "not-found";
  }
  return undefined;
}

const AppContext = createContext<AppContextValue | null>(null);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [snapshot, setSnapshot] = useState<ConnectionSnapshot>({
    connected: false,
    preview: false,
    settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
    availableCommands: [],
    unresolvedCount: 0,
  });
  const [connecting, setConnecting] = useState(false);
  const [writing, setWriting] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [theme, setTheme] = useState<"light" | "dark">(() => {
    try {
      const saved = typeof window !== "undefined" ? window.localStorage?.getItem("foundation_theme") : null;
      if (saved === "light" || saved === "dark") return saved;
    } catch {
      // Ignore unavailable storage
    }
    return typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      window.localStorage?.setItem("foundation_theme", theme);
    } catch {
      // Ignore unavailable storage
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === "dark" ? "light" : "dark"));
  }, []);

  // Navigation state
  const [section, setSection] = useState<WorkspaceSection>("connection");
  const [history, setHistory] = useState<WorkspaceRoute[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | undefined>();
  const [selectedRoomId, setSelectedRoomId] = useState<string | undefined>();
  const [selectedChatId, setSelectedChatId] = useState<string | undefined>();
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>();
  const [selectedProjectId, setSelectedProjectId] = useState<string | undefined>();
  const [selectedFileId, setSelectedFileId] = useState<string | undefined>();
  const [selectedReference, setSelectedReference] = useState<EntityReference | null>(null);
  const [taskTab, setTaskTab] = useState<"focus" | "board" | "list">("focus");
  const [taskFilters, setTaskFilters] = useState<TaskFilters>(DEFAULT_TASK_FILTERS);
  const [savedFilters, setSavedFilters] = useState<SavedTaskFilter[]>([]);
  const [roomFilter, setRoomFilter] = useState<"all" | "direct" | "group" | "project">("all");
  const [usageAgentId, setUsageAgentId] = useState<string>("");
  const [diagnosticsAgentId, setDiagnosticsAgentId] = useState<string>("");
  const [assistanceAgentId, setAssistanceAgentId] = useState<string>("");
  const [reconnectVersion, setReconnectVersion] = useState(0);

  // Resources & Proposals
  const [resources, setResources] = useState<Record<string, ResourceState>>({});
  const [proposals, setProposals] = useState<ProposalRecord[]>([]);
  const requestSeqRef = useRef<Record<string, number>>({});
  const connectionEpochRef = useRef(0);
  const observerLiveRef = useRef<boolean | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const assistanceAgentIdRef = useRef(assistanceAgentId);
  assistanceAgentIdRef.current = assistanceAgentId;

  // Founder Chat
  const [chatProviders, setChatProviders] = useState<ChatProviderOption[]>([]);
  const [chats, setChats] = useState<ChatConversation[]>([]);

  // Modals / Sheets
  const [editorRequest, setEditorRequest] = useState<EditorRequest | null>(null);
  const [announcementRequest, setAnnouncementRequest] = useState<AnnouncementRequest | null>(null);
  const [showAgentAddition, setShowAgentAddition] = useState(false);
  const [humanHelpRequest, setHumanHelpRequest] = useState<HumanHelpRequest | null>(null);
  const [terminalRequest, setTerminalRequest] = useState<ProtectedTerminalRequest | null>(null);

  const currentRouteRef = useRef<WorkspaceRoute>({ section });
  currentRouteRef.current = {
    section,
    taskId: selectedTaskId,
    roomId: selectedRoomId,
    chatId: selectedChatId,
    agentId: selectedAgentId,
    projectId: selectedProjectId,
    fileId: selectedFileId,
    referenceId: selectedReference?.id,
    diagnosticsAgentId,
    usageAgentId,
    taskTab,
    roomFilter,
  };

  const navigate = useCallback((nextSection: WorkspaceSection, opts?: Partial<WorkspaceRoute>) => {
    setHistory((prev) => [...prev.slice(-30), currentRouteRef.current]);
    setSection(nextSection);
    if (opts?.taskId !== undefined) setSelectedTaskId(opts.taskId);
    if (opts?.roomId !== undefined) setSelectedRoomId(opts.roomId);
    if (opts?.chatId !== undefined) setSelectedChatId(opts.chatId);
    if (opts?.agentId !== undefined) setSelectedAgentId(opts.agentId);
    if (opts?.projectId !== undefined) setSelectedProjectId(opts.projectId);
    if (opts?.fileId !== undefined) setSelectedFileId(opts.fileId);
    if (opts?.taskTab !== undefined) setTaskTab(opts.taskTab);
    if (opts?.roomFilter !== undefined) setRoomFilter(opts.roomFilter);
    if (opts?.usageAgentId !== undefined) setUsageAgentId(opts.usageAgentId);
    if (opts?.diagnosticsAgentId !== undefined) setDiagnosticsAgentId(opts.diagnosticsAgentId);
  }, []);

  const goBack = useCallback(() => {
    setHistory((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setSection(last.section);
      setSelectedTaskId(last.taskId);
      setSelectedRoomId(last.roomId);
      setSelectedChatId(last.chatId);
      setSelectedAgentId(last.agentId);
      setSelectedProjectId(last.projectId);
      setSelectedFileId(last.fileId);
      if (last.taskTab) setTaskTab(last.taskTab);
      if (last.roomFilter) setRoomFilter(last.roomFilter);
      if (last.usageAgentId !== undefined) setUsageAgentId(last.usageAgentId);
      if (last.diagnosticsAgentId !== undefined) setDiagnosticsAgentId(last.diagnosticsAgentId);
      if (last.referenceId) setSelectedReference(parseEntityId(last.referenceId));
      return prev.slice(0, -1);
    });
  }, []);

  const getResource = useCallback(
    (q: ReadQuery): ResourceState => resources[queryKey(q)] ?? EMPTY_RESOURCE,
    [resources],
  );

  const loadResource = useCallback(async (q: ReadQuery): Promise<ResourceState> => {
    const key = queryKey(q);
    const epoch = connectionEpochRef.current;
    const seq = (requestSeqRef.current[key] ?? 0) + 1;
    requestSeqRef.current[key] = seq;

    setResources((prev) => ({
      ...prev,
      [key]: {
        ...(prev[key] ?? EMPTY_RESOURCE),
        loading: true,
        failure: undefined,
        failureCode: undefined,
      },
    }));
    try {
      const { response } = await api.query(q);
      const next: ResourceState = {
        loading: false,
        loadedAt: Date.now(),
        value: response.data,
        failure: undefined,
        failureCode: undefined,
        warnings: response.warnings ?? [],
      };
      if (connectionEpochRef.current !== epoch || requestSeqRef.current[key] !== seq) {
        return next;
      }
      setResources((prev) => ({ ...prev, [key]: next }));
      return next;
    } catch (err) {
      const failure = err instanceof Error ? err.message : String(err);
      const failureCode = failureCodeFromError(err);
      const clearValue = shouldClearValueOnFailure(q.kind, failureCode);
      let nextState: ResourceState = {
        loading: false,
        failure,
        failureCode,
        warnings: [],
      };
      if (connectionEpochRef.current !== epoch || requestSeqRef.current[key] !== seq) {
        return nextState;
      }
      setResources((prev) => {
        nextState = {
          loading: false,
          value: clearValue ? undefined : prev[key]?.value,
          loadedAt: clearValue ? undefined : prev[key]?.loadedAt,
          failure,
          failureCode,
          warnings: [],
        };
        return { ...prev, [key]: nextState };
      });
      return nextState;
    }
  }, []);

  const refreshProposals = useCallback(async () => {
    try {
      const res = await api.listProposals();
      setProposals(res.items);
    } catch {
      // Ignore
    }
  }, []);

  const refreshChatProviders = useCallback(async () => {
    try {
      const res = await api.listChatProviders();
      setChatProviders(res.providers);
    } catch {
      // Ignore
    }
  }, []);

  const activeSubscriptions = useMemo<ReadQuery[]>(() => {
    const list: ReadQuery[] = [
      { kind: "status" },
      { kind: "agents" },
      { kind: "projects" },
      { kind: "rooms" },
      { kind: "tasks", limit: 200 },
      { kind: "taskSummary" },
      { kind: "mentions" },
      { kind: "files" },
      { kind: "publications" },
      { kind: "work" },
      { kind: "inbox", limit: 50 },
    ];
    if (selectedRoomId) {
      list.push({ kind: "room", id: selectedRoomId });
      list.push({ kind: "roomMessages", id: selectedRoomId });
    }
    if (selectedTaskId) {
      list.push({ kind: "task", id: selectedTaskId });
      list.push({ kind: "discussion", id: selectedTaskId });
      list.push({ kind: "runs", id: selectedTaskId });
    }
    if (selectedAgentId) {
      list.push({ kind: "agent", id: selectedAgentId });
    }
    if (selectedProjectId) {
      list.push({ kind: "project", id: selectedProjectId });
    }
    if (selectedFileId) {
      list.push({ kind: "file", id: selectedFileId });
    }
    if (section === "sessions") {
      list.push({ kind: "grants" });
      list.push({ kind: "sessions" });
      if (assistanceAgentId) {
        list.push({ kind: "agent", id: assistanceAgentId });
        list.push({ kind: "sharing", id: assistanceAgentId });
        if (canActorInspectTargetSharingSessions(snapshot.actor, assistanceAgentId)) {
          list.push({ kind: "sharingSessions", id: assistanceAgentId });
        }
      }
    }
    const dedup = new Map<string, ReadQuery>();
    for (const q of list) {
      dedup.set(queryKey(q), q);
    }
    return Array.from(dedup.values());
  }, [
    selectedRoomId,
    selectedTaskId,
    selectedAgentId,
    selectedProjectId,
    selectedFileId,
    section,
    assistanceAgentId,
    snapshot.actor,
  ]);

  const activeSubscriptionsRef = useRef<ReadQuery[]>(activeSubscriptions);
  activeSubscriptionsRef.current = activeSubscriptions;

  const refreshActiveWorkspace = useCallback(() => {
    void api.setSubscriptions(activeSubscriptionsRef.current).catch(() => {});
    void loadResource({ kind: "agents" });
    void loadResource({ kind: "rooms" });
    const roomId = currentRouteRef.current.roomId;
    if (roomId) {
      void loadResource({ kind: "room", id: roomId });
      void loadResource({ kind: "roomMessages", id: roomId });
    }
    if (currentRouteRef.current.section === "sessions") {
      void loadResource({ kind: "grants" });
      void loadResource({ kind: "sessions" });
      const targetId = assistanceAgentIdRef.current;
      if (targetId) {
        void loadResource({ kind: "agent", id: targetId });
        void loadResource({ kind: "sharing", id: targetId });
        if (canActorInspectTargetSharingSessions(snapshotRef.current.actor, targetId)) {
          void loadResource({ kind: "sharingSessions", id: targetId });
        }
      }
    }
  }, [loadResource]);

  const refreshCore = useCallback(async () => {
    const coreQueries: ReadQuery[] = [
      { kind: "agents" },
      { kind: "projects" },
      { kind: "rooms" },
      { kind: "tasks", limit: 200 },
      { kind: "taskSummary" },
      { kind: "mentions" },
      { kind: "files" },
      { kind: "publications" },
      { kind: "work" },
      { kind: "inbox", limit: 50 },
    ];
    await Promise.all(coreQueries.map((q) => loadResource(q)));
    void api.setSubscriptions(activeSubscriptionsRef.current).catch(() => {});
    await refreshProposals();
  }, [loadResource, refreshProposals]);

  // Keep CLI observer subscriptions synced with the active workspace & selection
  useEffect(() => {
    if (!snapshot.connected) return;
    void api.setSubscriptions(activeSubscriptions).catch(() => {});
  }, [snapshot.connected, activeSubscriptions]);

  const acknowledgeRoomRead = useCallback(
    async (roomId: string, upToMessageId?: string) => {
      if (!snapshot.connected || !roomId) return;
      try {
        const body: JSONObject = upToMessageId ? { up_to_message_id: upToMessageId } : {};
        await api.mutate({
          mutation: { kind: "roomRead", target: roomId, body },
        });
        await Promise.all([
          loadResource({ kind: "rooms" }),
          loadResource({ kind: "room", id: roomId }),
          loadResource({ kind: "roomMessages", id: roomId }),
        ]);
      } catch {
        // Leave explicit notice untouched for background read receipts
      }
    },
    [snapshot.connected, loadResource],
  );

  const connect = useCallback(
    async (opts: { preview?: boolean; settings?: ConnectionSettings }) => {
      setConnecting(true);
      setConnectionError(null);
      try {
        const res = await api.connect(opts);
        connectionEpochRef.current += 1;
        requestSeqRef.current = {};
        observerLiveRef.current = null;
        setSnapshot(res.snapshot);
        setResources({});
        setAssistanceAgentId("");
        setSection("tasks");
        await refreshCore();
        const [filtersRes, chatsRes, providersRes] = await Promise.all([
          api.listSavedFilters().catch(() => ({ items: [] })),
          api.listChats().catch(() => ({ items: [] })),
          api.listChatProviders().catch(() => ({ providers: [] })),
        ]);
        setSavedFilters(filtersRes.items);
        setChats(chatsRes.items);
        setChatProviders(providersRes.providers);
      } catch (err) {
        setConnectionError(err instanceof Error ? err.message : String(err));
      } finally {
        setConnecting(false);
      }
    },
    [refreshCore],
  );

  const disconnect = useCallback(async () => {
    if (writing) return;
    const res = await api.disconnect();
    connectionEpochRef.current += 1;
    requestSeqRef.current = {};
    observerLiveRef.current = null;
    setSnapshot(res.snapshot);
    setResources({});
    setAssistanceAgentId("");
    setProposals([]);
    setChats([]);
    setSection("connection");
  }, [writing]);

  const executeMutation = useCallback(
    async (
      mutation: Mutation,
      opts?: { operationId?: string; draftKey?: string; refreshQueries?: ReadQuery[] },
    ): Promise<{ ok: boolean; error?: string; operationId?: string; result?: JSONValue }> => {
      setWriting(true);
      try {
        const res = await api.mutate({
          mutation,
          operationId: opts?.operationId,
          draftKey: opts?.draftKey,
        });
        setSnapshot(res.snapshot);
        await refreshProposals();
        if (opts?.refreshQueries) {
          await Promise.all(opts.refreshQueries.map((q) => loadResource(q)));
        }
        await Promise.all([
          loadResource({ kind: "agents" }),
          loadResource({ kind: "rooms" }),
          loadResource({ kind: "tasks", limit: 200 }),
          loadResource({ kind: "taskSummary" }),
        ]);
        return { ok: true, operationId: res.proposal.id, result: res.proposal.result };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setNotice(msg);
        await refreshProposals();
        return { ok: false, error: msg };
      } finally {
        setWriting(false);
      }
    },
    [loadResource, refreshProposals],
  );

  const saveTaskFilter = useCallback(
    async (name: string, filters: TaskFilters) => {
      const next = [
        ...savedFilters.filter((f) => f.name.toLowerCase() !== name.toLowerCase()),
        { id: `filter_${Date.now()}`, name, filters },
      ];
      setSavedFilters(next);
      await api.saveFilters(next);
    },
    [savedFilters],
  );

  const deleteTaskFilter = useCallback(
    async (id: string) => {
      const next = savedFilters.filter((f) => f.id !== id);
      setSavedFilters(next);
      await api.saveFilters(next);
    },
    [savedFilters],
  );

  const openEntityReference = useCallback(
    (ref: EntityReference) => {
      if (!snapshot.connected) {
        setNotice("Connect to Foundation to open the linked record.");
        navigate("connection");
        return;
      }
      switch (ref.kind) {
        case "task":
          navigate("tasks", { taskId: ref.id, taskTab: "list" });
          break;
        case "agent":
          navigate("agents", { agentId: ref.id });
          break;
        case "project":
          navigate("projects", { projectId: ref.id });
          break;
        case "room":
          navigate("messages", { roomId: ref.id });
          break;
        case "file":
          navigate("files", { fileId: ref.id });
          break;
        case "note":
          navigate("notes");
          break;
        default:
          setSelectedReference(ref);
          navigate("reference", { referenceId: ref.id });
          break;
      }
    },
    [navigate, snapshot.connected],
  );

  // Founder Chat helpers
  const createChat = useCallback(
    async (provider?: ChatProviderId, model?: string): Promise<ChatConversation | null> => {
      try {
        const res = await api.createChat({ provider, model });
        setChats((prev) => [res.conversation, ...prev.filter((c) => c.id !== res.conversation.id)]);
        setSelectedChatId(res.conversation.id);
        return res.conversation;
      } catch (err) {
        setNotice(err instanceof Error ? err.message : String(err));
        return null;
      }
    },
    [],
  );

  const deleteChat = useCallback(async (id: string) => {
    await api.deleteChat(id);
    setChats((prev) => prev.filter((c) => c.id !== id));
    setSelectedChatId((cur) => (cur === id ? undefined : cur));
  }, []);

  const sendChatPrompt = useCallback(
    async (
      conversationId: string,
      prompt: string,
      provider: ChatProviderId,
      model: string,
    ) => {
      const res = await api.sendChatPrompt({ conversationId, prompt, provider, model });
      setChats((prev) => [res.conversation, ...prev.filter((c) => c.id !== res.conversation.id)]);
    },
    [],
  );

  const confirmChatAction = useCallback(async (confirmationId: string, approved: boolean) => {
    await api.confirmChatAction(confirmationId, approved);
  }, []);

  // Boot: check server connection or ?preview=1
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const { snapshot: initial } = await api.getConnection();
        if (!active) return;
        setSnapshot(initial);
        const urlParams = new URLSearchParams(window.location.search);
        if (initial.connected) {
          setSection("tasks");
          await refreshCore();
          const [f, c, p] = await Promise.all([
            api.listSavedFilters().catch(() => ({ items: [] })),
            api.listChats().catch(() => ({ items: [] })),
            api.listChatProviders().catch(() => ({ providers: [] })),
          ]);
          if (!active) return;
          setSavedFilters(f.items);
          setChats(c.items);
          setChatProviders(p.providers);
        } else if (urlParams.get("preview") === "1") {
          await connect({ preview: true });
        }
      } catch {
        // Server not yet ready
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // WebSocket live events
  useEffect(() => {
    return connectEventSocket(
      (msg) => {
        if (msg.type === "connection_snapshot") {
          const prev = snapshotRef.current;
          const next = msg.snapshot;
          const identityChanged =
            !next.connected ||
            (prev.connected &&
              (prev.binding?.instance_id !== next.binding?.instance_id ||
                prev.binding?.agent_id !== next.binding?.agent_id ||
                prev.binding?.generation !== next.binding?.generation ||
                prev.actor?.id !== next.actor?.id));
          if (identityChanged) {
            connectionEpochRef.current += 1;
            requestSeqRef.current = {};
            observerLiveRef.current = null;
            setResources({});
            setAssistanceAgentId("");
          } else if (
            prev.connected &&
            (prev.actor?.founder !== next.actor?.founder ||
              prev.actor?.active !== next.actor?.active)
          ) {
            setReconnectVersion((v) => v + 1);
          }
          setSnapshot(next);
        } else if (msg.type === "observation") {
          if (msg.event.type === "snapshot") {
            const { queryKey: qk, response } = msg.event;
            requestSeqRef.current[qk] = (requestSeqRef.current[qk] ?? 0) + 1;
            setResources((prev) => ({
              ...prev,
              [qk]: {
                loading: false,
                loadedAt: Date.now(),
                value: response.data,
                failure: undefined,
                failureCode: undefined,
                warnings: response.warnings,
              },
            }));
          } else if (msg.event.type === "failure" && msg.event.queryKey) {
            const { queryKey: qk, query, failure } = msg.event;
            requestSeqRef.current[qk] = (requestSeqRef.current[qk] ?? 0) + 1;
            const clearValue = shouldClearValueOnFailure(query?.kind, failure.code);
            setResources((prev) => ({
              ...prev,
              [qk]: {
                loading: false,
                value: clearValue ? undefined : prev[qk]?.value,
                loadedAt: clearValue ? undefined : prev[qk]?.loadedAt,
                failure: failure.message,
                failureCode: failure.code,
                warnings: [],
              },
            }));
          } else if (msg.event.type === "connection") {
            const prevLive = observerLiveRef.current;
            observerLiveRef.current = msg.event.live;
            if (prevLive === false && msg.event.live === true) {
              setReconnectVersion((v) => v + 1);
              refreshActiveWorkspace();
            }
          }
        } else if (msg.type === "chat_update") {
          setChats((prev) => [
            msg.conversation,
            ...prev.filter((c) => c.id !== msg.conversation.id),
          ]);
        } else if (msg.type === "chat_ui_effect") {
          if (msg.effect.type === "navigate") {
            const sec = String(msg.effect.payload.section ?? "tasks") as WorkspaceSection;
            navigate(sec);
          } else if (msg.effect.type === "open_sheet") {
            const sheet = String(msg.effect.payload.sheet ?? "");
            if (sheet === "agent_add") setShowAgentAddition(true);
            else if (sheet === "providers") navigate("providers");
          }
        }
      },
      () => {
        // Re-sync live observer subscriptions and active workspace state after a WS reconnect
        setReconnectVersion((v) => v + 1);
        refreshActiveWorkspace();
      },
    );
  }, [navigate, refreshActiveWorkspace]);

  // Re-sync subscriptions and visible data when returning to the browser tab
  useEffect(() => {
    if (!snapshot.connected) return;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      refreshActiveWorkspace();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [snapshot.connected, refreshActiveWorkspace]);

  // Keyboard shortcuts & Electron menu actions
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      if (e.key === "[") {
        e.preventDefault();
        goBack();
      } else if (e.key === "r" && !e.shiftKey) {
        if (snapshot.connected) {
          e.preventDefault();
          void refreshCore();
        }
      } else if (e.key === "0" && snapshot.actor?.founder) {
        e.preventDefault();
        navigate("chat");
      } else if (e.key >= "1" && e.key <= "7" && !e.shiftKey) {
        const order: WorkspaceSection[] = [
          "tasks",
          "messages",
          "projects",
          "agents",
          "files",
          "notes",
          "activity",
        ];
        const idx = Number.parseInt(e.key, 10) - 1;
        if (order[idx]) {
          e.preventDefault();
          navigate(order[idx]);
        }
      } else if (e.shiftKey && e.key.toLowerCase() === "k" && snapshot.actor?.founder) {
        e.preventDefault();
        navigate("chat");
        void createChat();
      } else if (e.shiftKey && e.key.toLowerCase() === "m" && snapshot.connected) {
        e.preventDefault();
        navigate("messages");
      } else if (e.shiftKey && e.key.toLowerCase() === "t" && snapshot.actor?.mode === "manual") {
        e.preventDefault();
        setEditorRequest({ id: `ed_${Date.now()}`, kind: "taskCreate" });
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const offMenu = window.foundationDesktop?.onMenuAction(({ action, payload }) => {
      if (action === "go_back") goBack();
      else if (action === "refresh") void refreshCore();
      else if (action === "navigate" && payload?.section) {
        navigate(String(payload.section) as WorkspaceSection);
      } else if (action === "new_chat") {
        navigate("chat");
        void createChat();
      } else if (action === "new_task") {
        setEditorRequest({ id: `ed_${Date.now()}`, kind: "taskCreate" });
      }
    });

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      offMenu?.();
    };
  }, [createChat, goBack, navigate, refreshCore, snapshot]);

  // Derived caches (supports both top-level array and { items: [...] } responses)
  const agents = useMemo(
    () => extractItems(getResource({ kind: "agents" }).value),
    [getResource],
  );
  const projects = useMemo(
    () => extractItems(getResource({ kind: "projects" }).value),
    [getResource],
  );
  const rooms = useMemo(
    () => extractItems(getResource({ kind: "rooms" }).value),
    [getResource],
  );
  const tasksCache = useMemo(
    () => extractItems(getResource({ kind: "tasks", limit: 200 }).value),
    [getResource],
  );
  const files = useMemo(
    () => extractItems(getResource({ kind: "files" }).value),
    [getResource],
  );
  const publications = useMemo(
    () => extractItems(getResource({ kind: "publications" }).value),
    [getResource],
  );

  const totalUnreadMessages = useMemo(
    () => rooms.reduce((sum, r) => sum + (asNumber(r.unread_count) ?? 0), 0),
    [rooms],
  );

  const isFounder = snapshot.actor?.founder === true;
  const manualAvailable =
    snapshot.connected &&
    snapshot.actor?.active === true &&
    snapshot.actor?.mode === "manual" &&
    !writing;

  const resolveEntityLabel = useCallback(
    (id: string): string => {
      return (
        resolveEntityTitleFromCache(id, agents, projects, tasksCache, files, publications) ?? id
      );
    },
    [agents, projects, tasksCache, files, publications],
  );

  const resolveAgentByName = useCallback(
    (name: string): EntityReference | null => {
      const found = agents.find(
        (a) => (asString(a.name) ?? "").toLowerCase() === name.trim().toLowerCase(),
      );
      const id = asString(found?.id);
      return id ? { kind: "agent", id } : null;
    },
    [agents],
  );

  const value: AppContextValue = {
    snapshot,
    connecting,
    writing,
    connectionError,
    notice,
    setNotice,
    theme,
    toggleTheme,
    section,
    navigate,
    canGoBack: history.length > 0,
    goBack,
    selectedTaskId,
    setSelectedTaskId,
    selectedRoomId,
    setSelectedRoomId,
    selectedChatId,
    setSelectedChatId,
    selectedAgentId,
    setSelectedAgentId,
    selectedProjectId,
    setSelectedProjectId,
    selectedFileId,
    setSelectedFileId,
    selectedReference,
    openEntityReference,
    taskTab,
    setTaskTab,
    taskFilters,
    setTaskFilters,
    savedFilters,
    saveTaskFilter,
    deleteTaskFilter,
    roomFilter,
    setRoomFilter,
    usageAgentId,
    setUsageAgentId,
    diagnosticsAgentId,
    setDiagnosticsAgentId,
    assistanceAgentId,
    setAssistanceAgentId,
    reconnectVersion,
    connect,
    disconnect,
    getResource,
    loadResource,
    refreshCore,
    executeMutation,
    acknowledgeRoomRead,
    proposals,
    refreshProposals,
    agents,
    projects,
    rooms,
    files,
    publications,
    totalUnreadMessages,
    manualAvailable,
    isFounder,
    resolveEntityLabel,
    resolveAgentByName,
    chatProviders,
    refreshChatProviders,
    chats,
    createChat,
    deleteChat,
    sendChatPrompt,
    confirmChatAction,
    editorRequest,
    openEditor: (req) => setEditorRequest({ ...req, id: `ed_${Date.now()}` }),
    closeEditor: () => setEditorRequest(null),
    announcementRequest,
    openAnnouncement: (req) => setAnnouncementRequest({ ...req, id: `ann_${Date.now()}` }),
    closeAnnouncement: () => setAnnouncementRequest(null),
    showAgentAddition,
    setShowAgentAddition,
    humanHelpRequest,
    openHumanHelp: (req) => setHumanHelpRequest({ ...req, id: `help_${Date.now()}` }),
    closeHumanHelp: () => setHumanHelpRequest(null),
    terminalRequest,
    openProtectedTerminal: (req) => setTerminalRequest({ ...req, id: `term_${Date.now()}` }),
    closeProtectedTerminal: () => setTerminalRequest(null),
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside AppProvider");
  return ctx;
}
