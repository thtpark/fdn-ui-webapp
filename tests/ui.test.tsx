import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject } from "@shared/types";
import { App } from "../src/App";
import { AppProvider } from "../src/state/AppContext";
import { EditorModal } from "../src/components/EditorModal";
import { AnnouncementModal } from "../src/components/AnnouncementModal";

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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Foundation React UI", () => {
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

    const publishBtn = await screen.findByRole("button", { name: /^Publish$/i });
    const keepDraftBtn = screen.getByRole("button", { name: /Keep draft & close/i });
    expect(publishBtn).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Enter title"), {
      target: { value: "Verify delayed editor save" },
    });

    // Rapid double click before the first request settles
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(keepDraftBtn).toBeDisabled();
    expect(newTaskBtn).toBeDisabled();
    // Critical regression check: no false Manual mode warning while busy
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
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
      expect(screen.queryByRole("button", { name: /Publishing\.\.\./i })).not.toBeInTheDocument();
      expect(newTaskBtn).toBeEnabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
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

    const publishBtn = await screen.findByRole("button", { name: /^Publish$/i });
    fireEvent.change(screen.getByPlaceholderText("Enter title"), {
      target: { value: "Rejected save check" },
    });

    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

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
      expect(screen.getByRole("button", { name: /^Publish$/i })).toBeEnabled();
    });
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("stale revision conflict");
    expect(screen.queryByText(/connected Manual mode/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Keep draft & close/i })).toBeEnabled();

    // Retry succeeds after controls are restored
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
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

    const sendBtn = await screen.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    expect(sendBtn).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText("Announcement title"), {
      target: { value: "Maintenance window" },
    });
    fireEvent.change(screen.getByPlaceholderText("Write announcement details..."), {
      target: { value: "Testing delayed announcement send." },
    });

    // Double-click -> delayed rejection
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Sending\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Refresh audience/i })).toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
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
      expect(screen.getByRole("button", { name: /Send to 2 recipient\(s\)/i })).toBeEnabled();
    });
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("announcement audience epoch mismatch");
    expect(screen.queryByText(/connected Manual mode/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Refresh audience/i })).toBeEnabled();

    // Second send -> double-click -> delayed success
    const restoredSendBtn = screen.getByRole("button", { name: /Send to 2 recipient\(s\)/i });
    fireEvent.click(restoredSendBtn);
    fireEvent.click(restoredSendBtn);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Sending\.\.\./i })).toBeDisabled();
    });
    expect(mutateRequests).toHaveLength(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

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
    const publishBtn = await screen.findByRole("button", { name: /^Publish$/i });
    fireEvent.change(screen.getByPlaceholderText("Enter title"), {
      target: { value: "Mid-flight mode transition" },
    });

    fireEvent.click(publishBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Publishing\.\.\./i })).toBeDisabled();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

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
      expect(screen.getByRole("button", { name: /^Publish$/i })).toBeDisabled();
    });
    expect(
      screen.getByText(/Publishing requires connected Manual mode\. Switch to Manual mode in Agent details first\./i),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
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

    const sendBtn = await screen.findByRole("button", { name: /Send to 2 recipient\(s\)/i });
    fireEvent.change(screen.getByPlaceholderText("Announcement title"), {
      target: { value: "Mid-flight disconnect" },
    });
    fireEvent.change(screen.getByPlaceholderText("Write announcement details..."), {
      target: { value: "Verify live disconnect evaluation." },
    });

    fireEvent.click(sendBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Sending\.\.\./i })).toBeDisabled();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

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
      expect(screen.getByRole("button", { name: /Send to 0 recipient\(s\)/i })).toBeDisabled();
    });
    expect(
      screen.getByText(/Sending announcements requires a connected Foundation session/i),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Send to 0 recipient\(s\)/i }));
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
});
