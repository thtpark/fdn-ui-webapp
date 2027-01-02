import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CLIFailure,
  ConnectionSnapshot,
  JSONObject,
  JSONValue,
  Mutation,
  ReadQuery,
} from "@shared/types";
import { App } from "../src/App";
import { MarkdownContent } from "../src/components/MarkdownContent";
import { AppProvider, reconcileSameBindingSnapshot, useApp } from "../src/state/AppContext";
import { TaskCoordination } from "../src/components/TaskCoordination";
import { ProjectSupportRoutes } from "../src/components/SupportRoutes";
import { EditorModal } from "../src/components/EditorModal";
import { AnnouncementModal } from "../src/components/AnnouncementModal";
import { PreviewCLIEngine, PREVIEW_IDS } from "../shared/previewData";

function createMockBackend() {
  const engine = new PreviewCLIEngine();
  const drafts = new Map<string, JSONValue>();
  const mutateCalls: Array<{ mutation: Mutation; operationId?: string; draftKey?: string }> = [];
  const draftPutCalls: Array<{ key: string; value: JSONValue }> = [];
  let failNextMutateWithUncertainAfterApply = false;
  let draftSaveFailure:
    | { status: number; body?: unknown; invalidJson?: boolean }
    | null = null;

  const snapshot = {
    connected: true,
    preview: true,
    settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_preview",
      agent_id: PREVIEW_IDS.mira,
      device_id: "dev_preview",
      generation: 1,
    },
    actor: {
      raw: {},
      id: PREVIEW_IDS.mira,
      name: "Mira",
      mode: "manual" as const,
      revision: 2,
      founder: true,
      active: true,
    },
    availableCommands: ["note", "task", "project", "agent"],
    unresolvedCount: 0,
  };

  const noteJsonResponse = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input.toString();
    const url = new URL(rawUrl, "http://127.0.0.1:4177");
    const method = (init?.method ?? "GET").toUpperCase();
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};

    if (url.pathname === "/api/connection" && method === "GET") {
      return noteJsonResponse(200, { ok: true, snapshot });
    }
    if (url.pathname === "/api/discover-cli" && method === "GET") {
      return noteJsonResponse(200, { ok: true, candidates: [], recommended: null });
    }
    if (url.pathname === "/api/subscriptions" && method === "POST") {
      return noteJsonResponse(200, { ok: true });
    }
    if (url.pathname === "/api/proposals" && method === "GET") {
      return noteJsonResponse(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/diagnostics-cache" && method === "GET") {
      return noteJsonResponse(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/saved-filters" && method === "GET") {
      return noteJsonResponse(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/chat/conversations" && method === "GET") {
      return noteJsonResponse(200, { ok: true, items: [] });
    }
    if (url.pathname === "/api/chat/providers" && method === "GET") {
      return noteJsonResponse(200, { ok: true, providers: [] });
    }
    if (url.pathname === "/api/drafts") {
      const key = url.searchParams.get("key") ?? String(parsedBody.key ?? "");
      if (method === "GET") {
        return noteJsonResponse(200, { ok: true, draft: drafts.get(key) ?? null });
      }
      if (method === "PUT") {
        draftPutCalls.push({ key, value: parsedBody.value });
        if (draftSaveFailure) {
          const failure = draftSaveFailure;
          if (failure.invalidJson) {
            return {
              ok: false,
              status: failure.status,
              json: async () => {
                throw new SyntaxError("Unexpected token S in JSON");
              },
            };
          }
          return noteJsonResponse(
            failure.status,
            failure.body ?? {
              ok: false,
              error: {
                code: "unavailable",
                message: "Draft storage temporarily unavailable",
                retryable: true,
              },
            },
          );
        }
        drafts.set(key, parsedBody.value);
        return noteJsonResponse(200, { ok: true });
      }
      if (method === "DELETE") {
        drafts.delete(key);
        return noteJsonResponse(200, { ok: true });
      }
    }
    if (url.pathname === "/api/query" && method === "POST") {
      try {
        const response = engine.query(parsedBody as ReadQuery);
        return noteJsonResponse(200, { ok: true, response });
      } catch (err) {
        const f = err as Partial<CLIFailure>;
        return noteJsonResponse(400, {
          ok: false,
          error: { code: f.code ?? "internal", message: f.message ?? String(err), retryable: f.retryable ?? false },
        });
      }
    }
    if (url.pathname === "/api/mutate" && method === "POST") {
      const req = parsedBody as { mutation: Mutation; operationId?: string; draftKey?: string };
      mutateCalls.push(req);
      const opId = req.operationId || `ui_mock_${mutateCalls.length}`;
      try {
        const response = engine.mutate(req.mutation, opId);
        if (failNextMutateWithUncertainAfterApply) {
          failNextMutateWithUncertainAfterApply = false;
          return noteJsonResponse(400, {
            ok: false,
            error: {
              code: "unavailable",
              message: "Simulated transport drop after server apply",
              retryable: true,
            },
          });
        }
        if (req.draftKey) drafts.delete(req.draftKey);
        return noteJsonResponse(200, {
          ok: true,
          response,
          proposal: {
            id: opId,
            state: "accepted",
            result: response.data,
            warnings: response.warnings,
          },
          snapshot,
        });
      } catch (err) {
        const f = err as Partial<CLIFailure>;
        return noteJsonResponse(400, {
          ok: false,
          error: {
            code: f.code ?? "internal",
            message: f.message ?? String(err),
            retryable: f.retryable ?? false,
          },
        });
      }
    }
    return noteJsonResponse(404, { ok: false, error: { code: "not-found", message: url.pathname } });
  });

  return {
    engine,
    drafts,
    mutateCalls,
    draftPutCalls,
    fetchMock,
    failNextMutateOnceAfterApply: () => {
      failNextMutateWithUncertainAfterApply = true;
    },
    setDraftSaveFailure: (
      failure: { status: number; body?: unknown; invalidJson?: boolean } | null,
    ) => {
      draftSaveFailure = failure;
    },
  };
}

async function openSharedNotes() {
  render(<App />);
  const libraryBtn = await screen.findByTestId("sidebar-library");
  fireEvent.click(libraryBtn);
  const notesBtn = await screen.findByRole("button", { name: /Shared notes/i });
  fireEvent.click(notesBtn);
  await screen.findByRole("heading", { name: "Shared notes" });
}

const ActorStateProbe: React.FC = () => {
  const { snapshot, manualAvailable, canWrite, writing } = useApp();
  return (
    <div
      data-testid="actor-state"
      data-connected={String(snapshot.connected)}
      data-mode={snapshot.actor?.mode ?? "none"}
      data-revision={String(snapshot.actor?.revision ?? 0)}
      data-manual-available={String(manualAvailable)}
      data-can-write={String(canWrite)}
      data-writing={String(writing)}
    />
  );
};

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSnapshot(overrides?: Partial<ConnectionSnapshot>): ConnectionSnapshot {
  const connected = overrides?.connected ?? true;
  return {
    connected,
    preview: false,
    settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
    availableCommands: [],
    unresolvedCount: 0,
    binding: connected
      ? {
          instance_id: "inst_ui_test",
          agent_id: overrides?.actor?.id ?? "agent_11111111111111111111111111111111",
          device_id: "dev_ui_test",
          generation: 1,
        }
      : undefined,
    actor: {
      raw: {},
      id: "agent_11111111111111111111111111111111",
      name: "Founder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
    ...overrides,
  };
}

interface MockResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function jsonResponse(body: unknown, status = 200): MockResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

class MockWebSocket {
  public static instances: MockWebSocket[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;

  constructor() {
    MockWebSocket.instances.push(this);
  }

  public emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  public close(): void {}
}

function setupMockApi(options: {
  snapshot: ConnectionSnapshot;
  onMutate?: (payload: JSONObject) => Promise<MockResponse>;
}) {
  MockWebSocket.instances = [];
  const mutateRequests: JSONObject[] = [];
  const agents = [
    {
      id: "agent_11111111111111111111111111111111",
      name: "Founder",
      founder: true,
      active: true,
      mode: options.snapshot.actor?.mode ?? "manual",
      revision: 1,
    },
    {
      id: "agent_22222222222222222222222222222222",
      name: "Atlas",
      founder: false,
      active: true,
      mode: "ai",
      revision: 1,
    },
    {
      id: "agent_33333333333333333333333333333333",
      name: "Nova",
      founder: false,
      active: true,
      mode: "ai",
      revision: 1,
    },
  ];
  const projects = [
    {
      id: "project_44444444444444444444444444444444",
      name: "Foundation MVP",
      description: "Test project",
      revision: 1,
      epoch: 2,
      archived: false,
    },
  ];
  const rooms = [
    {
      id: "room_55555555555555555555555555555555",
      name: "General",
      kind: "group",
      member_ids: [
        "agent_11111111111111111111111111111111",
        "agent_22222222222222222222222222222222",
      ],
      unread_count: 0,
    },
  ];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as JSONObject) : {};

    if (url === "/api/connection") {
      return jsonResponse({ ok: true, snapshot: options.snapshot });
    }
    if (url === "/api/discover-cli") {
      return jsonResponse({ ok: true, candidates: [], recommended: null });
    }
    if (url === "/api/subscriptions") {
      return jsonResponse({ ok: true });
    }
    if (url === "/api/proposals") {
      return jsonResponse({ ok: true, items: [] });
    }
    if (url === "/api/saved-filters") {
      return jsonResponse({ ok: true, items: [] });
    }
    if (url === "/api/chat/conversations") {
      return jsonResponse({ ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return jsonResponse({ ok: true, providers: [] });
    }
    if (url.startsWith("/api/drafts")) {
      return jsonResponse({ ok: true, draft: null });
    }
    if (url === "/api/query") {
      const kind = String(parsedBody.kind ?? "");
      if (kind === "agents") return jsonResponse({ ok: true, response: { data: { items: agents }, warnings: [] } });
      if (kind === "projects") return jsonResponse({ ok: true, response: { data: { items: projects }, warnings: [] } });
      if (kind === "rooms") return jsonResponse({ ok: true, response: { data: { items: rooms }, warnings: [] } });
      if (kind === "room") return jsonResponse({ ok: true, response: { data: rooms[0], warnings: [] } });
      if (kind === "roomMessages") return jsonResponse({ ok: true, response: { data: { items: [] }, warnings: [] } });
      if (kind === "announcementAudience") {
        return jsonResponse({
          ok: true,
          response: {
            data: {
              scope: parsedBody.scope ?? "global",
              project_id: parsedBody.project ?? "",
              project_epoch: 2,
              recipients: [
                { agent_id: "agent_22222222222222222222222222222222", name: "Atlas" },
                { agent_id: "agent_33333333333333333333333333333333", name: "Nova" },
              ],
            },
            warnings: [],
          },
        });
      }
      if (kind === "modelOptions") {
        return jsonResponse({ ok: true, response: { data: { computers: [] }, warnings: [] } });
      }
      return jsonResponse({ ok: true, response: { data: { items: [] }, warnings: [] } });
    }
    if (url === "/api/mutate") {
      mutateRequests.push(parsedBody);
      if (options.onMutate) {
        return options.onMutate(parsedBody);
      }
      return jsonResponse({
        ok: true,
        response: { data: { ok: true }, warnings: [] },
        proposal: { id: "ui_default", state: "accepted", result: { ok: true } },
        snapshot: options.snapshot,
      });
    }
    return jsonResponse({ ok: true });
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockWebSocket);
  return { fetchMock, mutateRequests };
}

function getOpenModal() {
  const panel = document.querySelector(".modal-panel");
  expect(panel).not.toBeNull();
  return within(panel as HTMLElement);
}

function expectNoAlertsAnywhere() {
  expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function createTaskVerifyMockBackend(initialState?: {
  task?: Record<string, unknown>;
  entries?: Array<Record<string, unknown>>;
  nextMutateError?: { code: string; message: string } | null;
}) {
  const actorId = "agent_11111111111111111111111111111111";
  const workerId = "agent_22222222222222222222222222222222";
  const projectId = "project_44444444444444444444444444444444";
  const taskId = "task_55555555555555555555555555555555";

  let task: Record<string, unknown> = {
    id: taskId,
    project_id: projectId,
    title: "Polish verification workflow",
    description: "Ensure web verification supports accept and rework.",
    acceptance_criteria: "Strict CLI decoding for accept and rework.",
    status: "completed",
    priority: 2,
    importance: 2,
    assignee_id: workerId,
    revision: 5,
    spec_generation: 2,
    result_generation: 1,
    result: {
      run_id: "run_11111111111111111111111111111111",
      spec_generation: 2,
      summary: "Initial implementation complete.",
      evidence: ["npm test passed"],
    },
    created_at: 1797500000,
    updated_at: 1797500100,
    ...(initialState?.task ?? {}),
  };
  const entries: Array<Record<string, unknown>> = [...(initialState?.entries ?? [])];
  const mutations: Array<{ mutation: Record<string, unknown>; operationId?: string; draftKey?: string }> = [];
  let nextMutateError = initialState?.nextMutateError ?? null;

  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    actor: {
      id: actorId,
      name: "Verifier",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
      raw: {},
    },
    availableCommands: ["task", "discussion"],
    unresolvedCount: 0,
  };

  const jsonResponse = (status: number, body: unknown) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (url.endsWith("/api/connection")) {
      return jsonResponse(200, { ok: true, snapshot });
    }
    if (url.endsWith("/api/discover-cli")) {
      return jsonResponse(200, { ok: true, candidates: [], recommended: null });
    }
    if (url.endsWith("/api/proposals")) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/saved-filters")) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/chat/conversations")) {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url.endsWith("/api/chat/providers")) {
      return jsonResponse(200, { ok: true, providers: [] });
    }
    if (url.endsWith("/api/subscriptions")) {
      return jsonResponse(200, { ok: true });
    }
    if (url.includes("/api/drafts")) {
      return jsonResponse(200, { ok: true, draft: null });
    }
    if (url.endsWith("/api/query")) {
      const kind = String(parsedBody.kind ?? "");
      switch (kind) {
        case "agents":
          return jsonResponse(200, {
            ok: true,
            response: {
              data: [
                { id: actorId, name: "Verifier", founder: true, active: true, mode: "manual" },
                { id: workerId, name: "Worker", founder: false, active: true, mode: "ai" },
              ],
              operation_id: null,
              warnings: [],
            },
          });
        case "projects":
          return jsonResponse(200, {
            ok: true,
            response: {
              data: [{ id: projectId, name: "Foundation MVP", owner_id: actorId, delegates: [actorId] }],
              operation_id: null,
              warnings: [],
            },
          });
        case "tasks":
          return jsonResponse(200, {
            ok: true,
            response: { data: { items: [task] }, operation_id: null, warnings: [] },
          });
        case "taskSummary":
          return jsonResponse(200, {
            ok: true,
            response: {
              data: {
                todo: task.status === "todo" ? 1 : 0,
                awaiting_verification: task.status === "completed" ? 1 : 0,
                done: task.status === "done" ? 1 : 0,
              },
              operation_id: null,
              warnings: [],
            },
          });
        case "task":
          return jsonResponse(200, {
            ok: true,
            response: { data: task, operation_id: null, warnings: [] },
          });
        case "discussion":
          return jsonResponse(200, {
            ok: true,
            response: { data: { items: [...entries] }, operation_id: null, warnings: [] },
          });
        case "runs":
        case "taskHistory":
        case "taskOccurrences":
        case "mentions":
        case "rooms":
        case "files":
        case "publications":
        case "inbox":
          return jsonResponse(200, {
            ok: true,
            response: { data: { items: [] }, operation_id: null, warnings: [] },
          });
        case "taskRecurrence":
          return jsonResponse(200, {
            ok: true,
            response: { data: { configured: false }, operation_id: null, warnings: [] },
          });
        case "work":
        case "status":
          return jsonResponse(200, {
            ok: true,
            response: { data: {}, operation_id: null, warnings: [] },
          });
        default:
          return jsonResponse(200, {
            ok: true,
            response: { data: {}, operation_id: null, warnings: [] },
          });
      }
    }
    if (url.endsWith("/api/mutate")) {
      const mutation = parsedBody.mutation as Record<string, unknown>;
      mutations.push({
        mutation,
        operationId: parsedBody.operationId as string | undefined,
        draftKey: parsedBody.draftKey as string | undefined,
      });
      if (nextMutateError) {
        const err = nextMutateError;
        nextMutateError = null;
        return jsonResponse(400, {
          ok: false,
          error: { code: err.code, message: err.message, retryable: false },
          proposal: { id: "ui_failed", state: "rejected", failure: err },
          snapshot,
        });
      }
      const body = (mutation.body ?? {}) as Record<string, unknown>;
      if (mutation.kind === "taskChange" && body.kind === "verify") {
        if (body.decision === "rework") {
          entries.unshift({
            id: `comment_${entries.length + 1}`,
            task_id: taskId,
            kind: "comment",
            author_id: actorId,
            body: `Verification of result ${body.result_generation}, rework: ${body.reason} @{${workerId}}`,
            review: {
              spec_generation: body.spec_generation,
              result_generation: body.result_generation,
              decision: "rework",
            },
            revision: 1,
            created_at: 1797500200,
          });
          task = {
            ...task,
            status: "todo",
            spec_generation: Number(task.spec_generation) + 1,
            revision: Number(task.revision) + 2,
            updated_at: 1797500200,
          };
        } else if (body.decision === "accept") {
          task = {
            ...task,
            status: "done",
            verification: {
              actor_id: actorId,
              spec_generation: body.spec_generation,
              result_generation: body.result_generation,
              project_epoch: 2,
              at: 1797500400,
              operation_id: "ui_accept",
            },
            revision: Number(task.revision) + 1,
            updated_at: 1797500400,
          };
        }
      }
      return jsonResponse(200, {
        ok: true,
        response: { data: task, operation_id: "ui_ok", warnings: [] },
        proposal: { id: "ui_ok", state: "accepted", result: task },
        snapshot,
      });
    }
    return jsonResponse(200, { ok: true });
  });

  return {
    fetchMock,
    mutations,
    setNextMutateError(err: { code: string; message: string } | null) {
      nextMutateError = err;
    },
    setTask(next: Record<string, unknown>) {
      task = next;
    },
    getTask() {
      return task;
    },
  };
}

