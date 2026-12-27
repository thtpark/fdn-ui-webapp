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
import { asNumber, asObject, asString, extractItems } from "@shared/types";
import {
  isFresherDiscussionEntry,
  normalizeDiscussionItems,
  queryKey,
  taskDiscussionQuery,
} from "@shared/commands";
import {
  DEFAULT_TASK_FILTERS,
  type SavedTaskFilter,
  type TaskFilters,
  type WorkspaceRoute,
  type WorkspaceSection,
} from "@shared/navigation";
import { parseEntityId, type EntityReference } from "@shared/entityReference";
import { resolveEntityTitleFromCache } from "@shared/previewData";
import { api, connectEventSocket } from "../api/client";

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

export interface DiscussionExtraPage {
  cursor: string;
  items: JSONObject[];
  nextCursor: string;
}

export interface DiscussionExtraState {
  taskId: string;
  pages: DiscussionExtraPage[];
  items: JSONObject[];
  nextCursor: string;
  loadedPages: number;
  loading: boolean;
  error: string | null;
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

  // Connection & Resources
  connect: (opts: { preview?: boolean; settings?: ConnectionSettings }) => Promise<void>;
  disconnect: () => Promise<void>;
  getResource: (query: ReadQuery) => ResourceState;
  loadResource: (query: ReadQuery) => Promise<ResourceState>;
  discussionExtra: DiscussionExtraState;
  confirmedDiscussionByTask: Record<string, JSONObject[]>;
  loadMoreDiscussion: (taskId: string, cursor: string) => Promise<void>;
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
const MAX_SUBSCRIBED_EXTRA_DISCUSSION_PAGES = 8;
const MAX_CONFIRMED_DISCUSSION_PER_TASK = 50;
const EMPTY_DISCUSSION_EXTRA: DiscussionExtraState = {
  taskId: "",
  pages: [],
  items: [],
  nextCursor: "",
  loadedPages: 0,
  loading: false,
  error: null,
};

function extractConfirmedDiscussionEntry(
  mutation: Mutation,
  result: JSONValue | undefined,
  existingByTask: Record<string, JSONObject[]>,
): { taskId: string; entry: JSONObject } | null {
  if (
    mutation.kind !== "commentAdd" &&
    mutation.kind !== "worklog" &&
    mutation.kind !== "commentEdit"
  ) {
    return null;
  }
  const obj = asObject(result);
  if (!obj) return null;
  const id = asString(obj.id);
  if (!id) return null;

  let taskId = asString(obj.task_id) ?? "";
  if (!taskId && (mutation.kind === "commentAdd" || mutation.kind === "worklog")) {
    taskId = mutation.target ?? "";
  }
  if (!taskId && mutation.kind === "commentEdit") {
    for (const [tid, list] of Object.entries(existingByTask)) {
      if (list.some((item) => asString(item.id) === id)) {
        taskId = tid;
        break;
      }
    }
  }
  if (!taskId) return null;

  const kind = asString(obj.kind) || (mutation.kind === "worklog" ? "worklog" : "comment");
  return {
    taskId,
    entry: {
      ...obj,
      id,
      task_id: taskId,
      kind,
    },
  };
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
  const [selectedTaskId, setSelectedTaskIdState] = useState<string | undefined>();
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

  // Resources & Proposals
  const [resources, setResources] = useState<Record<string, ResourceState>>({});
  const [discussionExtra, setDiscussionExtra] = useState<DiscussionExtraState>(EMPTY_DISCUSSION_EXTRA);
  const [confirmedDiscussionByTask, setConfirmedDiscussionByTask] = useState<
    Record<string, JSONObject[]>
  >({});
  const [proposals, setProposals] = useState<ProposalRecord[]>([]);
  const loadSeqRef = useRef<Map<string, number>>(new Map());
  const connectionEpochRef = useRef(0);
  const discussionExtraRef = useRef<DiscussionExtraState>(EMPTY_DISCUSSION_EXTRA);
  const confirmedDiscussionByTaskRef = useRef<Record<string, JSONObject[]>>({});
  const discussionExtraTargetPagesRef = useRef<{ taskId: string; pages: number }>({
    taskId: "",
    pages: 0,
  });
  const discussionExtraSeqRef = useRef(0);
  const subSyncRunningRef = useRef(false);
  const subSyncDirtyRef = useRef(false);
  const observerLiveRef = useRef<boolean | null>(null);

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

  const commitDiscussionExtra = useCallback((next: DiscussionExtraState) => {
    discussionExtraRef.current = next;
    setDiscussionExtra(next);
  }, []);

  const commitConfirmedDiscussionByTask = useCallback((next: Record<string, JSONObject[]>) => {
    confirmedDiscussionByTaskRef.current = next;
    setConfirmedDiscussionByTask(next);
  }, []);

  const clearConfirmedDiscussionEntries = useCallback(() => {
    if (Object.keys(confirmedDiscussionByTaskRef.current).length === 0) return;
    commitConfirmedDiscussionByTask({});
  }, [commitConfirmedDiscussionByTask]);

  const upsertConfirmedDiscussionEntry = useCallback(
    (taskId: string, entry: JSONObject, opts?: { onlyIfPresent?: boolean }) => {
      const entryId = asString(entry.id);
      if (!taskId || !entryId) return;
      const entryTaskId = asString(entry.task_id);
      if (entryTaskId && entryTaskId !== taskId) return;
      const prevMap = confirmedDiscussionByTaskRef.current;
      const prevList = prevMap[taskId] ?? [];
      const existingIndex = prevList.findIndex((item) => asString(item.id) === entryId);
      if (existingIndex < 0 && opts?.onlyIfPresent) return;

      let nextList: JSONObject[];
      if (existingIndex >= 0) {
        const existing = prevList[existingIndex];
        if (isFresherDiscussionEntry(existing, entry)) {
          return;
        }
        nextList = prevList.map((item, idx) => (idx === existingIndex ? entry : item));
      } else {
        nextList = [...prevList, entry];
        if (nextList.length > MAX_CONFIRMED_DISCUSSION_PER_TASK) {
          nextList = nextList.slice(nextList.length - MAX_CONFIRMED_DISCUSSION_PER_TASK);
        }
      }
      commitConfirmedDiscussionByTask({
        ...prevMap,
        [taskId]: nextList,
      });
    },
    [commitConfirmedDiscussionByTask],
  );

  const pruneConfirmedDiscussionEntries = useCallback(
    (taskId: string, loadedItems: JSONObject[]) => {
      if (!taskId || loadedItems.length === 0) return;
      const prevMap = confirmedDiscussionByTaskRef.current;
      const prevList = prevMap[taskId];
      if (!prevList || prevList.length === 0) return;
      const loadedById = new Map<string, JSONObject>();
      for (const item of normalizeDiscussionItems(loadedItems, taskId)) {
        const id = asString(item.id);
        if (id) loadedById.set(id, item);
      }
      if (loadedById.size === 0) return;
      const nextList = prevList.filter((confirmed) => {
        const id = asString(confirmed.id);
        if (!id) return false;
        const loaded = loadedById.get(id);
        if (!loaded) return true;
        return isFresherDiscussionEntry(confirmed, loaded);
      });
      if (nextList.length === prevList.length) return;
      const nextMap = { ...prevMap };
      if (nextList.length === 0) {
        delete nextMap[taskId];
      } else {
        nextMap[taskId] = nextList;
      }
      commitConfirmedDiscussionByTask(nextMap);
    },
    [commitConfirmedDiscussionByTask],
  );

  const refreshUnpagedConfirmedEntries = useCallback(
    async (taskId: string, epoch: number, skipIds?: Set<string>): Promise<void> => {
      if (!taskId || connectionEpochRef.current !== epoch) return;
      const pending = (confirmedDiscussionByTaskRef.current[taskId] ?? []).filter((entry) => {
        const id = asString(entry.id);
        return Boolean(id) && !skipIds?.has(id!);
      });
      if (pending.length === 0) return;

      const settled = await Promise.allSettled(
        pending.map(async (entry) => {
          const id = asString(entry.id)!;
          const { response } = await api.query({ kind: "entry", id });
          return { id, data: response.data };
        }),
      );
      if (connectionEpochRef.current !== epoch) return;
      for (const outcome of settled) {
        if (outcome.status !== "fulfilled") continue;
        const { id, data } = outcome.value;
        const obj = asObject(data);
        if (!obj || asString(obj.id) !== id) continue;
        const entryTaskId = asString(obj.task_id);
        if (entryTaskId && entryTaskId !== taskId) continue;
        upsertConfirmedDiscussionEntry(
          taskId,
          { ...obj, id, task_id: taskId },
          { onlyIfPresent: true },
        );
      }
    },
    [upsertConfirmedDiscussionEntry],
  );

  const resetDiscussionExtra = useCallback(
    (taskId?: string) => {
      discussionExtraSeqRef.current += 1;
      const nextTaskId = taskId ?? "";
      discussionExtraTargetPagesRef.current = { taskId: nextTaskId, pages: 0 };
      commitDiscussionExtra({
        ...EMPTY_DISCUSSION_EXTRA,
        taskId: nextTaskId,
      });
    },
    [commitDiscussionExtra],
  );

  const setSelectedTaskId = useCallback(
    (nextId: string | undefined) => {
      if (currentRouteRef.current.taskId !== nextId) {
        currentRouteRef.current = { ...currentRouteRef.current, taskId: nextId };
        resetDiscussionExtra(nextId);
      }
      setSelectedTaskIdState(nextId);
    },
    [resetDiscussionExtra],
  );

  const navigate = useCallback((nextSection: WorkspaceSection, opts?: Partial<WorkspaceRoute>) => {
    const prevRoute = currentRouteRef.current;
    setHistory((prev) => [...prev.slice(-30), prevRoute]);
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
  }, [setSelectedTaskId]);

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
  }, [setSelectedTaskId]);

  const refreshLoadedDiscussionPages = useCallback(
    async (
      taskId: string,
      page1Data: JSONValue | undefined,
      epoch: number,
      skipConfirmedEntryIds?: Set<string>,
    ): Promise<void> => {
      if (!taskId) return;
      const page1Items = normalizeDiscussionItems(extractItems(page1Data), taskId);
      pruneConfirmedDiscussionEntries(taskId, page1Items);
      if (currentRouteRef.current.taskId !== taskId) return;

      const target = discussionExtraTargetPagesRef.current;
      const currentExtra = discussionExtraRef.current;
      const targetPages =
        target.taskId === taskId
          ? Math.max(target.pages, currentExtra.taskId === taskId ? currentExtra.loadedPages : 0)
          : currentExtra.taskId === taskId
            ? currentExtra.loadedPages
            : 0;
      if (targetPages <= 0) {
        if (currentExtra.taskId === taskId && currentExtra.error) {
          commitDiscussionExtra({
            ...currentExtra,
            error: null,
          });
        }
        await refreshUnpagedConfirmedEntries(taskId, epoch, skipConfirmedEntryIds);
        return;
      }

      const seq = (discussionExtraSeqRef.current += 1);
      const isStillValid = () =>
        connectionEpochRef.current === epoch &&
        currentRouteRef.current.taskId === taskId &&
        discussionExtraSeqRef.current === seq;

      let cursor = asString(asObject(page1Data)?.next_cursor) ?? "";
      if (!cursor) {
        if (!isStillValid()) return;
        discussionExtraTargetPagesRef.current = { taskId, pages: 0 };
        commitDiscussionExtra({
          taskId,
          pages: [],
          items: [],
          nextCursor: "",
          loadedPages: 0,
          loading: false,
          error: null,
        });
        await refreshUnpagedConfirmedEntries(taskId, epoch, skipConfirmedEntryIds);
        return;
      }

      commitDiscussionExtra({
        taskId,
        pages: currentExtra.taskId === taskId ? currentExtra.pages : [],
        items: currentExtra.taskId === taskId ? currentExtra.items : [],
        nextCursor: currentExtra.taskId === taskId ? currentExtra.nextCursor : cursor,
        loadedPages: currentExtra.taskId === taskId ? currentExtra.loadedPages : 0,
        loading: true,
        error: null,
      });

      const collectedPages: DiscussionExtraPage[] = [];
      const seenCursors = new Set<string>();
      let pagesFetched = 0;
      try {
        while (cursor && pagesFetched < targetPages && !seenCursors.has(cursor)) {
          const requestCursor = cursor;
          seenCursors.add(requestCursor);
          const { response } = await api.query(taskDiscussionQuery(taskId, requestCursor));
          if (!isStillValid()) return;
          const pageItems = normalizeDiscussionItems(extractItems(response.data), taskId);
          cursor = asString(asObject(response.data)?.next_cursor) ?? "";
          collectedPages.push({ cursor: requestCursor, items: pageItems, nextCursor: cursor });
          pagesFetched += 1;
        }
        if (!isStillValid()) return;
        const collectedItems = normalizeDiscussionItems(
          collectedPages.flatMap((page) => page.items),
          taskId,
        );
        discussionExtraTargetPagesRef.current = { taskId, pages: pagesFetched };
        commitDiscussionExtra({
          taskId,
          pages: collectedPages,
          items: collectedItems,
          nextCursor: cursor,
          loadedPages: pagesFetched,
          loading: false,
          error: null,
        });
        pruneConfirmedDiscussionEntries(taskId, collectedItems);
        await refreshUnpagedConfirmedEntries(taskId, epoch, skipConfirmedEntryIds);
      } catch (err) {
        if (!isStillValid()) return;
        const message = err instanceof Error ? err.message : String(err);
        const prev = discussionExtraRef.current;
        commitDiscussionExtra({
          taskId,
          pages: prev.taskId === taskId ? prev.pages : [],
          items: prev.taskId === taskId ? prev.items : [],
          nextCursor: prev.taskId === taskId ? prev.nextCursor : "",
          loadedPages: prev.taskId === taskId ? prev.loadedPages : 0,
          loading: false,
          error: message,
        });
      }
    },
    [commitDiscussionExtra, pruneConfirmedDiscussionEntries, refreshUnpagedConfirmedEntries],
  );

  const loadMoreDiscussion = useCallback(
    async (taskId: string, cursor: string): Promise<void> => {
      if (!taskId || !cursor) return;
      const epoch = connectionEpochRef.current;
      const prev = discussionExtraRef.current;
      const prevPages = prev.taskId === taskId ? prev.pages : [];
      const prevItems = prev.taskId === taskId ? prev.items : [];
      const prevLoadedPages = prev.taskId === taskId ? prev.loadedPages : 0;
      const nextTargetPages = prevLoadedPages + 1;
      const seq = (discussionExtraSeqRef.current += 1);
      discussionExtraTargetPagesRef.current = { taskId, pages: nextTargetPages };

      const isStillValid = () =>
        connectionEpochRef.current === epoch &&
        currentRouteRef.current.taskId === taskId &&
        discussionExtraSeqRef.current === seq;

      commitDiscussionExtra({
        taskId,
        pages: prevPages,
        items: prevItems,
        nextCursor: cursor,
        loadedPages: prevLoadedPages,
        loading: true,
        error: null,
      });

      try {
        const { response } = await api.query(taskDiscussionQuery(taskId, cursor));
        if (!isStillValid()) return;
        const latest = discussionExtraRef.current;
        const latestPages = latest.taskId === taskId ? latest.pages : prevPages;
        const pageItems = normalizeDiscussionItems(extractItems(response.data), taskId);
        const nextCursor = asString(asObject(response.data)?.next_cursor) ?? "";
        const existingIndex = latestPages.findIndex((page) => page.cursor === cursor);
        const nextPages =
          existingIndex >= 0
            ? latestPages.map((page, index) =>
                index === existingIndex ? { cursor, items: pageItems, nextCursor } : page,
              )
            : [...latestPages, { cursor, items: pageItems, nextCursor }];
        const nextEffectiveCursor = nextPages[nextPages.length - 1]?.nextCursor ?? "";
        discussionExtraTargetPagesRef.current = { taskId, pages: nextPages.length };
        commitDiscussionExtra({
          taskId,
          pages: nextPages,
          items: normalizeDiscussionItems(
            nextPages.flatMap((page) => page.items),
            taskId,
          ),
          nextCursor: nextEffectiveCursor,
          loadedPages: nextPages.length,
          loading: false,
          error: null,
        });
        pruneConfirmedDiscussionEntries(taskId, pageItems);
      } catch (err) {
        if (!isStillValid()) return;
        const message = err instanceof Error ? err.message : String(err);
        const latest = discussionExtraRef.current;
        const latestPages = latest.taskId === taskId ? latest.pages : prevPages;
        const latestItems = latest.taskId === taskId ? latest.items : prevItems;
        discussionExtraTargetPagesRef.current = { taskId, pages: latestPages.length };
        commitDiscussionExtra({
          taskId,
          pages: latestPages,
          items: latestItems,
          nextCursor: cursor,
          loadedPages: latestPages.length,
          loading: false,
          error: message,
        });
      }
    },
    [commitDiscussionExtra, pruneConfirmedDiscussionEntries],
  );

  const getResource = useCallback(
    (q: ReadQuery): ResourceState => resources[queryKey(q)] ?? EMPTY_RESOURCE,
    [resources],
  );

  const loadResourceWithOptions = useCallback(
    async (
      q: ReadQuery,
      opts?: { skipConfirmedEntryIds?: Set<string> },
    ): Promise<ResourceState> => {
      const key = queryKey(q);
      const epoch = connectionEpochRef.current;
      const seq = (loadSeqRef.current.get(key) ?? 0) + 1;
      loadSeqRef.current.set(key, seq);
      setResources((prev) => ({
        ...prev,
        [key]: { ...(prev[key] ?? EMPTY_RESOURCE), loading: true, failure: undefined },
      }));
      try {
        const { response } = await api.query(q);
        const next: ResourceState = {
          loading: false,
          loadedAt: Date.now(),
          value: response.data,
          warnings: response.warnings ?? [],
        };
        if (connectionEpochRef.current === epoch && loadSeqRef.current.get(key) === seq) {
          setResources((prev) => ({ ...prev, [key]: next }));
          if (q.kind === "discussion" && !q.cursor && q.id) {
            await refreshLoadedDiscussionPages(
              q.id,
              response.data,
              epoch,
              opts?.skipConfirmedEntryIds,
            );
          }
        }
        return next;
      } catch (err) {
        const failure = err instanceof Error ? err.message : String(err);
        let nextState: ResourceState = { loading: false, failure, warnings: [] };
        if (connectionEpochRef.current === epoch && loadSeqRef.current.get(key) === seq) {
          setResources((prev) => {
            nextState = {
              loading: false,
              value: prev[key]?.value,
              loadedAt: prev[key]?.loadedAt,
              failure,
              warnings: [],
            };
            return { ...prev, [key]: nextState };
          });
        }
        return nextState;
      }
    },
    [refreshLoadedDiscussionPages],
  );

  const loadResource = useCallback(
    (q: ReadQuery): Promise<ResourceState> => loadResourceWithOptions(q),
    [loadResourceWithOptions],
  );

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

  const extraDiscussionCursorsKey =
    selectedTaskId && discussionExtra.taskId === selectedTaskId
      ? discussionExtra.pages
          .slice(0, MAX_SUBSCRIBED_EXTRA_DISCUSSION_PAGES)
          .map((page) => page.cursor)
          .filter(Boolean)
          .join("\n")
      : "";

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
      list.push(taskDiscussionQuery(selectedTaskId));
      list.push({ kind: "runs", id: selectedTaskId });
      if (extraDiscussionCursorsKey) {
        for (const cursor of extraDiscussionCursorsKey.split("\n")) {
          if (cursor) list.push(taskDiscussionQuery(selectedTaskId, cursor));
        }
      }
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
    return list;
  }, [
    selectedRoomId,
    selectedTaskId,
    extraDiscussionCursorsKey,
    selectedAgentId,
    selectedProjectId,
    selectedFileId,
  ]);

  const activeSubscriptionsRef = useRef<ReadQuery[]>(activeSubscriptions);
  activeSubscriptionsRef.current = activeSubscriptions;

  const syncSubscriptions = useCallback(() => {
    subSyncDirtyRef.current = true;
    if (subSyncRunningRef.current) return;
    subSyncRunningRef.current = true;
    void (async () => {
      try {
        while (subSyncDirtyRef.current) {
          subSyncDirtyRef.current = false;
          await api.setSubscriptions(activeSubscriptionsRef.current).catch(() => {});
        }
      } finally {
        subSyncRunningRef.current = false;
      }
    })();
  }, []);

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
    const { taskId, roomId } = currentRouteRef.current;
    if (taskId) {
      coreQueries.push(
        { kind: "task", id: taskId },
        taskDiscussionQuery(taskId),
        { kind: "runs", id: taskId },
      );
    }
    if (roomId) {
      coreQueries.push({ kind: "room", id: roomId }, { kind: "roomMessages", id: roomId });
    }
    await Promise.all(coreQueries.map((q) => loadResource(q)));
    syncSubscriptions();
    await refreshProposals();
  }, [loadResource, refreshProposals, syncSubscriptions]);

  // Keep CLI observer subscriptions synced with the active workspace & selection
  useEffect(() => {
    if (!snapshot.connected) return;
    syncSubscriptions();
  }, [snapshot.connected, activeSubscriptions, syncSubscriptions]);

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
        loadSeqRef.current.clear();
        resetDiscussionExtra(currentRouteRef.current.taskId);
        clearConfirmedDiscussionEntries();
        observerLiveRef.current = null;
        setSnapshot(res.snapshot);
        setResources({});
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
    [refreshCore, resetDiscussionExtra, clearConfirmedDiscussionEntries],
  );

  const disconnect = useCallback(async () => {
    if (writing) return;
    const res = await api.disconnect();
    connectionEpochRef.current += 1;
    loadSeqRef.current.clear();
    resetDiscussionExtra("");
    clearConfirmedDiscussionEntries();
    observerLiveRef.current = null;
    setSnapshot(res.snapshot);
    setResources({});
    setProposals([]);
    setChats([]);
    setSection("connection");
  }, [writing, resetDiscussionExtra, clearConfirmedDiscussionEntries]);

  const executeMutation = useCallback(
    async (
      mutation: Mutation,
      opts?: { operationId?: string; draftKey?: string; refreshQueries?: ReadQuery[] },
    ): Promise<{ ok: boolean; error?: string; operationId?: string; result?: JSONValue }> => {
      const epoch = connectionEpochRef.current;
      setWriting(true);
      try {
        const res = await api.mutate({
          mutation,
          operationId: opts?.operationId,
          draftKey: opts?.draftKey,
        });
        setSnapshot(res.snapshot);
        const confirmed =
          connectionEpochRef.current === epoch
            ? extractConfirmedDiscussionEntry(
                mutation,
                res.response?.data ?? res.proposal.result,
                confirmedDiscussionByTaskRef.current,
              )
            : null;
        if (confirmed) {
          upsertConfirmedDiscussionEntry(confirmed.taskId, confirmed.entry);
        }
        await refreshProposals();
        if (opts?.refreshQueries) {
          const confirmedId = confirmed ? asString(confirmed.entry.id) : undefined;
          const skipConfirmedEntryIds = confirmedId ? new Set([confirmedId]) : undefined;
          await Promise.all(
            opts.refreshQueries.map((q) =>
              confirmed &&
              skipConfirmedEntryIds &&
              q.kind === "discussion" &&
              !q.cursor &&
              q.id === confirmed.taskId
                ? loadResourceWithOptions(q, { skipConfirmedEntryIds })
                : loadResource(q),
            ),
          );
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
    [loadResource, loadResourceWithOptions, refreshProposals, upsertConfirmedDiscussionEntry],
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
          setSnapshot(msg.snapshot);
        } else if (msg.type === "observation") {
          if (msg.event.type === "snapshot") {
            const qk = msg.event.query ? queryKey(msg.event.query) : msg.event.queryKey;
            const { response } = msg.event;
            const activeTaskId = currentRouteRef.current.taskId;
            if (msg.event.query?.kind === "discussion" && msg.event.query.cursor) {
              const eventTaskId = msg.event.query.id;
              const eventCursor = msg.event.query.cursor;
              const currentExtra = discussionExtraRef.current;
              if (
                activeTaskId &&
                eventTaskId === activeTaskId &&
                currentExtra.taskId === activeTaskId
              ) {
                const pageIndex = currentExtra.pages.findIndex(
                  (page) => page.cursor === eventCursor,
                );
                if (pageIndex >= 0) {
                  const pageItems = normalizeDiscussionItems(
                    extractItems(response.data),
                    activeTaskId,
                  );
                  const nextCursor = asString(asObject(response.data)?.next_cursor) ?? "";
                  const nextPages = currentExtra.pages.map((page, index) =>
                    index === pageIndex
                      ? { cursor: eventCursor, items: pageItems, nextCursor }
                      : page,
                  );
                  const downstreamCursorShifted =
                    pageIndex < nextPages.length - 1 &&
                    nextCursor !== nextPages[pageIndex + 1].cursor;
                  commitDiscussionExtra({
                    taskId: activeTaskId,
                    pages: nextPages,
                    items: normalizeDiscussionItems(
                      nextPages.flatMap((page) => page.items),
                      activeTaskId,
                    ),
                    nextCursor: nextPages[nextPages.length - 1]?.nextCursor ?? "",
                    loadedPages: nextPages.length,
                    loading: currentExtra.loading,
                    error: null,
                  });
                  pruneConfirmedDiscussionEntries(activeTaskId, pageItems);
                  if (downstreamCursorShifted) {
                    void loadResource(taskDiscussionQuery(activeTaskId));
                  }
                }
              }
              return;
            }
            loadSeqRef.current.set(qk, (loadSeqRef.current.get(qk) ?? 0) + 1);
            setResources((prev) => ({
              ...prev,
              [qk]: {
                loading: false,
                loadedAt: Date.now(),
                value: response.data,
                warnings: response.warnings,
              },
            }));
            if (msg.event.query?.kind === "discussion" && !msg.event.query.cursor && msg.event.query.id) {
              if (activeTaskId && msg.event.query.id === activeTaskId) {
                void refreshLoadedDiscussionPages(
                  activeTaskId,
                  response.data,
                  connectionEpochRef.current,
                );
              } else {
                pruneConfirmedDiscussionEntries(msg.event.query.id, extractItems(response.data));
              }
            } else if (
              activeTaskId &&
              !msg.event.query?.cursor &&
              qk === queryKey(taskDiscussionQuery(activeTaskId))
            ) {
              void refreshLoadedDiscussionPages(
                activeTaskId,
                response.data,
                connectionEpochRef.current,
              );
            }
          } else if (msg.event.type === "connection") {
            const wasLive = observerLiveRef.current;
            observerLiveRef.current = msg.event.live;
            if (wasLive === false && msg.event.live) {
              syncSubscriptions();
              const { roomId, taskId } = currentRouteRef.current;
              if (roomId) {
                void loadResource({ kind: "room", id: roomId });
                void loadResource({ kind: "roomMessages", id: roomId });
              }
              if (taskId) {
                void loadResource({ kind: "task", id: taskId });
                void loadResource(taskDiscussionQuery(taskId));
                void loadResource({ kind: "runs", id: taskId });
              }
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
        // Re-sync live observer subscriptions and visible room/task state after a WS reconnect
        syncSubscriptions();
        const { roomId, taskId } = currentRouteRef.current;
        void loadResource({ kind: "rooms" });
        if (roomId) {
          void loadResource({ kind: "room", id: roomId });
          void loadResource({ kind: "roomMessages", id: roomId });
        }
        if (taskId) {
          void loadResource({ kind: "task", id: taskId });
          void loadResource(taskDiscussionQuery(taskId));
          void loadResource({ kind: "runs", id: taskId });
        }
      },
    );
  }, [
    navigate,
    loadResource,
    refreshLoadedDiscussionPages,
    commitDiscussionExtra,
    pruneConfirmedDiscussionEntries,
    syncSubscriptions,
  ]);

  // Re-sync subscriptions and visible data when returning to the browser tab
  useEffect(() => {
    if (!snapshot.connected) return;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      syncSubscriptions();
      void loadResource({ kind: "rooms" });
      const { roomId, taskId } = currentRouteRef.current;
      if (roomId) {
        void loadResource({ kind: "room", id: roomId });
        void loadResource({ kind: "roomMessages", id: roomId });
      }
      if (taskId) {
        void loadResource({ kind: "task", id: taskId });
        void loadResource(taskDiscussionQuery(taskId));
        void loadResource({ kind: "runs", id: taskId });
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [snapshot.connected, loadResource, syncSubscriptions]);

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
    connect,
    disconnect,
    getResource,
    loadResource,
    discussionExtra,
    confirmedDiscussionByTask,
    loadMoreDiscussion,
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