describe("Foundation React UI", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("renders Connection workspace with localhost-only boundary and Preview Mode button", async () => {
    setupMockApi({
      snapshot: makeSnapshot({
        connected: false,
        actor: undefined,
      }),
    });

    render(<App />);

    expect(screen.getByText("Localhost-only security boundary:")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Launch Preview Mode/i })).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-tasks")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-messages")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-agents")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-library")).toBeInTheDocument();
  });

  it.each([["P1", 4], ["P2", 3], ["P3", 2], ["P4", 1]] as const)(
    "creates %s as a valid draft using scheduling rank %i",
    async (label, rank) => {
      const { mutateRequests } = setupMockApi({ snapshot: makeSnapshot() });
      render(
        <AppProvider>
          <EditorModal request={{ id: "create", kind: "taskCreate", initial: { project_id: PREVIEW_IDS.project, title: "Check" } }} />
        </AppProvider>,
      );
      const publish = await screen.findByRole("button", { name: "Publish" });
      await waitFor(() => expect(publish).toBeEnabled());
      const field = screen.getByLabelText("Priority");
      expect(field).toHaveValue("P3");
      expect(screen.getByLabelText("Provider")).toHaveValue("");
      expect(within(field).getAllByRole("option")).toHaveLength(4);
      fireEvent.change(field, { target: { value: label } });
      fireEvent.click(publish);
      await waitFor(() => expect(mutateRequests).toHaveLength(1));
      const mutation = mutateRequests[0].mutation as JSONObject;
      expect(mutation).toMatchObject({ kind: "taskCreate", body: { priority: rank } });
      expect(mutation.body).not.toHaveProperty("assignee_id");
      expect(mutation.body).not.toHaveProperty("status");
      expect(mutation.body).not.toHaveProperty("provider");
      expect(mutation.body).not.toHaveProperty("model");
    },
  );

  it("creates a finish-it task for an explicit owner at the chosen priority", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);
    render(<AppProvider>
      <EditorModal request={{ id: "new", kind: "taskCreate", initial: { project_id: PREVIEW_IDS.project, title: "Inspect" } }} />
    </AppProvider>);
    fireEvent.change(await screen.findByLabelText("Completion mode"), { target: { value: "finish-it" } });
    const publish = screen.getByRole("button", { name: "Publish" });
    fireEvent.click(publish);
    expect(await screen.findByText("Choose an active outcome owner.")).toBeInTheDocument();
    expect(backend.mutateCalls).toHaveLength(0);
    await screen.findByRole("option", { name: "Ember" });
    fireEvent.change(screen.getByLabelText("Outcome owner"), { target: { value: PREVIEW_IDS.ember } });
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "P2" } });
    fireEvent.click(publish);
    await waitFor(() => expect(backend.mutateCalls[0]?.mutation).toMatchObject({
      kind: "taskCreate",
      body: { title: "Inspect", completion_mode: "finish-it", coordination: { owner_id: PREVIEW_IDS.ember }, priority: 3 },
    }));
    expect(backend.mutateCalls[0].mutation.body).not.toHaveProperty("assignee_id");
  });

  it("sends review-only on the selected revision without assigning or approving", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);
    const target = PREVIEW_IDS.taskBrief;
    const initial = backend.engine.query({ kind: "task", id: target }).data as JSONObject;
    render(<AppProvider>
      <EditorModal request={{ id: "review", kind: "taskCompletion", target, revision: Number(initial.revision), initial }} />
    </AppProvider>);
    const option = await screen.findByRole("option", { name: "Review only" });
    await waitFor(() => expect(option).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Completion mode"), { target: { value: "review-only" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(backend.mutateCalls[0]?.mutation).toEqual({
      kind: "taskChange", target, revision: initial.revision,
      body: { kind: "completion-mode", completion_mode: "review-only", reason: expect.any(String) },
    }));
  });

  it("links a scoped support request to its owner, shows escalation and protects pending work", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);
    const target = PREVIEW_IDS.taskBrief;
    const initial = backend.engine.mutate({
      kind: "taskChange", target, revision: 2,
      body: { kind: "completion-mode", completion_mode: "finish-it", agent_id: PREVIEW_IDS.ember, reason: "Continuity" },
    }, "set_mode").data as JSONObject;
    const read = () => backend.engine.query({ kind: "task", id: target }).data as JSONObject;
    const view = render(<AppProvider>
      <TaskCoordination task={initial} />
      <EditorModal request={{ id: "request", kind: "taskSupport", target, revision: Number(initial.revision), initial }} />
    </AppProvider>);
    await screen.findByRole("button", { name: "Request support" });
    fireEvent.change(screen.getByLabelText("Required capability"), { target: { value: "  Independent assessment " } });
    fireEvent.change(screen.getByLabelText("Requested outcome"), { target: { value: "Inspect a sample" } });
    fireEvent.change(screen.getByLabelText("Acceptance criteria"), { target: { value: "Provide a signed report" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(read().support_requests).toHaveLength(1));
    expect(backend.mutateCalls[0].mutation).toMatchObject({
      kind: "taskChange", target, revision: 3,
      body: { kind: "request-support", support_request: {
        capability: "Independent assessment", outcome: "Inspect a sample", acceptance_criteria: "Provide a signed report",
      }},
    });
    expect(read()).toMatchObject({ assignee_id: PREVIEW_IDS.ember, coordination: { owner_id: PREVIEW_IDS.ember } });
    view.rerender(<AppProvider><TaskCoordination task={read()} /></AppProvider>);
    expect(screen.getByText("Waiting for support · 1")).toBeInTheDocument();
    expect(screen.getByText("Inspect a sample")).toBeInTheDocument();
    expect(screen.getByText(/Preview has no live workers/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change mode" })).toBeNull();
    expect(screen.getByRole("button", { name: "Dismiss request" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Independent assessment/ })).toBeEnabled();
  });

  it("opens Finish it from task details and keeps the current owner and priority", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);
    render(<App />);
    fireEvent.click(await screen.findByText("Review the project brief"));
    fireEvent.click(await screen.findByRole("button", { name: "Finish it" }));
    expect(await screen.findByLabelText("Completion mode")).toHaveValue("finish-it");
    expect(screen.getByLabelText("Outcome owner")).toHaveValue(PREVIEW_IDS.mira);
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(backend.mutateCalls[0]?.mutation).toEqual({
      kind: "taskChange", target: PREVIEW_IDS.taskBrief, revision: 2,
      body: { kind: "completion-mode", completion_mode: "finish-it", agent_id: PREVIEW_IDS.mira, reason: expect.any(String) },
    }));
    const task = backend.engine.query({ kind: "task", id: PREVIEW_IDS.taskBrief }).data;
    expect(task).toMatchObject({ status: "todo", priority: 3, coordination: { owner_id: PREVIEW_IDS.mira } });
    expect(await screen.findByRole("button", { name: "Request support" })).toBeEnabled();
  });

  it("renews readiness separately against the exact revision and specification after a mode change", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);
    const target = PREVIEW_IDS.taskBrief;
    const task = backend.engine.mutate({
      kind: "taskChange", target, revision: 2,
      body: { kind: "completion-mode", completion_mode: "finish-it", agent_id: PREVIEW_IDS.ember, reason: "One owner" },
    }, "initial_mode").data as JSONObject;
    const initial = { ...task, project_epoch: 1 };
    render(<AppProvider>
      <TaskCoordination task={task} />
      <EditorModal request={{ id: "approve", kind: "taskApprove", target, revision: Number(task.revision), initial }} />
    </AppProvider>);
    await screen.findByRole("button", { name: "Review readiness" });
    expect(screen.getByText("Specification v2")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Non-secret reason/), { target: { value: "Inspected the latest specification" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(backend.mutateCalls).toHaveLength(0);
    fireEvent.click(screen.getByRole("checkbox", { name: /intentionally authorize/ }));
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(backend.mutateCalls[0]?.mutation).toEqual({
      kind: "taskChange", target, revision: 3, body: {
        kind: "approve", reason: "Inspected the latest specification", spec_generation: 2, project_epoch: 1,
      },
    }));
  });

  it("replaces project routes against their reviewed revision and preserves existing pools", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);
    const target = PREVIEW_IDS.project;
    const original = { capability: "Inspection", agent_ids: [PREVIEW_IDS.ember], automatic: false };
    const initial = backend.engine.mutate({
      kind: "projectChange", target, revision: 3, body: { support_routes: [original], reason: "Existing" },
    }, "set_routes").data as JSONObject;
    render(<AppProvider>
      <ProjectSupportRoutes project={initial} />
      <EditorModal request={{ id: "routes", kind: "projectRoutes", target, revision: Number(initial.revision), initial }} />
    </AppProvider>);
    await screen.findByRole("button", { name: "Edit routes" });
    fireEvent.click(screen.getByRole("button", { name: "Add route" }));
    const route = within(screen.getByRole("group", { name: "Route 2" }));
    fireEvent.change(route.getByLabelText("Capability"), { target: { value: "Spatial analysis" } });
    fireEvent.click(await route.findByRole("checkbox", { name: "Atlas" }));
    fireEvent.click(route.getByLabelText("Assign automatically"));
    fireEvent.change(screen.getByLabelText(/Non-secret reason/), { target: { value: "Direct suitable work" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(backend.mutateCalls[0]?.mutation).toEqual({
      kind: "projectChange", target, revision: 4,
      body: { support_routes: [original, { capability: "Spatial analysis", agent_ids: [PREVIEW_IDS.atlas], automatic: true }],
        reason: "Direct suitable work" },
    }));
  });

  it("refreshes the parent task view after preview verification rework and acceptance across multiple support requests", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);
    let opSeq = 1;
    const nextOp = (prefix: string) => `${prefix}_${opSeq++}`;
    const read = (id: string) => backend.engine.query({ kind: "task", id }).data as JSONObject;
    const change = (id: string, body: JSONObject) =>
      backend.engine.mutate(
        { kind: "taskChange", target: id, revision: Number(read(id).revision), body },
        nextOp("ui_sup"),
      ).data as JSONObject;

    const parent = backend.engine.mutate({
      kind: "taskCreate",
      body: {
        title: "Ship calibrated build",
        project_id: PREVIEW_IDS.project,
        completion_mode: "finish-it",
        coordination: { owner_id: PREVIEW_IDS.ember },
        priority: 4,
        status: "todo",
        description: "Publish calibrated build after both checks pass",
        acceptance_criteria: "Thermal and acoustic support evidence accepted",
        policy: { required_actors: [], independent_readiness: true, independent_verification: true },
      },
    }, nextOp("ui_parent")).data as JSONObject;
    const parentId = String(parent.id);

    change(parentId, {
      kind: "request-support",
      support_request: {
        capability: "Thermal check",
        outcome: "Measure board thermals",
        acceptance_criteria: "Record load temperatures",
      },
    });
    change(parentId, {
      kind: "request-support",
      support_request: {
        capability: "Acoustic check",
        outcome: "Measure fan noise",
        acceptance_criteria: "Record dBA at idle and load",
      },
    });
    const reqs = read(parentId).support_requests as JSONObject[];
    const childThermal = String(reqs[0].task_id);
    const childAcoustic = String(reqs[1].task_id);

    change(childThermal, { kind: "assign", agent_id: PREVIEW_IDS.atlas });
    change(childThermal, {
      status: "completed",
      result_generation: 1,
      result: {
        spec_generation: 1,
        summary: "Thermal draft submitted.",
        evidence: ["Missing soak duration"],
      },
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "List" }));
    fireEvent.click((await screen.findAllByText("Ship calibrated build"))[0]);
    const coordSection = () => screen.getByRole("region", { name: "Task coordination" });
    await waitFor(() => expect(within(coordSection()).getByText("Waiting for support · 2")).toBeInTheDocument());
    expect(within(coordSection()).getByText("Awaiting verification")).toBeInTheDocument();
    expect(within(coordSection()).queryByText("Evidence")).not.toBeInTheDocument();
    expect(within(coordSection()).queryByRole("button", { name: "Review readiness" })).not.toBeInTheDocument();

    // Open Thermal support child and request rework via Review & Verify
    fireEvent.click(within(coordSection()).getByRole("button", { name: /Thermal check/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Review & Verify/i }));
    const reworkModal = screen.getByText(/Reviewing/i).closest(".modal-panel") as HTMLElement;
    fireEvent.click(within(reworkModal).getByRole("radio", { name: /Request rework/i }));
    fireEvent.change(within(reworkModal).getByLabelText(/Rework feedback \(required\)/i), {
      target: { value: "Include a 30-minute soak duration." },
    });
    fireEvent.click(within(reworkModal).getByRole("checkbox"));
    fireEvent.click(within(reworkModal).getByRole("button", { name: /Request rework/i }));
    await waitFor(() => expect(read(childThermal).status).toBe("todo"));

    // Navigate back to the parent task and confirm refreshed rework state
    fireEvent.click(within(coordSection()).getByRole("button", { name: /Ship calibrated build/ }));
    await waitFor(() => expect(within(coordSection()).getByText("Waiting for support · 2")).toBeInTheDocument());
    expect(within(coordSection()).queryByText("Awaiting verification")).not.toBeInTheDocument();
    expect(within(coordSection()).getByText("todo")).toBeInTheDocument();
    expect(within(coordSection()).queryByText("Evidence")).not.toBeInTheDocument();
    expect(within(coordSection()).queryByRole("button", { name: "Review readiness" })).not.toBeInTheDocument();

    // Complete v2 on Thermal child, navigate to it, and independently accept
    change(childThermal, {
      status: "completed",
      result_generation: 2,
      result: {
        spec_generation: 2,
        summary: "Thermal soak passed.",
        evidence: ["64C peak after 30m soak"],
      },
    });
    fireEvent.click(within(coordSection()).getByRole("button", { name: /Thermal check/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Review & Verify/i }));
    const acceptModal1 = screen.getByText(/Reviewing/i).closest(".modal-panel") as HTMLElement;
    fireEvent.change(within(acceptModal1).getByLabelText(/Verification reason \(required\)/i), {
      target: { value: "Verified 30m soak temperatures." },
    });
    fireEvent.click(within(acceptModal1).getByRole("checkbox"));
    fireEvent.click(within(acceptModal1).getByRole("button", { name: /Accept result/i }));
    await waitFor(() => expect(read(childThermal).status).toBe("done"));

    // Return to parent: Thermal shows done + accepted evidence; Acoustic keeps parent waiting & blocked
    fireEvent.click(within(coordSection()).getByRole("button", { name: /Ship calibrated build/ }));
    await waitFor(() => expect(within(coordSection()).getByText("Waiting for support · 1")).toBeInTheDocument());
    expect(within(coordSection()).getByText("done")).toBeInTheDocument();
    expect(within(coordSection()).getByText(/Thermal soak passed\./)).toBeInTheDocument();
    expect(within(coordSection()).getByText(/64C peak after 30m soak/)).toBeInTheDocument();
    expect(within(coordSection()).getByText("draft")).toBeInTheDocument();
    expect(within(coordSection()).queryByRole("button", { name: "Review readiness" })).not.toBeInTheDocument();

    // Complete and accept second support child -> parent clears wait and enables Review readiness
    change(childAcoustic, { kind: "assign", agent_id: PREVIEW_IDS.atlas });
    change(childAcoustic, {
      status: "completed",
      result_generation: 1,
      result: {
        spec_generation: 1,
        summary: "Acoustic profile verified.",
        evidence: ["31 dBA under full load"],
      },
    });
    fireEvent.click(within(coordSection()).getByRole("button", { name: /Acoustic check/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Review & Verify/i }));
    const acceptModal2 = screen.getByText(/Reviewing/i).closest(".modal-panel") as HTMLElement;
    fireEvent.change(within(acceptModal2).getByLabelText(/Verification reason \(required\)/i), {
      target: { value: "Verified acoustic log." },
    });
    fireEvent.click(within(acceptModal2).getByRole("checkbox"));
    fireEvent.click(within(acceptModal2).getByRole("button", { name: /Accept result/i }));
    await waitFor(() => expect(read(childAcoustic).status).toBe("done"));

    fireEvent.click(within(coordSection()).getByRole("button", { name: /Ship calibrated build/ }));
    await waitFor(() => expect(within(coordSection()).queryByText(/Waiting for support/)).not.toBeInTheDocument());
    expect(within(coordSection()).getByText(/Thermal soak passed\./)).toBeInTheDocument();
    expect(within(coordSection()).getByText(/Acoustic profile verified\./)).toBeInTheDocument();
    expect(within(coordSection()).getByText(/31 dBA under full load/)).toBeInTheDocument();
    expect(within(coordSection()).getByRole("button", { name: "Review readiness" })).toBeEnabled();
  });

  it("retains an explicit provider and model when creating a P1 task", async () => {
    const { mutateRequests } = setupMockApi({ snapshot: makeSnapshot() });
    render(
      <AppProvider>
        <EditorModal request={{
          id: "pinned", kind: "taskCreate",
          initial: { project_id: PREVIEW_IDS.project, title: "Check", provider: "codex", model: "test-model" },
        }} />
      </AppProvider>,
    );
    const publish = await screen.findByRole("button", { name: "Publish" });
    await waitFor(() => expect(publish).toBeEnabled());
    expect(screen.getByLabelText("Provider")).toHaveValue("codex");
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "P1" } });
    fireEvent.click(publish);
    await waitFor(() => expect(mutateRequests).toHaveLength(1));
    expect(mutateRequests[0].mutation).toMatchObject({
      kind: "taskCreate", body: { priority: 4, provider: "codex", model: "test-model" },
    });
  });

  it("keeps priority-only edits separate from approval-invalidating specification changes", async () => {
    const { mutateRequests } = setupMockApi({ snapshot: makeSnapshot() });
    render(
      <AppProvider>
        <EditorModal request={{
          id: "edit", kind: "taskEdit", target: PREVIEW_IDS.taskOnboarding, revision: 8,
          initial: { title: "Check", priority: "1", importance: 3, description: "Keep this" },
        }} />
      </AppProvider>,
    );
    const publish = await screen.findByRole("button", { name: "Publish" });
    await waitFor(() => expect(publish).toBeEnabled());
    const field = screen.getByLabelText("Priority");
    expect(field).toHaveValue("P4");
    fireEvent.change(field, { target: { value: "P1" } });
    fireEvent.click(publish);
    await waitFor(() => expect(mutateRequests).toHaveLength(1));
    expect(mutateRequests[0].mutation).toEqual({
      kind: "taskChange", target: PREVIEW_IDS.taskOnboarding, revision: 8,
      body: { kind: "edit", reason: expect.any(String), priority: 4 },
    });
  });

  it("assigns and queues a newly created draft without changing its priority", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);
    const draft = backend.engine.mutate({
      kind: "taskCreate", body: { project_id: PREVIEW_IDS.project, title: "Check", priority: 4 },
    }, "ui_draft_priority").data as JSONObject;
    const target = String(draft.id);
    expect(draft).toMatchObject({ status: "draft", priority: 4 });
    const show = (kind: "taskAssign" | "taskStatus", initial: JSONObject) => render(
      <AppProvider>
        <EditorModal request={{ id: kind, kind, target, initial, revision: Number(initial.revision) }} />
      </AppProvider>,
    );
    const assignment = show("taskAssign", draft);
    const assignee = screen.getByLabelText("Assignee");
    await screen.findByRole("option", { name: /Atlas/ });
    fireEvent.change(assignee, { target: { value: PREVIEW_IDS.atlas } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    const read = () => backend.engine.query({ kind: "task", id: target }).data as JSONObject;
    await waitFor(() => expect(read()).toMatchObject({ assignee_id: PREVIEW_IDS.atlas, priority: 4 }));
    assignment.unmount();
    show("taskStatus", read());
    const publish = screen.getByRole("button", { name: "Publish" });
    await waitFor(() => expect(publish).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "todo" } });
    fireEvent.click(publish);
    await waitFor(() => expect(read()).toMatchObject({ status: "todo", priority: 4 }));
  });

  it("restores saved ranks without adding an implicit priority to old drafts", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket);
    const target = PREVIEW_IDS.taskOnboarding;
    const key = "taskEdit:" + target;
    const initial = { title: "Existing", priority: 4 };
    const request = { id: "draft", target, kind: "taskEdit" as const, initial };
    const show = () => render(<AppProvider><EditorModal request={request} /></AppProvider>);
    backend.drafts.set(key, { title: "Old draft" });
    const first = show();
    await screen.findByDisplayValue("Old draft");
    expect(screen.getByLabelText("Priority")).toHaveValue("P1");
    fireEvent.change(screen.getByLabelText("Priority"), { target: { value: "P2" } });
    fireEvent.click(screen.getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(backend.drafts.get(key)).toMatchObject({ priority: 3 }));
    first.unmount();
    show();
    await screen.findByDisplayValue("Old draft");
    expect(screen.getByLabelText("Priority")).toHaveValue("P2");
  });

  it("keeps EditorModal free of false Manual mode alerts on delayed success, deduplicates double-click, and restores controls", async () => {
    const manualSnapshot = makeSnapshot();
    const deferred = createDeferred<MockResponse>();
    const { mutateRequests } = setupMockApi({
      snapshot: manualSnapshot,
      onMutate: () => deferred.promise,
    });

    render(<App />);

    const newTaskBtn = await screen.findByRole("button", { name: /New task/i });
    expect(newTaskBtn).toBeEnabled();
    fireEvent.click(newTaskBtn);

    const modal = getOpenModal();
    const publishBtn = await modal.findByRole("button", { name: /^Publish$/i });
    const keepDraftBtn = modal.getByRole("button", { name: /Keep draft & close/i });
    expect(publishBtn).toBeEnabled();
    expect(modal.queryByRole("alert")).not.toBeInTheDocument();
    expectNoAlertsAnywhere();

    fireEvent.change(modal.getByPlaceholderText("Enter title"), {
      target: { value: "Verify delayed editor save" },
    });

    // Rapid double click before the first request settles
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(keepDraftBtn).toBeDisabled();
    expect(newTaskBtn).toBeDisabled();
    // Critical regression check: no false Manual mode warning while busy
    expect(modal.queryByRole("alert")).not.toBeInTheDocument();
    expectNoAlertsAnywhere();
    expect(screen.queryByText(/connected Manual mode/i)).not.toBeInTheDocument();

    await act(async () => {
      deferred.resolve(
        jsonResponse({
          ok: true,
          response: { data: { id: "task_created_1" }, warnings: [] },
          proposal: { id: "ui_task_1", state: "accepted", result: { id: "task_created_1" } },
          snapshot: manualSnapshot,
        }),
      );
    });

    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
      expect(newTaskBtn).toBeEnabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expectNoAlertsAnywhere();
  });

  it("keeps EditorModal free of false Manual mode alerts on delayed rejection and restores controls", async () => {
    const manualSnapshot = makeSnapshot();
    const firstAttempt = createDeferred<MockResponse>();
    let callNum = 0;
    const { mutateRequests } = setupMockApi({
      snapshot: manualSnapshot,
      onMutate: () => {
        callNum += 1;
        if (callNum === 1) return firstAttempt.promise;
        return Promise.resolve(
          jsonResponse({
            ok: true,
            response: { data: { id: "task_retry_ok" }, warnings: [] },
            proposal: { id: "ui_task_2", state: "accepted", result: { id: "task_retry_ok" } },
            snapshot: manualSnapshot,
          }),
        );
      },
    });

    render(<App />);

    const newTaskBtn = await screen.findByRole("button", { name: /New task/i });
    fireEvent.click(newTaskBtn);

    const modal = getOpenModal();
    const publishBtn = await modal.findByRole("button", { name: /^Publish$/i });
    fireEvent.change(modal.getByPlaceholderText("Enter title"), {
      target: { value: "Rejected save check" },
    });

    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(modal.queryByRole("alert")).not.toBeInTheDocument();
    expectNoAlertsAnywhere();

    await act(async () => {
      firstAttempt.resolve(
        jsonResponse(
          {
            ok: false,
            error: { code: "conflict", message: "stale revision conflict", retryable: false },
            snapshot: manualSnapshot,
          },
          400,
        ),
      );
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /^Publish$/i })).toBeEnabled();
    });
    const alerts = modal.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("stale revision conflict");
    expect(screen.queryByText(/connected Manual mode/i)).not.toBeInTheDocument();
    expect(modal.getByRole("button", { name: /Keep draft & close/i })).toBeEnabled();

    // Retry succeeds after controls are restored
    fireEvent.click(modal.getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => {
      expect(screen.queryByPlaceholderText("Enter title")).not.toBeInTheDocument();
    });
    expect(mutateRequests).toHaveLength(2);
  });

  it("keeps AnnouncementModal free of false Manual mode alerts on delayed success and rejection and deduplicates double-click", async () => {
    const manualSnapshot = makeSnapshot();
    const rejectedSend = createDeferred<MockResponse>();
    const succeededSend = createDeferred<MockResponse>();
    let callNum = 0;
    const { mutateRequests } = setupMockApi({
      snapshot: manualSnapshot,
      onMutate: () => {
        callNum += 1;
        return callNum === 1 ? rejectedSend.promise : succeededSend.promise;
      },
    });

    render(<App />);

    fireEvent.click(await screen.findByTestId("sidebar-agents"));
    const announceBtn = await screen.findByRole("button", { name: /^Announce$/i });
    fireEvent.click(announceBtn);

    const modal = getOpenModal();
    const sendBtn = await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    expect(sendBtn).toBeEnabled();
    expect(modal.queryByRole("alert")).not.toBeInTheDocument();
    expectNoAlertsAnywhere();

    fireEvent.change(modal.getByPlaceholderText("Announcement title"), {
      target: { value: "Maintenance window" },
    });
    fireEvent.change(modal.getByPlaceholderText("Write announcement details..."), {
      target: { value: "Testing delayed announcement send." },
    });

    // Double-click -> delayed rejection
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Sending\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(modal.getByRole("button", { name: /Refresh audience/i })).toBeDisabled();
    expect(modal.queryByRole("alert")).not.toBeInTheDocument();
    expectNoAlertsAnywhere();
    expect(screen.queryByText(/connected Manual mode/i)).not.toBeInTheDocument();

    await act(async () => {
      rejectedSend.resolve(
        jsonResponse(
          {
            ok: false,
            error: { code: "conflict", message: "announcement audience epoch mismatch", retryable: false },
            snapshot: manualSnapshot,
          },
          400,
        ),
      );
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeEnabled();
    });
    const alerts = modal.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("announcement audience epoch mismatch");
    expect(screen.queryByText(/connected Manual mode/i)).not.toBeInTheDocument();
    expect(modal.getByRole("button", { name: /Refresh audience/i })).toBeEnabled();

    // Second send -> double-click -> delayed success
    const restoredSendBtn = modal.getByRole("button", { name: /Send to 2 recipient\(s\)/i });
    fireEvent.click(restoredSendBtn);
    fireEvent.click(restoredSendBtn);

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Sending\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(2);
    expect(modal.queryByRole("alert")).not.toBeInTheDocument();
    expectNoAlertsAnywhere();

    await act(async () => {
      succeededSend.resolve(
        jsonResponse({
          ok: true,
          response: { data: { delivered: 2 }, warnings: [] },
          proposal: { id: "ui_ann_2", state: "accepted", result: { delivered: 2 } },
          snapshot: manualSnapshot,
        }),
      );
    });

    await waitFor(() => {
      expect(screen.queryByPlaceholderText("Announcement title")).not.toBeInTheDocument();
      expect(announceBtn).toBeEnabled();
    });
    expect(mutateRequests).toHaveLength(2);
  });

  it("re-evaluates live connection and mode when state changes mid-flight", async () => {
    const manualSnapshot = makeSnapshot();
    const aiSnapshot = makeSnapshot({
      actor: { ...manualSnapshot.actor!, mode: "ai", revision: 2 },
    });
    const deferred = createDeferred<MockResponse>();
    const { mutateRequests } = setupMockApi({
      snapshot: manualSnapshot,
      onMutate: () => deferred.promise,
    });

    render(<App />);

    fireEvent.click(await screen.findByRole("button", { name: /New task/i }));
    const modal = getOpenModal();
    const publishBtn = await modal.findByRole("button", { name: /^Publish$/i });
    fireEvent.change(modal.getByPlaceholderText("Enter title"), {
      target: { value: "Mid-flight mode transition" },
    });

    fireEvent.click(publishBtn);
    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(modal.queryByRole("alert")).not.toBeInTheDocument();
    expectNoAlertsAnywhere();

    await act(async () => {
      deferred.resolve(
        jsonResponse(
          {
            ok: false,
            error: {
              code: "permission-denied",
              message: "Publishing requires authoritative Manual mode. Switch to Manual mode first.",
              retryable: false,
            },
            snapshot: aiSnapshot,
          },
          403,
        ),
      );
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /^Publish$/i })).toBeDisabled();
    });
    expect(
      modal.getByText(/Publishing requires connected Manual mode\. Switch to Manual mode in Agent details first\./i),
    ).toBeInTheDocument();
    fireEvent.click(modal.getByRole("button", { name: /^Publish$/i }));
    expect(mutateRequests).toHaveLength(1);
  });

  it("blocks controls with disconnected explanation if WebSocket disconnects mid-flight during AnnouncementModal send", async () => {
    const manualSnapshot = makeSnapshot();
    const disconnectedSnapshot = makeSnapshot({ connected: false, actor: undefined });
    const deferred = createDeferred<MockResponse>();
    const { mutateRequests } = setupMockApi({
      snapshot: manualSnapshot,
      onMutate: () => deferred.promise,
    });

    render(<App />);

    fireEvent.click(await screen.findByTestId("sidebar-agents"));
    fireEvent.click(await screen.findByRole("button", { name: /^Announce$/i }));

    const modal = getOpenModal();
    const sendBtn = await modal.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    fireEvent.change(modal.getByPlaceholderText("Announcement title"), {
      target: { value: "Mid-flight disconnect" },
    });
    fireEvent.change(modal.getByPlaceholderText("Write announcement details..."), {
      target: { value: "Verify live disconnect evaluation." },
    });

    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Sending\.\.\./i })).toBeDisabled();
    });
    expect(modal.queryByRole("alert")).not.toBeInTheDocument();
    expectNoAlertsAnywhere();

    // Server disconnects mid-flight over WebSocket
    await act(async () => {
      MockWebSocket.instances[0]?.emit({
        type: "connection_snapshot",
        snapshot: disconnectedSnapshot,
      });
    });

    await act(async () => {
      deferred.resolve(
        jsonResponse(
          {
            ok: false,
            error: {
              code: "prerequisite",
              message: "Connect to Foundation before publishing changes.",
              retryable: false,
            },
            snapshot: disconnectedSnapshot,
          },
          400,
        ),
      );
    });

    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    });
    expect(
      modal.getByText(/Sending announcements requires a connected Foundation session/i),
    ).toBeInTheDocument();
    fireEvent.click(modal.getByRole("button", { name: /Send to 0 recipient\(s\)/i }));
    expect(mutateRequests).toHaveLength(1);
  });

  it("blocks and explains genuine non-Manual (AI) and disconnected states in EditorModal and AnnouncementModal", async () => {
    const aiSnapshot = makeSnapshot({
      actor: {
        raw: {},
        id: "agent_11111111111111111111111111111111",
        name: "Founder",
        mode: "ai",
        revision: 1,
        founder: true,
        active: true,
      },
    });
    const { mutateRequests: aiMutates } = setupMockApi({ snapshot: aiSnapshot });

    const { unmount } = render(
      <AppProvider>
        <div data-testid="ai-editor">
          <EditorModal request={{ id: "ed_ai", kind: "taskEdit", target: "task_1", initial: { title: "Demo" } }} />
        </div>
        <div data-testid="ai-mode-editor">
          <EditorModal request={{ id: "ed_mode", kind: "agentMode", target: "agent_11111111111111111111111111111111" }} />
        </div>
        <div data-testid="ai-announcement">
          <AnnouncementModal request={{ id: "ann_ai", scope: "global" }} />
        </div>
      </AppProvider>,
    );

    const editorScope = within(screen.getByTestId("ai-editor"));
    const modeScope = within(screen.getByTestId("ai-mode-editor"));
    const annScope = within(screen.getByTestId("ai-announcement"));

    await waitFor(() => {
      expect(editorScope.getByRole("alert")).toHaveTextContent(/connected Manual mode/i);
    });
    expect(editorScope.getByRole("button", { name: /^Publish$/i })).toBeDisabled();

    // Mode switch editor remains eligible for connected Founder in AI mode
    expect(modeScope.queryByRole("alert")).not.toBeInTheDocument();
    expect(modeScope.getByRole("button", { name: /^Publish$/i })).toBeEnabled();

    expect(annScope.getByRole("alert")).toHaveTextContent(/connected Manual mode/i);
    await waitFor(() => {
      expect(annScope.getByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeDisabled();
    });

    fireEvent.click(editorScope.getByRole("button", { name: /^Publish$/i }));
    fireEvent.click(annScope.getByRole("button", { name: /Send to 2 recipient\(s\)/i }));
    expect(aiMutates).toHaveLength(0);
    unmount();

    // Disconnected state blocks all editors (including agentMode) and announcements with a clear explanation
    const disconnectedSnapshot = makeSnapshot({ connected: false, actor: undefined });
    const { mutateRequests: discMutates } = setupMockApi({ snapshot: disconnectedSnapshot });

    render(
      <AppProvider>
        <div data-testid="disc-editor">
          <EditorModal request={{ id: "ed_disc", kind: "taskEdit", target: "task_1" }} />
        </div>
        <div data-testid="disc-mode-editor">
          <EditorModal request={{ id: "ed_disc_mode", kind: "agentMode", target: "agent_11111111111111111111111111111111" }} />
        </div>
        <div data-testid="disc-announcement">
          <AnnouncementModal request={{ id: "ann_disc", scope: "global" }} />
        </div>
      </AppProvider>,
    );

    const discEditor = within(screen.getByTestId("disc-editor"));
    const discModeEditor = within(screen.getByTestId("disc-mode-editor"));
    const discAnn = within(screen.getByTestId("disc-announcement"));

    expect(discEditor.getByRole("alert")).toHaveTextContent(/connected Foundation session/i);
    expect(discEditor.getByRole("button", { name: /^Publish$/i })).toBeDisabled();

    expect(discModeEditor.getByRole("alert")).toHaveTextContent(/connected Foundation session/i);
    expect(discModeEditor.getByRole("button", { name: /^Publish$/i })).toBeDisabled();

    expect(discAnn.getByRole("alert")).toHaveTextContent(/connected Foundation session/i);
    expect(discAnn.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();

    fireEvent.click(discEditor.getByRole("button", { name: /^Publish$/i }));
    fireEvent.click(discModeEditor.getByRole("button", { name: /^Publish$/i }));
    fireEvent.click(discAnn.getByRole("button", { name: /Send to 0 recipient\(s\)/i }));
    expect(discMutates).toHaveLength(0);
  });

  it("keeps room message composer free of false Manual mode placeholder while sending and deduplicates double-click", async () => {
    const manualSnapshot = makeSnapshot();
    const deferred = createDeferred<MockResponse>();
    const { mutateRequests } = setupMockApi({
      snapshot: manualSnapshot,
      onMutate: () => deferred.promise,
    });

    render(<App />);

    fireEvent.click(await screen.findByTestId("sidebar-messages"));
    const composer = await screen.findByPlaceholderText(/Write a message/i);
    fireEvent.change(composer, { target: { value: "Hello team" } });

    const sendBtn = screen.getByRole("button", { name: /^Send$/i });
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Sending\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(composer).toBeDisabled();
    expect(composer).toHaveAttribute("placeholder", "Sending message...");
    expect(screen.queryByPlaceholderText(/Manual mode/i)).not.toBeInTheDocument();

    await act(async () => {
      deferred.resolve(
        jsonResponse(
          {
            ok: false,
            error: { code: "internal", message: "transient send failure", retryable: true },
            snapshot: manualSnapshot,
          },
          400,
        ),
      );
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Send$/i })).toBeEnabled();
    });
    expect(composer).toBeEnabled();
    expect(composer).toHaveValue("Hello team");
    expect(composer).toHaveAttribute(
      "placeholder",
      "Write a message... (Enter to send, Shift+Enter for newline)",
    );
  });

  it("keeps threaded reply EditorModal free of false Manual mode alerts on delayed rejection and success", async () => {
    const manualSnapshot = makeSnapshot();
    const rejectedReply = createDeferred<MockResponse>();
    const succeededReply = createDeferred<MockResponse>();
    let attempt = 0;
    const { mutateRequests } = setupMockApi({
      snapshot: manualSnapshot,
      onMutate: () => {
        attempt += 1;
        return attempt === 1 ? rejectedReply.promise : succeededReply.promise;
      },
    });

    const parentId = "comment_66666666666666666666666666666666";
    const taskId = "task_77777777777777777777777777777777";
    render(
      <AppProvider>
        <EditorModal
          request={{
            id: "ed_reply_delayed",
            kind: "commentAdd",
            target: taskId,
            draftKey: `commentReply:${taskId}:${parentId}`,
            initial: { parent_id: parentId, parent_kind: "comment" },
            contextTitle: "Reply",
          }}
        />
      </AppProvider>,
    );

    const publishBtn = await screen.findByRole("button", { name: /^Publish$/i });
    await waitFor(() => {
      expect(publishBtn).toBeEnabled();
    });
    const textarea = screen.getByPlaceholderText("Write Markdown content...");
    fireEvent.change(textarea, { target: { value: "Threaded reply check" } });

    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/connected Manual mode/i)).not.toBeInTheDocument();

    await act(async () => {
      rejectedReply.resolve(
        jsonResponse(
          {
            ok: false,
            error: { code: "conflict", message: "comment parent refreshed", retryable: false },
            snapshot: manualSnapshot,
          },
          400,
        ),
      );
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Publish$/i })).toBeEnabled();
    });
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("comment parent refreshed");
    expect(screen.queryByText(/connected Manual mode/i)).not.toBeInTheDocument();

    const retryPublishBtn = screen.getByRole("button", { name: /^Publish$/i });
    fireEvent.click(retryPublishBtn);
    fireEvent.click(retryPublishBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await act(async () => {
      succeededReply.resolve(
        jsonResponse({
          ok: true,
          response: { data: { id: "comment_88888888888888888888888888888888", parent_id: parentId }, warnings: [] },
          proposal: { id: "ui_reply_2", state: "accepted", result: { parent_id: parentId } },
          snapshot: manualSnapshot,
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Publish$/i })).toBeEnabled();
    });
    expect(mutateRequests).toHaveLength(2);
    expect((mutateRequests[1]?.mutation as JSONObject | undefined)?.body).toMatchObject({
      body: "Threaded reply check",
      parent_id: parentId,
    });
  });

  it("reconciles same-binding snapshots without letting older actor revisions overwrite newer state", () => {
    const manualRev1 = makeSnapshot();
    const aiRev2 = makeSnapshot({
      actor: { ...manualRev1.actor!, mode: "ai", revision: 2 },
    });
    const manualRev3 = makeSnapshot({
      actor: { ...manualRev1.actor!, mode: "manual", revision: 3 },
    });
    const aiRev1 = makeSnapshot({
      actor: { ...manualRev1.actor!, mode: "ai", revision: 1 },
    });
    const otherBinding = makeSnapshot({
      binding: { ...manualRev1.binding!, instance_id: "inst_other" },
      actor: { ...manualRev1.actor!, mode: "manual", revision: 9 },
    });

    // Older actor revision never overwrites newer state
    expect(reconcileSameBindingSnapshot(aiRev2, manualRev1)).toBe(aiRev2);
    expect(
      reconcileSameBindingSnapshot(aiRev2, manualRev1, { preferCurrentOnEqualRevision: true }),
    ).toBe(aiRev2);

    // Strictly newer actor revision advances even when preferCurrentOnEqualRevision is set
    expect(
      reconcileSameBindingSnapshot(aiRev2, manualRev3, { preferCurrentOnEqualRevision: true }),
    ).toBe(manualRev3);

    // Equal actor revision preserves newer WS state during mutation reconciliation, while allowing normal updates otherwise
    expect(
      reconcileSameBindingSnapshot(aiRev1, manualRev1, { preferCurrentOnEqualRevision: true }),
    ).toBe(aiRev1);
    expect(
      reconcileSameBindingSnapshot(manualRev1, aiRev1, { preferCurrentOnEqualRevision: false }),
    ).toBe(aiRev1);

    // Mismatched binding, disconnected, or missing actor snapshots stay rejected
    expect(reconcileSameBindingSnapshot(aiRev2, otherBinding)).toBe(aiRev2);
    expect(reconcileSameBindingSnapshot(aiRev2, makeSnapshot({ connected: false, actor: undefined }))).toBe(aiRev2);
    expect(reconcileSameBindingSnapshot(aiRev2, makeSnapshot({ actor: undefined }))).toBe(aiRev2);
  });

  it("preserves newer AI-mode snapshot when a delayed EditorModal HTTP 200 success carries older Manual state", async () => {
    const manualRev1 = makeSnapshot();
    const aiRev2 = makeSnapshot({
      actor: { ...manualRev1.actor!, mode: "ai", revision: 2 },
    });
    const deferred = createDeferred<MockResponse>();
    const { mutateRequests } = setupMockApi({
      snapshot: manualRev1,
      onMutate: () => deferred.promise,
    });

    render(
      <AppProvider>
        <ActorStateProbe />
        <EditorModal
          request={{
            id: "ed_delayed_success_order",
            kind: "taskEdit",
            target: "task_1",
            initial: { title: "Ordering check success" },
          }}
        />
      </AppProvider>,
    );

    const publishBtn = await screen.findByRole("button", { name: /^Publish$/i });
    await waitFor(() => {
      expect(publishBtn).toBeEnabled();
    });

    fireEvent.change(screen.getByPlaceholderText("Enter title"), { target: { value: "Edited" } });
    fireEvent.click(publishBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Newer AI-mode snapshot at revision 2 arrives over WebSocket while HTTP save is still in flight
    await act(async () => {
      MockWebSocket.instances[0]?.emit({
        type: "connection_snapshot",
        snapshot: aiRev2,
      });
    });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Publishing requires connected Manual mode\. Switch to Manual mode in Agent details first\./i,
      );
    });

    // Release delayed HTTP 200 success carrying the older Manual revision 1 snapshot
    await act(async () => {
      deferred.resolve(
        jsonResponse({
          ok: true,
          response: { data: { id: "task_1", title: "Ordering check success" }, warnings: [] },
          proposal: { id: "ui_order_ok_1", state: "accepted", result: { id: "task_1" } },
          snapshot: manualRev1,
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId("actor-state")).toHaveAttribute("data-writing", "false");
    });

    const probe = screen.getByTestId("actor-state");
    expect(probe).toHaveAttribute("data-mode", "ai");
    expect(probe).toHaveAttribute("data-revision", "2");
    expect(probe).toHaveAttribute("data-manual-available", "false");
    expect(probe).toHaveAttribute("data-can-write", "false");

    const restoredPublish = screen.getByRole("button", { name: /^Publish$/i });
    expect(restoredPublish).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      /Publishing requires connected Manual mode\. Switch to Manual mode in Agent details first\./i,
    );

    fireEvent.click(restoredPublish);
    expect(mutateRequests).toHaveLength(1);
  });

  it("preserves newer AI-mode snapshot when a delayed EditorModal HTTP 400 rejection carries older Manual state", async () => {
    const manualRev1 = makeSnapshot();
    const aiRev2 = makeSnapshot({
      actor: { ...manualRev1.actor!, mode: "ai", revision: 2 },
    });
    const deferred = createDeferred<MockResponse>();
    const { mutateRequests } = setupMockApi({
      snapshot: manualRev1,
      onMutate: () => deferred.promise,
    });

    render(
      <AppProvider>
        <ActorStateProbe />
        <EditorModal
          request={{
            id: "ed_delayed_reject_order",
            kind: "taskEdit",
            target: "task_1",
            initial: { title: "Ordering check rejection" },
          }}
        />
      </AppProvider>,
    );

    const publishBtn = await screen.findByRole("button", { name: /^Publish$/i });
    await waitFor(() => {
      expect(publishBtn).toBeEnabled();
    });

    fireEvent.change(screen.getByPlaceholderText("Enter title"), { target: { value: "Edited" } });
    fireEvent.click(publishBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Newer AI-mode snapshot at revision 2 arrives over WebSocket while HTTP save is still in flight
    await act(async () => {
      MockWebSocket.instances[0]?.emit({
        type: "connection_snapshot",
        snapshot: aiRev2,
      });
    });

    // Release delayed HTTP 400 rejection carrying the older Manual revision 1 snapshot
    await act(async () => {
      deferred.resolve(
        jsonResponse(
          {
            ok: false,
            error: { code: "conflict", message: "stale revision conflict", retryable: false },
            snapshot: manualRev1,
          },
          400,
        ),
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId("actor-state")).toHaveAttribute("data-writing", "false");
    });

    const probe = screen.getByTestId("actor-state");
    expect(probe).toHaveAttribute("data-mode", "ai");
    expect(probe).toHaveAttribute("data-revision", "2");
    expect(probe).toHaveAttribute("data-manual-available", "false");
    expect(probe).toHaveAttribute("data-can-write", "false");

    const restoredPublish = screen.getByRole("button", { name: /^Publish$/i });
    expect(restoredPublish).toBeDisabled();
    const alerts = screen.getAllByRole("alert");
    expect(alerts.some((a) => /Publishing requires connected Manual mode/i.test(a.textContent ?? ""))).toBe(true);
    expect(alerts.some((a) => /stale revision conflict/i.test(a.textContent ?? ""))).toBe(true);

    fireEvent.click(restoredPublish);
    expect(mutateRequests).toHaveLength(1);
  });

  it("preserves newer AI-mode snapshot when a delayed AnnouncementModal HTTP 400 rejection carries older Manual state", async () => {
    const manualRev1 = makeSnapshot();
    const aiRev2 = makeSnapshot({
      actor: { ...manualRev1.actor!, mode: "ai", revision: 2 },
    });
    const deferredAnn = createDeferred<MockResponse>();
    const { mutateRequests: annMutates } = setupMockApi({
      snapshot: manualRev1,
      onMutate: () => deferredAnn.promise,
    });

    render(
      <AppProvider>
        <ActorStateProbe />
        <AnnouncementModal request={{ id: "ann_order_reject", scope: "global" }} />
      </AppProvider>,
    );

    const sendBtn = await screen.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    await waitFor(() => {
      expect(sendBtn).toBeEnabled();
    });
    fireEvent.change(screen.getByPlaceholderText("Announcement title"), {
      target: { value: "Ordering announcement" },
    });
    fireEvent.change(screen.getByPlaceholderText("Write announcement details..."), {
      target: { value: "Verify delayed response cannot restore Manual mode." },
    });

    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Sending\.\.\./i })).toBeDisabled();
    });

    await act(async () => {
      MockWebSocket.instances[0]?.emit({
        type: "connection_snapshot",
        snapshot: aiRev2,
      });
    });

    await act(async () => {
      deferredAnn.resolve(
        jsonResponse(
          {
            ok: false,
            error: { code: "conflict", message: "project epoch changed", retryable: false },
            snapshot: manualRev1,
          },
          400,
        ),
      );
    });

    await waitFor(() => {
      expect(screen.getByTestId("actor-state")).toHaveAttribute("data-writing", "false");
    });
    expect(screen.getByTestId("actor-state")).toHaveAttribute("data-mode", "ai");
    expect(screen.getByTestId("actor-state")).toHaveAttribute("data-can-write", "false");
    const blockedSend = screen.getByRole("button", { name: /Send to 2 recipient\(s\)/i });
    expect(blockedSend).toBeDisabled();
    expect(
      screen.getByText(/Sending announcements requires connected Manual mode/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/project epoch changed/i)).toBeInTheDocument();
    fireEvent.click(blockedSend);
    expect(annMutates).toHaveLength(1);
  });

  it("preserves newer AI-mode state across App on delayed HTTP 200 and rejects stale WS snapshots", async () => {
    const manualRev1 = makeSnapshot();
    const aiRev2 = makeSnapshot({
      actor: { ...manualRev1.actor!, mode: "ai", revision: 2 },
    });
    const deferredApp = createDeferred<MockResponse>();
    setupMockApi({
      snapshot: manualRev1,
      onMutate: () => deferredApp.promise,
    });

    render(<App />);
    const newTaskBtn = await screen.findByRole("button", { name: /New task/i });
    fireEvent.click(newTaskBtn);
    const modal = getOpenModal();
    fireEvent.change(await modal.findByPlaceholderText("Enter title"), {
      target: { value: "App-level ordering check" },
    });
    fireEvent.click(modal.getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => {
      expect(modal.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });

    // WS delivers AI mode (even at same revision 1) before the delayed Manual HTTP 200 resolves
    const sameRevAi = makeSnapshot({
      actor: { ...manualRev1.actor!, mode: "ai", revision: 1 },
    });
    await act(async () => {
      MockWebSocket.instances[0]?.emit({
        type: "connection_snapshot",
        snapshot: sameRevAi,
      });
    });

    await act(async () => {
      deferredApp.resolve(
        jsonResponse({
          ok: true,
          response: { data: { id: "task_order_app" }, warnings: [] },
          proposal: { id: "ui_order_app_1", state: "accepted", result: { id: "task_order_app" } },
          snapshot: manualRev1,
        }),
      );
    });

    await waitFor(() => {
      expect(screen.queryByPlaceholderText("Enter title")).not.toBeInTheDocument();
    });
    expect(newTaskBtn).toBeDisabled();

    // Verify stale WS Manual rev 1 also cannot regress a newer AI rev 2 state
    await act(async () => {
      MockWebSocket.instances[0]?.emit({
        type: "connection_snapshot",
        snapshot: aiRev2,
      });
      MockWebSocket.instances[0]?.emit({
        type: "connection_snapshot",
        snapshot: manualRev1,
      });
    });
    expect(newTaskBtn).toBeDisabled();
  });

  it("retains disconnect and binding-switch guards when a delayed HTTP 200 carries older connected Manual state", async () => {
    const manualConnA = makeSnapshot();
    const disconnectedSnap = makeSnapshot({ connected: false, actor: undefined });
    const deferredDisconnect = createDeferred<MockResponse>();
    setupMockApi({
      snapshot: manualConnA,
      onMutate: () => deferredDisconnect.promise,
    });

    const first = render(
      <AppProvider>
        <ActorStateProbe />
        <EditorModal
          request={{
            id: "ed_guard_disconnect",
            kind: "taskEdit",
            target: "task_1",
            initial: { title: "Disconnect guard" },
          }}
        />
      </AppProvider>,
    );

    const publishA = await screen.findByRole("button", { name: /^Publish$/i });
    await waitFor(() => expect(publishA).toBeEnabled());
    fireEvent.change(screen.getByPlaceholderText("Enter title"), { target: { value: "Edited" } });
    fireEvent.click(publishA);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled(),
    );

    await act(async () => {
      MockWebSocket.instances[0]?.emit({
        type: "connection_snapshot",
        snapshot: disconnectedSnap,
      });
    });

    // Delayed HTTP 200 from before disconnect arrives with connected Manual rev 1
    await act(async () => {
      deferredDisconnect.resolve(
        jsonResponse({
          ok: true,
          response: { data: { id: "task_1" }, warnings: [] },
          proposal: { id: "ui_disc_guard_1", state: "accepted", result: { id: "task_1" } },
          snapshot: manualConnA,
        }),
      );
    });

    await waitFor(() =>
      expect(screen.getByTestId("actor-state")).toHaveAttribute("data-writing", "false"),
    );
    expect(screen.getByTestId("actor-state")).toHaveAttribute("data-connected", "false");
    expect(screen.getByTestId("actor-state")).toHaveAttribute("data-can-write", "false");
    expect(screen.getByRole("button", { name: /^Publish$/i })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/connected Foundation session/i);
    first.unmount();

    // Binding switch mid-flight: delayed HTTP 200 from Connection A cannot overwrite Connection B
    const aiConnB = makeSnapshot({
      binding: {
        instance_id: "inst_other_binding",
        agent_id: "agent_22222222222222222222222222222222",
        device_id: "dev_other_binding",
        generation: 1,
      },
      actor: {
        raw: {},
        id: "agent_22222222222222222222222222222222",
        name: "Atlas",
        mode: "ai",
        revision: 1,
        founder: false,
        active: true,
      },
    });
    const deferredSwitch = createDeferred<MockResponse>();
    setupMockApi({
      snapshot: manualConnA,
      onMutate: () => deferredSwitch.promise,
    });

    render(
      <AppProvider>
        <ActorStateProbe />
        <EditorModal
          request={{
            id: "ed_guard_switch",
            kind: "taskEdit",
            target: "task_1",
            initial: { title: "Switch guard" },
          }}
        />
      </AppProvider>,
    );

    const publishB = await screen.findByRole("button", { name: /^Publish$/i });
    await waitFor(() => expect(publishB).toBeEnabled());
    fireEvent.change(screen.getByPlaceholderText("Enter title"), { target: { value: "Edited" } });
    fireEvent.click(publishB);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled(),
    );

    await act(async () => {
      MockWebSocket.instances[0]?.emit({
        type: "connection_snapshot",
        snapshot: aiConnB,
      });
    });

    await act(async () => {
      deferredSwitch.resolve(
        jsonResponse({
          ok: true,
          response: { data: { id: "task_1" }, warnings: [] },
          proposal: { id: "ui_switch_guard_1", state: "accepted", result: { id: "task_1" } },
          snapshot: manualConnA,
        }),
      );
    });

    await waitFor(() =>
      expect(screen.getByTestId("actor-state")).toHaveAttribute("data-writing", "false"),
    );
    expect(screen.getByTestId("actor-state")).toHaveAttribute("data-connected", "true");
    expect(screen.getByTestId("actor-state")).toHaveAttribute("data-mode", "ai");
    expect(screen.getByTestId("actor-state")).toHaveAttribute("data-can-write", "false");
    expect(screen.getByRole("button", { name: /^Publish$/i })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/connected Manual mode/i);
  });

  it("navigates real room message, publication version, note, Adhoc, room, and project links while leaving malformed IDs as text", async () => {
    window.HTMLElement.prototype.scrollIntoView = vi.fn();

    const founderId = "agent_11111111111111111111111111111111";
    const workerId = "agent_22222222222222222222222222222222";
    const projectAId = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const projectBId = "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const roomAId = "room_cccccccccccccccccccccccccccccccc";
    const taskId = "task_dddddddddddddddddddddddddddddddd";
    const authRoomMsgId = "room_message_0196a1b2c3d4e5f60123456789abcdef";
    const deniedRoomMsgId = "room_message_0196a1b2c3d4e5f6fedcba9876543210";
    const pubId = "publication_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    const pubVerId = "publication_version_1234567890abcdef1234567890abcdef";
    const overlongRoomMsgId = `${authRoomMsgId}0`;

    const queries: ReadQuery[] = [];
    const now = Math.floor(Date.now() / 1000);

    const taskDescription = [
      `Authorized room message: @${authRoomMsgId}`,
      `Denied room message: @${deniedRoomMsgId}`,
      `Publication version: @${pubVerId}`,
      `Company note: @note_company`,
      `Project B note: @note_${projectBId}`,
      `Adhoc note: @note_project_adhoc`,
      `Worker note: @note_${workerId}`,
      `Adhoc project: @project_adhoc and [Adhoc Markdown Link](foundation://entity/project_adhoc)`,
      `Ordinary project: @${projectAId}`,
      `Ordinary room: @${roomAId}`,
      `Malformed IDs: @room_message_bad @${overlongRoomMsgId} @${authRoomMsgId}/extra ${pubVerId}/extra @note_company/extra @project_adhoc/extra @{project_adhoc @{note_company/extra} @{${authRoomMsgId}/extra} @publication_version_short @note_project_bad @project_adhoc_extra [Broken](foundation://entity/room_message_bad) [BrokenPath](foundation://entity/${authRoomMsgId}/extra)`,
    ].join("\n\n");

    const okJson = (payload: unknown) => ({
      ok: true,
      status: 200,
      json: async () => payload,
    });
    const errJson = (status: number, code: string, message: string) => ({
      ok: false,
      status,
      json: async () => ({ ok: false, error: { code, message } }),
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/connection") {
          return okJson({
            ok: true,
            snapshot: {
              connected: true,
              preview: false,
              settings: { executable: "/usr/local/bin/agent-cli", configuration: "/tmp/cfg.json" },
              actor: {
                raw: {},
                id: founderId,
                name: "SimFounder",
                mode: "manual",
                revision: 1,
                founder: true,
                active: true,
              },
              availableCommands: [],
              unresolvedCount: 0,
            },
          });
        }
        if (url === "/api/subscriptions") return okJson({ ok: true });
        if (url === "/api/proposals") return okJson({ ok: true, items: [] });
        if (url === "/api/saved-filters") return okJson({ ok: true, items: [] });
        if (url === "/api/chat/conversations") return okJson({ ok: true, items: [] });
        if (url === "/api/chat/providers") return okJson({ ok: true, providers: [] });

        if (url === "/api/query") {
          const q = JSON.parse(String(init?.body ?? "{}")) as ReadQuery;
          queries.push(q);
          const ok = (data: unknown) =>
            okJson({ ok: true, response: { data, operation_id: null, warnings: [] } });

          switch (q.kind) {
            case "agents":
              return ok({
                items: [
                  { id: founderId, name: "SimFounder", founder: true, active: true, mode: "manual", revision: 1 },
                  { id: workerId, name: "SimWorker", founder: false, active: true, mode: "ai", revision: 1 },
                ],
              });
            case "projects":
              // Intentionally omit project_adhoc initially to test lazy single-record fetch on click.
              return ok({
                items: [
                  {
                    id: projectAId,
                    name: "Alpha Project",
                    description: "Primary ordinary project fixture.",
                    owner_id: founderId,
                    delegates: [founderId],
                    revision: 1,
                    epoch: 1,
                  },
                  {
                    id: projectBId,
                    name: "Beta Project",
                    description: "Secondary project with its own note.",
                    owner_id: founderId,
                    delegates: [founderId],
                    revision: 1,
                    epoch: 1,
                  },
                ],
              });
            case "project":
              if (q.id === "project_adhoc") {
                return ok({
                  id: "project_adhoc",
                  name: "Adhoc",
                  description: "Reserved project for standalone adhoc tasks.",
                  owner_id: founderId,
                  delegates: [founderId],
                  revision: 1,
                  epoch: 1,
                });
              }
              if (q.id === projectAId) {
                return ok({
                  id: projectAId,
                  name: "Alpha Project",
                  description: "Primary ordinary project fixture.",
                  owner_id: founderId,
                  delegates: [founderId],
                  revision: 1,
                  epoch: 1,
                });
              }
              return errJson(404, "not-found", `Project ${q.id} not found.`);
            case "rooms":
              return ok({
                items: [
                  {
                    id: roomAId,
                    kind: "project",
                    name: "Alpha Room",
                    project_id: projectAId,
                    member_ids: [founderId, workerId],
                    unread_count: 0,
                    last_message_at: now - 60,
                  },
                ],
              });
            case "room":
              if (q.id === roomAId) {
                return ok({
                  id: roomAId,
                  kind: "project",
                  name: "Alpha Room",
                  project_id: projectAId,
                  member_ids: [founderId, workerId],
                  unread_count: 0,
                  last_message_at: now - 60,
                });
              }
              return errJson(404, "not-found", `Room ${q.id} not found.`);
            case "roomMessages":
              if (q.id === roomAId) {
                return ok({
                  items: [
                    {
                      id: authRoomMsgId,
                      room_id: roomAId,
                      sender_id: workerId,
                      body: "Authorized room message body inside Alpha Room.",
                      created_at: now - 60,
                    },
                  ],
                });
              }
              return ok({ items: [] });
            case "roomMessage":
              if (q.id === authRoomMsgId) {
                return ok({
                  id: authRoomMsgId,
                  room_id: roomAId,
                  sender_id: workerId,
                  body: "Authorized room message body inside Alpha Room.",
                  created_at: now - 60,
                });
              }
              if (q.id === deniedRoomMsgId) {
                return errJson(403, "permission-denied", "Room message is private to room members.");
              }
              return errJson(404, "not-found", `Room message ${q.id} not found.`);
            case "publications":
              return ok({
                items: [
                  {
                    id: pubId,
                    kind: "skill",
                    title: "Entity Resolution Guide",
                    scope: "company",
                    body: "Published guide body.",
                    revision: 2,
                    version_id: pubVerId,
                    created_at: now - 120,
                    updated_at: now - 30,
                  },
                ],
              });
            case "publicationVersion":
              if (q.id === pubVerId) {
                return ok({
                  id: pubVerId,
                  publication_id: pubId,
                  publication: {
                    id: pubId,
                    version_id: pubVerId,
                    kind: "skill",
                    scope: "company",
                    title: "Entity Resolution Guide",
                    body: "Exact immutable publication version content.",
                    revision: 2,
                    created_at: now - 120,
                    updated_at: now - 30,
                  },
                });
              }
              return errJson(404, "not-found", `Publication version ${q.id} not found.`);
            case "note":
              if (q.scope === "company") {
                return ok({
                  id: "note_company",
                  scope: "company",
                  target_id: "",
                  content: "Company note authoritative content.",
                  revision: 3,
                  updated_at: now - 50,
                });
              }
              if (q.scope === "project" && q.id === projectBId) {
                return ok({
                  id: `note_${projectBId}`,
                  scope: "project",
                  target_id: projectBId,
                  content: "Beta project note authoritative content.",
                  revision: 2,
                  updated_at: now - 40,
                });
              }
              if (q.scope === "project" && q.id === "project_adhoc") {
                return ok({
                  id: "note_project_adhoc",
                  scope: "project",
                  target_id: "project_adhoc",
                  content: "Adhoc project note authoritative content.",
                  revision: 1,
                  updated_at: now - 30,
                });
              }
              if (q.scope === "agent" && q.id === workerId) {
                return ok({
                  id: `note_${workerId}`,
                  scope: "agent",
                  target_id: workerId,
                  content: "SimWorker agent note authoritative content.",
                  revision: 4,
                  updated_at: now - 20,
                });
              }
              return errJson(404, "not-found", "Note target not found.");
            case "noteHistory":
              return ok({ items: [] });
            case "tasks":
              return ok({
                items: [
                  {
                    id: taskId,
                    title: "Entity Link Matrix Fixture",
                    project_id: projectAId,
                    assignee_id: workerId,
                    status: "todo",
                    priority: 2,
                    importance: "normal",
                    description: taskDescription,
                    acceptance_criteria: "Every valid link opens the right record.",
                    revision: 1,
                    spec_generation: 1,
                    result_generation: 0,
                    created_at: now - 300,
                    updated_at: now - 10,
                  },
                ],
                total: 1,
              });
            case "task":
              return ok({
                id: taskId,
                title: "Entity Link Matrix Fixture",
                project_id: projectAId,
                assignee_id: workerId,
                status: "todo",
                priority: 2,
                importance: "normal",
                description: taskDescription,
                acceptance_criteria: "Every valid link opens the right record.",
                revision: 1,
                spec_generation: 1,
                result_generation: 0,
                created_at: now - 300,
                updated_at: now - 10,
              });
            case "taskSummary":
              return ok({ counts: { todo: 1 }, total: 1 });
            case "discussion":
            case "runs":
            case "taskHistory":
            case "mentions":
            case "files":
            case "inbox":
              return ok({ items: [] });
            case "taskRecurrence":
              return ok({ configured: false });
            case "work":
              return ok({ state: "idle" });
            default:
              return ok({});
          }
        }
        return okJson({ ok: true });
      }),
    );

    vi.stubGlobal(
      "WebSocket",
      class {
        close() {}
      },
    );

    const { container } = render(<App />);

    // Open the fixture task from TaskWorkspace
    const taskButton = await screen.findByText("Entity Link Matrix Fixture");
    fireEvent.click(taskButton);

    // Wait for the description links to render
    await waitFor(() => {
      expect(
        container.querySelector(`button.entity-link[title="Open roomMessage: ${authRoomMsgId}"]`),
      ).toBeTruthy();
    });

    // Verify malformed IDs remain plain text (no matching entity-link buttons in Description)
    const descriptionCard = Array.from(container.querySelectorAll(".card")).find(
      (card) => card.querySelector(".card-title")?.textContent?.trim() === "Description",
    );
    expect(descriptionCard).toBeTruthy();
    const linkTitles = Array.from(descriptionCard!.querySelectorAll("button.entity-link")).map((b) =>
      b.getAttribute("title"),
    );
    expect(linkTitles.some((t) => t?.includes("room_message_bad"))).toBe(false);
    expect(linkTitles.some((t) => t?.includes(overlongRoomMsgId))).toBe(false);
    expect(linkTitles.some((t) => t?.includes("publication_version_short"))).toBe(false);
    expect(linkTitles.some((t) => t?.includes("note_project_bad"))).toBe(false);
    expect(linkTitles.some((t) => t?.includes("project_adhoc_extra"))).toBe(false);
    expect(linkTitles.some((t) => t === `Open room: ${authRoomMsgId}`)).toBe(false);
    // Count valid entity links: malformed path-suffix and invalid/unfinished braced tokens must not add partial links
    expect(linkTitles).toEqual([
      `Open roomMessage: ${authRoomMsgId}`,
      `Open roomMessage: ${deniedRoomMsgId}`,
      `Open publicationVersion: ${pubVerId}`,
      "Open note: note_company",
      `Open note: note_${projectBId}`,
      "Open note: note_project_adhoc",
      `Open note: note_${workerId}`,
      "Open project: project_adhoc",
      "Open project: project_adhoc",
      `Open project: ${projectAId}`,
      `Open room: ${roomAId}`,
    ]);
    expect(screen.getByText(/@room_message_bad/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`@${authRoomMsgId}/extra`))).toBeInTheDocument();
    expect(screen.getByText(/@\{project_adhoc /)).toBeInTheDocument();
    expect(screen.getByText(/@\{note_company\/extra\}/)).toBeInTheDocument();
    expect(screen.getByText(/\[Broken\]\(foundation:\/\/entity\/room_message_bad\)/)).toBeInTheDocument();
    expect(
      screen.getByText(new RegExp(`\\[BrokenPath\\]\\(foundation://entity/${authRoomMsgId}/extra\\)`)),
    ).toBeInTheDocument();

    // 1. Authorized real room_message opens EntityRecordPage as roomMessage (never room!)
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open roomMessage: ${authRoomMsgId}"]`)!,
    );
    expect(
      (await screen.findAllByText("Authorized room message body inside Alpha Room.")).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(`roomMessage · ${authRoomMsgId}`)).toBeInTheDocument();
    expect(queries.some((q) => q.kind === "roomMessage" && q.id === authRoomMsgId)).toBe(true);
    expect(queries.some((q) => q.kind === "room" && q.id === authRoomMsgId)).toBe(false);

    // 2. Unauthorized real room_message surfaces permission-denied error cleanly (never opens room)
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open roomMessage: ${deniedRoomMsgId}"]`)!,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Room message is private to room members.",
    );
    expect(queries.some((q) => q.kind === "room" && q.id === deniedRoomMsgId)).toBe(false);

    // 3. Real publication_version opens EntityRecordPage with publication title, revision, and body
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open publicationVersion: ${pubVerId}"]`)!,
    );
    expect(
      (await screen.findAllByText("Exact immutable publication version content.")).length,
    ).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(`publicationVersion · ${pubVerId}`)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Entity Resolution Guide" })).toBeInTheDocument();

    // 4. Company note opens Shared Notes on company scope
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open note: note_company"]`)!,
    );
    expect(await screen.findByText("Company note authoritative content.")).toBeInTheDocument();
    expect(screen.getByText("note_company")).toBeInTheDocument();

    // 5. Project B note opens Shared Notes on project scope with Beta Project selected
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open note: note_${projectBId}"]`)!,
    );
    expect(await screen.findByText("Beta project note authoritative content.")).toBeInTheDocument();
    expect((screen.getByLabelText("Project note target") as HTMLSelectElement).value).toBe(
      projectBId,
    );

    // 6. Adhoc project note opens Shared Notes on project scope with project_adhoc selected
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open note: note_project_adhoc"]`)!,
    );
    expect(await screen.findByText("Adhoc project note authoritative content.")).toBeInTheDocument();
    expect((screen.getByLabelText("Project note target") as HTMLSelectElement).value).toBe(
      "project_adhoc",
    );

    // 7. Agent note opens Shared Notes on agent scope with SimWorker selected
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open note: note_${workerId}"]`)!,
    );
    expect(await screen.findByText("SimWorker agent note authoritative content.")).toBeInTheDocument();
    expect((screen.getByLabelText("Agent note target") as HTMLSelectElement).value).toBe(workerId);

    // 8. project_adhoc link fetches and opens Adhoc even when absent from initial project list
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open project: project_adhoc"]`)!,
    );
    expect(await screen.findByRole("heading", { name: "Adhoc" })).toBeInTheDocument();
    expect(screen.getByText("Reserved project for standalone adhoc tasks.")).toBeInTheDocument();

    // 9. Ordinary project link still opens Alpha Project
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open project: ${projectAId}"]`)!,
    );
    expect(await screen.findByRole("heading", { name: "Alpha Project" })).toBeInTheDocument();

    // 10. Ordinary room link still opens Alpha Room in Messages
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    fireEvent.click(
      container.querySelector(`button.entity-link[title="Open room: ${roomAId}"]`)!,
    );
    expect(
      await screen.findByText("Authorized room message body inside Alpha Room."),
    ).toBeInTheDocument();
    expect(queries.some((q) => q.kind === "room" && q.id === roomAId)).toBe(true);
  });

  it("renders malformed path-suffixed and invalid or unfinished braced references as unchanged text with zero entity links", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          snapshot: {
            connected: false,
            preview: false,
            settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
            availableCommands: [],
            unresolvedCount: 0,
          },
        }),
      })),
    );
    vi.stubGlobal(
      "WebSocket",
      class {
        close() {}
      },
    );

    const roomMsgId = "room_message_0196a1b2c3d4e5f60123456789abcdef";
    const pubVerId = "publication_version_1234567890abcdef1234567890abcdef";
    const projId = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const agentId = "agent_22222222222222222222222222222222";
    const roomId = "room_cccccccccccccccccccccccccccccccc";

    const malformedCases = [
      `@${roomMsgId}/extra`,
      `${roomMsgId}/extra`,
      `@${pubVerId}/extra`,
      `${pubVerId}/extra`,
      "@note_company/extra",
      "note_company/extra",
      `@note_${projId}/extra`,
      `note_${projId}/extra`,
      "@note_project_adhoc/extra",
      "note_project_adhoc/extra",
      `@note_${agentId}/extra`,
      `note_${agentId}/extra`,
      "@project_adhoc/extra",
      "project_adhoc/extra",
      "@{project_adhoc",
      `@{${roomMsgId}`,
      `@{${pubVerId}`,
      "@{note_company",
      `@{note_${projId}`,
      "@{note_company/extra}",
      "@{project_adhoc/extra}",
      `@{${roomMsgId}/extra}`,
      "@{project_adhoc}/extra",
      "@{note_company}/extra",
      "@{project_adhoc}}",
      "@{{project_adhoc}}",
      "@{@{project_adhoc}}",
      "@{@project_adhoc}",
      "@{project_adhoc extra}",
      "@{ project_adhoc }",
      "{project_adhoc}",
      "project_adhoc}",
      "@project_adhoc?x=1",
      "@project_adhoc#frag",
      `[Bad](foundation://entity/${roomMsgId}/extra)`,
      "[Bad](foundation://entity/note_company/extra)",
      "[Bad](foundation://entity/note_company%2Fextra)",
      "[Bad](foundation://entity/project_adhoc?x=1)",
      "[Bad](foundation://entity/project_adhoc#frag)",
    ];

    for (const sample of malformedCases) {
      const { container } = render(
        <AppProvider>
          <MarkdownContent text={sample} />
        </AppProvider>,
      );
      expect(container.querySelectorAll("button.entity-link"), sample).toHaveLength(0);
      expect(container.textContent, sample).toBe(sample);
      cleanup();
    }

    // Bold/italic wrapped malformed references also remain text without partial links
    for (const wrapped of [
      { md: `**@${roomMsgId}/extra**`, expected: `@${roomMsgId}/extra` },
      { md: `*@{project_adhoc*`, expected: "@{project_adhoc" },
      { md: `**@{note_company/extra}**`, expected: "@{note_company/extra}" },
    ]) {
      const { container } = render(
        <AppProvider>
          <MarkdownContent text={wrapped.md} />
        </AppProvider>,
      );
      expect(container.querySelectorAll("button.entity-link"), wrapped.md).toHaveLength(0);
      expect(container.textContent, wrapped.md).toBe(wrapped.expected);
      cleanup();
    }

    // Valid controls continue to render exact entity-link buttons
    const validControls: Array<{ text: string; expectedTitles: string[] }> = [
      { text: `Check @${roomMsgId}.`, expectedTitles: [`Open roomMessage: ${roomMsgId}`] },
      { text: `Check ${roomMsgId}?`, expectedTitles: [`Open roomMessage: ${roomMsgId}`] },
      { text: `Version @{${pubVerId}}:`, expectedTitles: [`Open publicationVersion: ${pubVerId}`] },
      { text: "Read @note_company now", expectedTitles: ["Open note: note_company"] },
      { text: `Read note_${projId}, @note_project_adhoc, and @{note_${agentId}}!`, expectedTitles: [`Open note: note_${projId}`, "Open note: note_project_adhoc", `Open note: note_${agentId}`] },
      { text: "Open (@project_adhoc) and [Adhoc](foundation://entity/project_adhoc)", expectedTitles: ["Open project: project_adhoc", "Open project: project_adhoc"] },
      { text: `Open @${projId} and @${roomId}`, expectedTitles: [`Open project: ${projId}`, `Open room: ${roomId}`] },
      {
        text: `Bad @{project_adhoc and @${roomMsgId}/extra, good @{note_company} and @project_adhoc.`,
        expectedTitles: ["Open note: note_company", "Open project: project_adhoc"],
      },
    ];

    for (const tc of validControls) {
      const { container } = render(
        <AppProvider>
          <MarkdownContent text={tc.text} />
        </AppProvider>,
      );
      const titles = Array.from(container.querySelectorAll("button.entity-link")).map((b) =>
        b.getAttribute("title"),
      );
      expect(titles, tc.text).toEqual(tc.expectedTitles);
      cleanup();
    }
  });

  it("submits typed rework and accept verification decisions and surfaces stale/unauthorized errors visibly", async () => {
    const backend = createTaskVerifyMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);

    // Wait for connected tasks workspace and the Review & Verify button
    const verifyBtn = await screen.findByRole("button", { name: /Review & Verify/i });
    fireEvent.click(verifyBtn);

    // Modal shows reviewed Spec v2 and Result v1 plus both decision choices
    const modal = screen.getByText(/Reviewing/i).closest(".modal-panel") as HTMLElement;
    expect(modal).toBeTruthy();
    expect(modal).toHaveTextContent(/Spec v2/i);
    expect(modal).toHaveTextContent(/Result v1/i);

    // Blank reason blocks submission without sending any mutation
    fireEvent.click(within(modal).getByRole("checkbox"));
    fireEvent.click(within(modal).getByRole("button", { name: /Accept result/i }));
    expect(within(modal).getByRole("alert")).toHaveTextContent(/reason is required/i);
    expect(backend.mutations).toHaveLength(0);

    // Select Request rework, enter feedback, and submit
    fireEvent.click(within(modal).getByRole("radio", { name: /Request rework/i }));
    const reasonBox = within(modal).getByLabelText(/Rework feedback \(required\)/i);
    fireEvent.change(reasonBox, {
      target: { value: "Please verify stale conflict handling before acceptance." },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /Request rework/i }));

    await waitFor(() => {
      expect(backend.mutations).toHaveLength(1);
    });
    expect(backend.mutations[0].mutation).toEqual({
      kind: "taskChange",
      target: "task_55555555555555555555555555555555",
      revision: 5,
      body: {
        kind: "verify",
        spec_generation: 2,
        result_generation: 1,
        decision: "rework",
        reason: "Please verify stale conflict handling before acceptance.",
      },
    });
    // Task reopens to todo and rework feedback renders immediately in Activity timeline
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Review & Verify/i })).not.toBeInTheDocument();
    });
    expect(
      await screen.findByText(/Verification of result 1, rework: Please verify stale conflict handling before acceptance\./i),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/^todo$/i).length).toBeGreaterThan(0);

    // Simulate worker delivering Result v2 on Spec v3 and switching back to the task
    backend.setTask({
      ...backend.getTask(),
      status: "completed",
      spec_generation: 3,
      result_generation: 2,
      revision: 8,
      result: {
        run_id: "run_22222222222222222222222222222222",
        spec_generation: 3,
        summary: "Added stale conflict regressions.",
        evidence: ["All tests green"],
      },
    });
    // Trigger task refresh by navigating away and back to Tasks
    fireEvent.click(screen.getByTestId("sidebar-agents"));
    fireEvent.click(screen.getByTestId("sidebar-tasks"));

    const verifyBtn2 = await screen.findByRole("button", { name: /Review & Verify/i });
    fireEvent.click(verifyBtn2);

    const modal2 = screen.getByText(/Reviewing/i).closest(".modal-panel") as HTMLElement;
    expect(modal2).toHaveTextContent(/Spec v3/i);
    expect(modal2).toHaveTextContent(/Result v2/i);

    // First simulate a stale conflict from server: modal stays open with visible error and state unchanged
    backend.setNextMutateError({
      code: "conflict",
      message: "specification or result changed",
    });
    fireEvent.change(within(modal2).getByLabelText(/Verification reason \(required\)/i), {
      target: { value: "Checked result v2 independently." },
    });
    fireEvent.click(within(modal2).getByRole("checkbox"));
    fireEvent.click(within(modal2).getByRole("button", { name: /Accept result/i }));

    await waitFor(() => {
      expect(within(modal2).getByRole("alert")).toHaveTextContent(/specification or result changed/i);
    });
    expect(backend.getTask().status).toBe("completed");

    // Next simulate unauthorized verification: modal stays open with visible error and state unchanged
    backend.setNextMutateError({
      code: "permission-denied",
      message: "actor does not satisfy current verification authority/policy",
    });
    fireEvent.click(within(modal2).getByRole("button", { name: /Accept result/i }));
    await waitFor(() => {
      expect(within(modal2).getByRole("alert")).toHaveTextContent(
        /does not satisfy current verification authority/i,
      );
    });
    expect(backend.getTask().status).toBe("completed");

    // Finally accept result v2 cleanly -> task reaches done
    fireEvent.click(within(modal2).getByRole("button", { name: /Accept result/i }));
    await waitFor(() => {
      expect(backend.mutations).toHaveLength(4);
    });
    expect(backend.mutations[3].mutation).toEqual({
      kind: "taskChange",
      target: "task_55555555555555555555555555555555",
      revision: 8,
      body: {
        kind: "verify",
        spec_generation: 3,
        result_generation: 2,
        decision: "accept",
        reason: "Checked result v2 independently.",
      },
    });
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Review & Verify/i })).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/Accepted by Verifier/i)).toBeInTheDocument();
    expect(screen.getAllByText(/^done$/i).length).toBeGreaterThan(0);
  });

  it("blocks blank shared-note reasons before submission and saves exact company, project, and agent notes", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();

    const scopeCases: Array<{
      tab: "Company" | "Project" | "Agent";
      scope: "company" | "project" | "agent";
      targetId?: string;
      expectedRev: number;
      markdown: string;
      reason: string;
    }> = [
      {
        tab: "Company",
        scope: "company",
        expectedRev: 3,
        markdown: "## Company Update\n\n- Keep reasons explicit.\n",
        reason: "Document company note reason rule",
      },
      {
        tab: "Project",
        scope: "project",
        targetId: PREVIEW_IDS.project,
        expectedRev: 2,
        markdown: "## Project Update\n\nVerify `note set` history.\n",
        reason: "Update project checklist",
      },
      {
        tab: "Agent",
        scope: "agent",
        targetId: PREVIEW_IDS.mira,
        expectedRev: 1,
        markdown: "## Mira Note\n\nManual verification active.\n",
        reason: "Record agent operating note",
      },
    ];

    for (const sc of scopeCases) {
      fireEvent.click(screen.getByRole("button", { name: sc.tab }));
      const editBtn = await screen.findByRole("button", { name: "Edit notes" });
      await waitFor(() => expect(editBtn).not.toBeDisabled());
      fireEvent.click(editBtn);

      const modal = await screen.findByText(/Edit shared notes/i);
      const panel = modal.closest(".modal-panel") as HTMLElement;
      expect(within(panel).getByText(`Expected revision: ${sc.expectedRev}`)).toBeInTheDocument();

      const contentBox = within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement;
      const reasonInput = within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement;
      const publishBtn = within(panel).getByRole("button", { name: "Publish" });

      fireEvent.change(contentBox, { target: { value: sc.markdown } });

      // Empty reason blocked before submission
      const callsBeforeBlank = backend.mutateCalls.length;
      fireEvent.click(publishBtn);
      expect(await within(panel).findByRole("alert")).toHaveTextContent(
        "A clear non-secret reason is required.",
      );
      expect(backend.mutateCalls.length).toBe(callsBeforeBlank);

      // Whitespace-only reason blocked before submission
      fireEvent.change(reasonInput, { target: { value: "   \t  " } });
      fireEvent.click(publishBtn);
      expect(await within(panel).findByRole("alert")).toHaveTextContent(
        "A clear non-secret reason is required.",
      );
      expect(backend.mutateCalls.length).toBe(callsBeforeBlank);

      // Empty body + blank reason also blocked before clear confirmation
      fireEvent.change(contentBox, { target: { value: "" } });
      fireEvent.click(publishBtn);
      expect(within(panel).queryByText("Clear shared note content?")).not.toBeInTheDocument();
      expect(backend.mutateCalls.length).toBe(callsBeforeBlank);

      // Valid Markdown and non-secret reason submits once and updates note + history
      fireEvent.change(contentBox, { target: { value: sc.markdown } });
      fireEvent.change(reasonInput, { target: { value: `  ${sc.reason}  ` } });
      fireEvent.click(publishBtn);

      await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());
      expect(backend.mutateCalls.length).toBe(callsBeforeBlank + 1);
      const sent = backend.mutateCalls[backend.mutateCalls.length - 1];
      expect(sent.operationId).toMatch(/^ui_/);
      expect(sent.mutation).toEqual({
        kind: "noteSet",
        revision: sc.expectedRev,
        body: {
          scope: sc.scope,
          ...(sc.targetId ? { target_id: sc.targetId } : {}),
          content: sc.markdown,
          reason: sc.reason,
        },
      });

      await waitFor(() =>
        expect(screen.getByText(`Rev ${sc.expectedRev + 1}`)).toBeInTheDocument(),
      );
      const histRes = backend.engine.query({
        kind: "noteHistory",
        scope: sc.scope,
        id: sc.targetId,
      });
      const items = (histRes.data as { items: Array<Record<string, unknown>> }).items;
      expect(items[0].reason).toBe(sc.reason);
      expect((items[0].snapshot as Record<string, unknown>).content).toBe(sc.markdown);
      expect((items[0].snapshot as Record<string, unknown>).revision).toBe(sc.expectedRev + 1);
    }
  });

  it("replays the exact same operation ID after an uncertain outcome without duplicating saves or history", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();
    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    const editBtn = await screen.findByRole("button", { name: "Edit notes" });
    await waitFor(() => expect(editBtn).not.toBeDisabled());
    fireEvent.click(editBtn);

    const panel = (await screen.findByText(/Edit shared notes/i)).closest(".modal-panel") as HTMLElement;
    fireEvent.change(within(panel).getByLabelText("Markdown content"), {
      target: { value: "## Idempotent Retry\n\nSingle history entry.\n" },
    });
    fireEvent.change(within(panel).getByLabelText(/Non-secret reason/i), {
      target: { value: "Verify replay deduplication" },
    });

    backend.failNextMutateOnceAfterApply();
    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent(
      "Simulated transport drop after server apply",
    );

    // Retry unchanged form -> reuses identical operationId and does not duplicate
    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());

    expect(backend.mutateCalls).toHaveLength(2);
    expect(backend.mutateCalls[0].operationId).toBe(backend.mutateCalls[1].operationId);

    const noteData = backend.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.project,
    }).data as { revision: number; content: string };
    expect(noteData.revision).toBe(3);
    expect(noteData.content).toBe("## Idempotent Retry\n\nSingle history entry.\n");

    const histItems = (
      backend.engine.query({ kind: "noteHistory", scope: "project", id: PREVIEW_IDS.project })
        .data as { items: Array<Record<string, unknown>> }
    ).items;
    expect(histItems).toHaveLength(1);
    expect(histItems[0].reason).toBe("Verify replay deduplication");
  });

  it("surfaces stale-revision conflict, preserves newer server content, and retains draft through close and reopen", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();
    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    const editBtn = await screen.findByRole("button", { name: "Edit notes" });
    await waitFor(() => expect(editBtn).not.toBeDisabled());
    fireEvent.click(editBtn);

    const panel = (await screen.findByText(/Edit shared notes/i)).closest(".modal-panel") as HTMLElement;
    expect(within(panel).getByText("Expected revision: 2")).toBeInTheDocument();

    // Advance the server note concurrently while the modal is open
    const newerServerContent = "## Newer Server Revision 3\n\nMust stay intact on conflict.";
    backend.engine.mutate(
      {
        kind: "noteSet",
        revision: 2,
        body: {
          scope: "project",
          target_id: PREVIEW_IDS.project,
          content: newerServerContent,
          reason: "External delegate saved revision 3",
        },
      },
      "op_external_rev3",
    );

    const draftMarkdown = "## Local Draft\n\nUnpublished edit with stale base.";
    const draftReason = "Publish local draft against rev 2";
    fireEvent.change(within(panel).getByLabelText("Markdown content"), {
      target: { value: draftMarkdown },
    });
    fireEvent.change(within(panel).getByLabelText(/Non-secret reason/i), {
      target: { value: draftReason },
    });

    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));

    // Conflict surfaces clearly and keeps modal + draft intact
    const alert = await within(panel).findByRole("alert");
    expect(alert).toHaveTextContent("notes revision changed");
    expect((within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement).value).toBe(
      draftMarkdown,
    );
    expect((within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe(
      draftReason,
    );

    // Server note still holds the newer content at rev 3
    const serverNote = backend.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.project,
    }).data as { revision: number; content: string };
    expect(serverNote.revision).toBe(3);
    expect(serverNote.content).toBe(newerServerContent);

    // Close via Keep draft & close -> underlying page shows preserved newer server content at Rev 3
    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());
    expect(await screen.findByText("Rev 3")).toBeInTheDocument();
    expect(screen.getByText(/Must stay intact on conflict\./)).toBeInTheDocument();

    // Reopen -> draft content and reason are restored and expected revision is updated to 3
    fireEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    const reopenedPanel = (await screen.findByText(/Edit shared notes/i)).closest(
      ".modal-panel",
    ) as HTMLElement;
    expect(within(reopenedPanel).getByText("Expected revision: 3")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(reopenedPanel).getByText("Restored unpublished private draft for this identity."),
      ).toBeInTheDocument(),
    );
    expect(
      (within(reopenedPanel).getByLabelText("Markdown content") as HTMLTextAreaElement).value,
    ).toBe(draftMarkdown);
    expect(
      (within(reopenedPanel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value,
    ).toBe(draftReason);
    expect(within(reopenedPanel).getByText("Current server note (Rev 3)")).toBeInTheDocument();
  });

  it("keeps the note editor open on failed draft storage after a revision conflict and restores edits after retry and reopen", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();
    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    const editBtn = await screen.findByRole("button", { name: "Edit notes" });
    await waitFor(() => expect(editBtn).not.toBeDisabled());
    fireEvent.click(editBtn);

    const panel = (await screen.findByText(/Edit shared notes/i)).closest(".modal-panel") as HTMLElement;
    expect(within(panel).getByText("Expected revision: 2")).toBeInTheDocument();

    const newerServerContent = "## Newer Server Revision 3\n\nPreserved despite 503 draft failure.";
    backend.engine.mutate(
      {
        kind: "noteSet",
        revision: 2,
        body: {
          scope: "project",
          target_id: PREVIEW_IDS.project,
          content: newerServerContent,
          reason: "External delegate saved revision 3",
        },
      },
      "op_external_rev3_draft_fail",
    );

    const draftMarkdown = "## Unpublished Local Edits\n\nMust survive 503 draft write failures.";
    const draftReason = "Save edits after conflict draft retry";
    fireEvent.change(within(panel).getByLabelText("Markdown content"), {
      target: { value: draftMarkdown },
    });
    fireEvent.change(within(panel).getByLabelText(/Non-secret reason/i), {
      target: { value: draftReason },
    });

    // Fail draft writes with 503 during conflict handling
    backend.setDraftSaveFailure({ status: 503 });
    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));

    const alertAfterConflict = await within(panel).findByRole("alert");
    expect(alertAfterConflict).toHaveTextContent("notes revision changed");
    expect(alertAfterConflict).toHaveTextContent("Draft storage temporarily unavailable");
    expect(alertAfterConflict).toHaveTextContent(/saving your local draft failed/i);
    expect(alertAfterConflict).not.toHaveTextContent(/draft is saved/i);
    expect(within(panel).getByRole("button", { name: "Retry saving draft" })).toBeInTheDocument();
    expect((within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement).value).toBe(
      draftMarkdown,
    );
    expect((within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe(
      draftReason,
    );
    expect(backend.drafts.size).toBe(0);

    // Server note must stay intact at Rev 3
    const serverNote = backend.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.project,
    }).data as { revision: number; content: string };
    expect(serverNote.revision).toBe(3);
    expect(serverNote.content).toBe(newerServerContent);

    // Clicking "Keep draft & close" while draft storage still fails keeps editor open with edits intact
    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(backend.draftPutCalls.length).toBe(2));
    expect(screen.getByText(/Edit shared notes/i)).toBeInTheDocument();
    const alertAfterCloseAttempt = within(panel).getByRole("alert");
    expect(alertAfterCloseAttempt).toHaveTextContent("Draft storage temporarily unavailable");
    expect(alertAfterCloseAttempt).not.toHaveTextContent(/draft is saved/i);
    expect((within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement).value).toBe(
      draftMarkdown,
    );
    expect((within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe(
      draftReason,
    );
    expect(backend.drafts.size).toBe(0);

    // Clicking Cancel -> "Keep draft & close" inside the discard prompt also stays open on 503
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
    const discardCard = (await within(panel).findByText("Discard unpublished changes?")).closest(
      ".card",
    ) as HTMLElement;
    backend.setDraftSaveFailure({ status: 503, invalidJson: true });
    fireEvent.click(within(discardCard).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(backend.draftPutCalls.length).toBe(3));
    expect(screen.getByText(/Edit shared notes/i)).toBeInTheDocument();
    expect(within(panel).getByRole("alert")).toHaveTextContent("HTTP 503");
    expect((within(panel).getByLabelText("Markdown content") as HTMLTextAreaElement).value).toBe(
      draftMarkdown,
    );
    expect((within(panel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe(
      draftReason,
    );
    expect(backend.drafts.size).toBe(0);

    // Draft storage recovers -> retrying via "Keep draft & close" saves and closes cleanly
    backend.setDraftSaveFailure(null);
    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());
    expect(backend.drafts.size).toBe(1);
    expect(await screen.findByText("Rev 3")).toBeInTheDocument();
    expect(screen.getByText(/Preserved despite 503 draft failure\./)).toBeInTheDocument();

    // Reopen -> exact Markdown and reason are restored on Expected revision 3
    fireEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    const reopenedPanel = (await screen.findByText(/Edit shared notes/i)).closest(
      ".modal-panel",
    ) as HTMLElement;
    expect(within(reopenedPanel).getByText("Expected revision: 3")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(reopenedPanel).getByText("Restored unpublished private draft for this identity."),
      ).toBeInTheDocument(),
    );
    expect(
      (within(reopenedPanel).getByLabelText("Markdown content") as HTMLTextAreaElement).value,
    ).toBe(draftMarkdown);
    expect(
      (within(reopenedPanel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value,
    ).toBe(draftReason);
    expect(within(reopenedPanel).getByText("Current server note (Rev 3)")).toBeInTheDocument();

    // Publishing the restored draft succeeds against Rev 3 and advances to Rev 4
    fireEvent.click(within(reopenedPanel).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());
    const finalNote = backend.engine.query({
      kind: "note",
      scope: "project",
      id: PREVIEW_IDS.project,
    }).data as { revision: number; content: string };
    expect(finalNote.revision).toBe(4);
    expect(finalNote.content).toBe(draftMarkdown);
    expect(backend.drafts.size).toBe(0);
  });

  it("allows in-place retry via Retry saving draft after conflict storage failure", async () => {
    const backend = createMockBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    await openSharedNotes();
    fireEvent.click(screen.getByRole("button", { name: "Project" }));
    const editBtn = await screen.findByRole("button", { name: "Edit notes" });
    await waitFor(() => expect(editBtn).not.toBeDisabled());
    fireEvent.click(editBtn);

    const panel = (await screen.findByText(/Edit shared notes/i)).closest(".modal-panel") as HTMLElement;

    backend.engine.mutate(
      {
        kind: "noteSet",
        revision: 2,
        body: {
          scope: "project",
          target_id: PREVIEW_IDS.project,
          content: "## Server Rev 3",
          reason: "External update",
        },
      },
      "op_external_rev3_inline_retry",
    );

    const draftMarkdown = "## Inline Retry Draft";
    const draftReason = "Retry draft save in place";
    fireEvent.change(within(panel).getByLabelText("Markdown content"), {
      target: { value: draftMarkdown },
    });
    fireEvent.change(within(panel).getByLabelText(/Non-secret reason/i), {
      target: { value: draftReason },
    });

    backend.setDraftSaveFailure({ status: 503 });
    fireEvent.click(within(panel).getByRole("button", { name: "Publish" }));

    const retryBtn = await within(panel).findByRole("button", { name: "Retry saving draft" });
    expect(within(panel).getByRole("alert")).not.toHaveTextContent(/draft is saved/i);

    // Recover draft storage and retry in place
    backend.setDraftSaveFailure(null);
    fireEvent.click(retryBtn);

    await waitFor(() =>
      expect(within(panel).getByText("Private draft saved locally.")).toBeInTheDocument(),
    );
    expect(within(panel).queryByRole("button", { name: "Retry saving draft" })).not.toBeInTheDocument();
    expect(within(panel).getByRole("alert")).toHaveTextContent(/your draft is saved/i);
    expect(backend.drafts.size).toBe(1);

    // Close and reopen to confirm persisted draft
    fireEvent.click(within(panel).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => expect(screen.queryByText(/Edit shared notes/i)).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Edit notes" }));
    const reopenedPanel = (await screen.findByText(/Edit shared notes/i)).closest(
      ".modal-panel",
    ) as HTMLElement;
    await waitFor(() =>
      expect(
        within(reopenedPanel).getByText("Restored unpublished private draft for this identity."),
      ).toBeInTheDocument(),
    );
    expect(
      (within(reopenedPanel).getByLabelText("Markdown content") as HTMLTextAreaElement).value,
    ).toBe(draftMarkdown);
    expect(
      (within(reopenedPanel).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value,
    ).toBe(draftReason);
  });
});
