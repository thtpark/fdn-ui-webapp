import React, { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKey } from "../shared/commands";
import type {
  AgentSnapshot,
  ConnectionSnapshot,
  JSONObject,
  Mutation,
  ProtectedTerminalRequest,
  ReadQuery,
} from "../shared/types";
import { ProtectedTerminalModal } from "../src/components/ProtectedTerminalModal";
import { AppProvider, useApp } from "../src/state/AppContext";

const FOUNDER_ID = "agent_founder000000000000000000000001";
const DELEGATE_ID = "agent_delegate00000000000000000000002";
const WORKER_ID = "agent_worker0000000000000000000000003";
const SESSION_ID = "session_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const LEASE_ID = "handoff_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const GRANT_ID = "assistance_cccccccccccccccccccccccccccc";

const FOUNDER_ACTOR: AgentSnapshot = {
  raw: { id: FOUNDER_ID, name: "Founder", founder: true, active: true, mode: "ai", revision: 2 },
  id: FOUNDER_ID,
  name: "Founder",
  mode: "ai",
  revision: 2,
  founder: true,
  active: true,
};

const DELEGATE_ACTOR: AgentSnapshot = {
  raw: { id: DELEGATE_ID, name: "Delegate", founder: false, active: true, mode: "manual", revision: 2 },
  id: DELEGATE_ID,
  name: "Delegate",
  mode: "manual",
  revision: 2,
  founder: false,
  active: true,
};

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  public readonly url: string;
  public readyState = MockWebSocket.CONNECTING;
  public onopen: ((ev: Event) => void) | null = null;
  public onmessage: ((ev: MessageEvent) => void) | null = null;
  public onclose: ((ev: CloseEvent) => void) | null = null;
  public onerror: ((ev: Event) => void) | null = null;
  public sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState === MockWebSocket.CONNECTING) {
        this.readyState = MockWebSocket.OPEN;
        this.onopen?.(new Event("open"));
      }
    });
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.(new Event("close") as CloseEvent);
  }

  emitMessage(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  emitClose() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.(new Event("close") as CloseEvent);
  }
}

interface SyntheticHarnessOptions {
  actor?: AgentSnapshot;
  preview?: boolean;
  connected?: boolean;
  sessions?: JSONObject[];
  grants?: JSONObject[];
  sharing?: JSONObject;
  onMutate?: (mutation: Mutation) => { ok: boolean; status?: number; data?: JSONObject; error?: { code: string; message: string } };
}

function createSyntheticHarness(opts: SyntheticHarnessOptions = {}) {
  const actor = opts.actor ?? FOUNDER_ACTOR;
  const preview = opts.preview ?? false;
  const connected = opts.connected ?? true;

  const snapshot: ConnectionSnapshot = {
    connected,
    preview,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    actor,
    availableCommands: ["share", "session", "assistance"],
    unresolvedCount: 0,
  };

  const sessionsMap = new Map<string, JSONObject>();
  for (const s of opts.sessions ?? []) {
    if (typeof s.id === "string") sessionsMap.set(s.id, { ...s });
  }
  const grants = opts.grants ?? [];
  let sharing: JSONObject = opts.sharing ?? {
    agent_id: WORKER_ID,
    terminals: [],
    terminal_id: "",
    screen_id: "display-1",
    protected: false,
    revision: 1,
    selection_revision: 1,
  };

  const mutations: Mutation[] = [];

  const getEventSockets = () => MockWebSocket.instances.filter((ws) => ws.url.endsWith("/ws"));
  const getTerminalSockets = () =>
    MockWebSocket.instances.filter((ws) => ws.url.includes("/ws/terminal/"));

  const pushObservation = (query: ReadQuery, data: unknown) => {
    const qk = queryKey(query);
    for (const ws of getEventSockets()) {
      ws.emitMessage({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: qk,
          query,
          response: { data, warnings: [] },
        },
      });
    }
  };

  const setSessionRecord = (record: JSONObject) => {
    if (typeof record.id === "string") {
      sessionsMap.set(record.id, { ...record });
    }
  };

  const setSharingRecord = (record: JSONObject) => {
    sharing = { ...record };
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    const jsonRes = (status: number, payload: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    });

    if (url === "/api/connection") {
      return jsonRes(200, { ok: true, snapshot });
    }
    if (url === "/api/subscriptions") {
      return jsonRes(200, { ok: true });
    }
    if (url === "/api/proposals") {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url === "/api/saved-filters" || url === "/api/chat/conversations") {
      return jsonRes(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return jsonRes(200, { ok: true, providers: [] });
    }
    if (url === "/api/terminal/open") {
      return jsonRes(200, {
        ok: true,
        session: {
          id: "term_synth_1",
          title: String(body.title ?? "VNC"),
          active: true,
          vncUrl: "http://127.0.0.1:49999/viewer/synth/",
        },
      });
    }
    if (url === "/api/terminal/close") {
      return jsonRes(200, { ok: true });
    }
    if (url === "/api/query") {
      const q = body as unknown as ReadQuery;
      switch (q.kind) {
        case "sessions": {
          const live = Array.from(sessionsMap.values()).filter((s) =>
            ["requested", "consented", "active"].includes(String(s.state ?? "")),
          );
          return jsonRes(200, { ok: true, response: { data: { items: live }, warnings: [] } });
        }
        case "sharingSessions": {
          const liveSharing = Array.from(sessionsMap.values()).filter(
            (s) =>
              s.purpose === "sharing" &&
              ["consented", "active"].includes(String(s.state ?? "")),
          );
          return jsonRes(200, { ok: true, response: { data: { items: liveSharing }, warnings: [] } });
        }
        case "session": {
          const found = q.id ? sessionsMap.get(q.id) : undefined;
          if (!found) {
            return jsonRes(400, {
              ok: false,
              error: { code: "not-found", message: `Session ${q.id} not found` },
            });
          }
          return jsonRes(200, { ok: true, response: { data: found, warnings: [] } });
        }
        case "sharing":
          return jsonRes(200, { ok: true, response: { data: sharing, warnings: [] } });
        case "grants":
          return jsonRes(200, { ok: true, response: { data: { items: grants }, warnings: [] } });
        case "agents":
          return jsonRes(200, {
            ok: true,
            response: {
              data: {
                items: [
                  FOUNDER_ACTOR.raw,
                  DELEGATE_ACTOR.raw,
                  { id: WORKER_ID, name: "Worker", founder: false, active: true, mode: "ai", revision: 1 },
                ],
              },
              warnings: [],
            },
          });
        case "taskSummary":
          return jsonRes(200, { ok: true, response: { data: { counts: {}, total: 0 }, warnings: [] } });
        default:
          return jsonRes(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
      }
    }
    if (url === "/api/mutate") {
      const mutation = body.mutation as Mutation;
      mutations.push(mutation);
      if (opts.onMutate) {
        const res = opts.onMutate(mutation);
        if (!res.ok) {
          return jsonRes(res.status ?? 400, {
            ok: false,
            error: res.error ?? { code: "permission-denied", message: "Denied" },
          });
        }
        return jsonRes(200, {
          ok: true,
          response: { data: res.data ?? {}, warnings: [] },
          proposal: {
            id: "ui_synth_op",
            state: "accepted",
            result: res.data ?? {},
            warnings: [],
          },
          snapshot,
        });
      }
      return jsonRes(200, {
        ok: true,
        response: { data: {}, warnings: [] },
        proposal: { id: "ui_synth_op", state: "accepted", result: {}, warnings: [] },
        snapshot,
      });
    }
    return jsonRes(404, { ok: false, error: { code: "not-found", message: `Unhandled ${url}` } });
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockWebSocket);

  return {
    mutations,
    setSessionRecord,
    setSharingRecord,
    pushObservation,
    getEventSockets,
    getTerminalSockets,
  };
}

const ModalHost: React.FC<{ request: Omit<ProtectedTerminalRequest, "id"> }> = ({ request }) => {
  const { snapshot, terminalRequest, openProtectedTerminal } = useApp();
  useEffect(() => {
    if (snapshot.connected && !terminalRequest) {
      openProtectedTerminal(request);
    }
  }, [snapshot.connected, terminalRequest, openProtectedTerminal, request]);

  return terminalRequest ? <ProtectedTerminalModal request={terminalRequest} /> : null;
};

function makeFounderSession(overrides: JSONObject = {}): JSONObject {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    id: SESSION_ID,
    requester_id: FOUNDER_ID,
    target_id: WORKER_ID,
    mode: "vnc",
    purpose: "sharing",
    state: "active",
    open_requested: true,
    expires_at: 0,
    revision: 2,
    created_at: nowSec - 10,
    screen_id: "display-1",
    selection_revision: 1,
    input_requested_by: "",
    input_granted: false,
    input_lease_id: "",
    input_epoch: 0,
    server_observed_at: nowSec,
    ...overrides,
  };
}

function makeLease(overrides: JSONObject = {}): JSONObject {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    id: LEASE_ID,
    requester_id: FOUNDER_ID,
    target_id: WORKER_ID,
    mode: "vnc",
    purpose: "sharing-input",
    parent_session_id: SESSION_ID,
    state: "consented",
    open_requested: true,
    expires_at: 0,
    revision: 1,
    created_at: nowSec,
    screen_id: "display-1",
    selection_revision: 1,
    input_requested_by: FOUNDER_ID,
    input_granted: false,
    server_observed_at: nowSec,
    ...overrides,
  };
}

describe("ProtectedTerminalModal VNC input control with synthetic local sessions", () => {
  afterEach(() => {
    cleanup();
    MockWebSocket.instances = [];
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps Founder request view-only pending native target acknowledgement, distinct from active assistance grants, then clears on release", async () => {
    const initialSession = makeFounderSession();
    const harness = createSyntheticHarness({
      actor: FOUNDER_ACTOR,
      sessions: [initialSession],
      // Active assistance grants must NEVER imply VNC input control
      grants: [
        {
          id: GRANT_ID,
          requester_id: FOUNDER_ID,
          target_id: WORKER_ID,
          mode: "vnc",
          purpose: "authentication",
          active: true,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
      ],
      onMutate: (mutation) => {
        if (mutation.kind === "sharingInput") {
          const pendingSession = makeFounderSession({
            revision: 3,
            input_requested_by: FOUNDER_ID,
            input_granted: false,
            input_lease_id: LEASE_ID,
          });
          const pendingLease = makeLease({ state: "consented", input_granted: false });
          harness.setSessionRecord(pendingSession);
          harness.setSessionRecord(pendingLease);
          return { ok: true, data: pendingSession };
        }
        if (mutation.kind === "sharingReleaseInput") {
          const clearedSession = makeFounderSession({
            revision: 5,
            input_requested_by: "",
            input_granted: false,
            input_lease_id: "",
            input_epoch: 1,
          });
          const closedLease = makeLease({
            revision: 3,
            state: "closed",
            input_requested_by: "",
            input_granted: false,
          });
          harness.setSessionRecord(clearedSession);
          harness.setSessionRecord(closedLease);
          return { ok: true, data: clearedSession };
        }
        return { ok: true, data: {} };
      },
    });

    render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Screen Session (noVNC) · Worker",
            mode: "vnc",
            command: ["share", "open", WORKER_ID, "--mode", "vnc"],
            targetAgentId: WORKER_ID,
            sessionId: SESSION_ID,
            sessionPurpose: "sharing",
          }}
        />
      </AppProvider>,
    );

    // Starts strictly view-only despite active assistance grant
    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("View-only");
      expect(screen.getByTestId("vnc-input-action")).toBeEnabled();
      expect(screen.getByTestId("vnc-input-action")).toHaveTextContent("Request input");
    });
    expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");

    // Founder requests input -> sends real sharingInput mutation, stays view-only pending native ack
    fireEvent.click(screen.getByTestId("vnc-input-action"));

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent(
        /View-only · Pending acknowledgement/i,
      );
      expect(screen.getByTestId("vnc-input-action")).toHaveTextContent("Cancel input request");
    });
    expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");
    expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-view-only", "true");
    expect(harness.mutations[0]).toMatchObject({
      kind: "sharingInput",
      target: SESSION_ID,
      revision: 2,
      body: { action: "request-input" },
    });

    // Native target acknowledges grant-input on lease + session -> now transitions to Input granted
    const grantedSession = makeFounderSession({
      revision: 4,
      input_requested_by: FOUNDER_ID,
      input_granted: true,
      input_lease_id: LEASE_ID,
    });
    const grantedLease = makeLease({
      revision: 2,
      state: "active",
      input_granted: true,
    });
    harness.setSessionRecord(grantedSession);
    harness.setSessionRecord(grantedLease);
    act(() => {
      harness.pushObservation({ kind: "session", id: SESSION_ID }, grantedSession);
      harness.pushObservation({ kind: "session", id: LEASE_ID }, grantedLease);
    });

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("Input granted");
      expect(screen.getByTestId("vnc-input-action")).toHaveTextContent("Release input");
      expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "true");
    });

    // Founder clicks Release input -> sends sharingReleaseInput and clears control
    fireEvent.click(screen.getByTestId("vnc-input-action"));

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("View-only");
      expect(screen.getByTestId("vnc-input-action")).toHaveTextContent("Request input");
      expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");
    });
    expect(harness.mutations[1]).toMatchObject({
      kind: "sharingReleaseInput",
      target: SESSION_ID,
      revision: 4,
      body: { action: "revoke-input" },
    });
  });

  it("never implies control when input request is denied or target denies the lease", async () => {
    const initialSession = makeFounderSession();
    const harness = createSyntheticHarness({
      actor: FOUNDER_ACTOR,
      sessions: [initialSession],
      onMutate: () => ({
        ok: false,
        status: 400,
        error: {
          code: "prerequisite",
          message: "active execution must reach a task-safe checkpoint before input is granted",
        },
      }),
    });

    render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Screen Session (noVNC) · Worker",
            mode: "vnc",
            command: ["share", "open", WORKER_ID, "--mode", "vnc"],
            targetAgentId: WORKER_ID,
            sessionId: SESSION_ID,
            sessionPurpose: "sharing",
          }}
        />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-action")).toBeEnabled();
    });

    fireEvent.click(screen.getByTestId("vnc-input-action"));

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("View-only · Input denied");
      expect(screen.getByTestId("vnc-input-status-detail")).toHaveTextContent(/task-safe checkpoint/i);
    });
    expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");
    expect(screen.getByTestId("vnc-input-action")).toHaveTextContent("Request input");

    // Target-denied lease via observer push also stays view-only
    const deniedLease = makeLease({ state: "denied", input_granted: false, revision: 2 });
    const pendingSession = makeFounderSession({
      revision: 3,
      input_requested_by: FOUNDER_ID,
      input_granted: false,
      input_lease_id: LEASE_ID,
    });
    harness.setSessionRecord(pendingSession);
    harness.setSessionRecord(deniedLease);
    act(() => {
      harness.pushObservation({ kind: "session", id: SESSION_ID }, pendingSession);
      harness.pushObservation({ kind: "session", id: LEASE_ID }, deniedLease);
    });

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("View-only · Input denied");
      expect(screen.getByTestId("vnc-input-action")).toBeDisabled();
      expect(screen.getByTestId("vnc-input-disabled-reason")).toHaveTextContent(/denied/i);
    });
    expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");
  });

  it("clears granted control immediately on disconnect or viewer exit and disables Request input with a reason", async () => {
    const grantedSession = makeFounderSession({
      revision: 4,
      input_requested_by: FOUNDER_ID,
      input_granted: true,
      input_lease_id: LEASE_ID,
    });
    const grantedLease = makeLease({ revision: 2, state: "active", input_granted: true });
    const harness = createSyntheticHarness({
      actor: FOUNDER_ACTOR,
      sessions: [grantedSession, grantedLease],
    });

    render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Screen Session (noVNC) · Worker",
            mode: "vnc",
            command: ["share", "open", WORKER_ID, "--mode", "vnc"],
            targetAgentId: WORKER_ID,
            sessionId: SESSION_ID,
            sessionPurpose: "sharing",
          }}
        />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("Input granted");
      expect(screen.getByTitle("Foundation Loopback noVNC Viewer")).toBeInTheDocument();
    });

    // Simulate terminal WebSocket disconnect while input was granted
    act(() => {
      for (const ws of harness.getTerminalSockets()) {
        ws.emitClose();
      }
    });

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("Disconnected · View-only");
      expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");
      expect(screen.getByTestId("vnc-input-action")).toBeDisabled();
      expect(screen.getByTestId("vnc-input-disabled-reason")).toHaveTextContent(/disconnected/i);
      expect(screen.queryByTitle("Foundation Loopback noVNC Viewer")).toBeNull();
      expect(screen.getByTestId("vnc-viewer-inactive")).toBeInTheDocument();
    });
  });

  it("clears granted input automatically when lease or session expires", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const expiringSession = makeFounderSession({
      revision: 4,
      input_requested_by: FOUNDER_ID,
      input_granted: true,
      input_lease_id: LEASE_ID,
      server_observed_at: nowSec,
      expires_at: nowSec + 2,
    });
    const expiringLease = makeLease({
      revision: 2,
      state: "active",
      input_granted: true,
      server_observed_at: nowSec,
      expires_at: nowSec + 2,
    });
    createSyntheticHarness({
      actor: FOUNDER_ACTOR,
      sessions: [expiringSession, expiringLease],
    });

    render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Screen Session (noVNC) · Worker",
            mode: "vnc",
            command: ["share", "open", WORKER_ID, "--mode", "vnc"],
            targetAgentId: WORKER_ID,
            sessionId: SESSION_ID,
            sessionPurpose: "sharing",
          }}
        />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("Input granted");
    });

    // Wait for real 2s expiry tick to expire the session and clear control automatically
    await waitFor(
      () => {
        expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent(/Expired · View-only/i);
        expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");
        expect(screen.getByTestId("vnc-input-action")).toBeDisabled();
        expect(screen.getByTestId("vnc-input-disabled-reason")).toHaveTextContent(/expired/i);
      },
      { timeout: 4500 },
    );
  });

  it("does not offer input controls to delegates even with active sharing approval grants", async () => {
    const delegateSession = makeFounderSession({
      requester_id: DELEGATE_ID,
      grant_id: GRANT_ID,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    });
    createSyntheticHarness({
      actor: DELEGATE_ACTOR,
      sessions: [delegateSession],
      grants: [
        {
          id: GRANT_ID,
          requester_id: DELEGATE_ID,
          target_id: WORKER_ID,
          mode: "vnc",
          purpose: "sharing",
          active: true,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
      ],
    });

    render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Screen Session (noVNC) · Worker",
            mode: "vnc",
            command: ["share", "open", WORKER_ID, "--mode", "vnc", "--grant", GRANT_ID],
            targetAgentId: WORKER_ID,
            grantId: GRANT_ID,
            sessionId: SESSION_ID,
            sessionPurpose: "sharing",
          }}
        />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("View-only (delegate)");
    });
    expect(screen.queryByTestId("vnc-input-action")).toBeNull();
    expect(screen.queryByRole("button", { name: /request input|release input/i })).toBeNull();
  });

  it("does not offer input controls on protected credential views (assistance open or protected sharing screen)", async () => {
    createSyntheticHarness({
      actor: FOUNDER_ACTOR,
      sessions: [
        makeFounderSession({
          purpose: "authentication",
          grant_id: GRANT_ID,
          expires_at: Math.floor(Date.now() / 1000) + 300,
        }),
      ],
    });

    const first = render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Assistance · Worker",
            mode: "vnc",
            command: ["assistance", "open", GRANT_ID, "--ttl", "300"],
            targetAgentId: WORKER_ID,
            grantId: GRANT_ID,
            sessionPurpose: "authentication",
            protectedView: true,
          }}
        />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("Protected credential view");
    });
    expect(screen.queryByTestId("vnc-input-action")).toBeNull();
    expect(screen.queryByRole("button", { name: /request input|release input/i })).toBeNull();

    first.unmount();
    MockWebSocket.instances = [];

    // Now verify Founder sharing view on a screen marked protected: true by target
    createSyntheticHarness({
      actor: FOUNDER_ACTOR,
      sessions: [makeFounderSession()],
      sharing: {
        agent_id: WORKER_ID,
        terminals: [],
        terminal_id: "",
        screen_id: "display-1",
        protected: true,
        revision: 2,
        selection_revision: 2,
      },
    });

    render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Screen Session (noVNC) · Worker",
            mode: "vnc",
            command: ["share", "open", WORKER_ID, "--mode", "vnc"],
            targetAgentId: WORKER_ID,
            sessionId: SESSION_ID,
            sessionPurpose: "sharing",
          }}
        />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("Protected credential view");
    });
    expect(screen.queryByTestId("vnc-input-action")).toBeNull();
    expect(screen.queryByRole("button", { name: /request input|release input/i })).toBeNull();
  });

  it("disables unavailable Founder actions with a visible reason (Preview mode and unopened session)", async () => {
    createSyntheticHarness({
      actor: FOUNDER_ACTOR,
      preview: true,
      sessions: [makeFounderSession()],
    });

    const first = render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Screen Session (noVNC) · Worker",
            mode: "vnc",
            command: ["share", "open", WORKER_ID, "--mode", "vnc"],
            targetAgentId: WORKER_ID,
            sessionPurpose: "sharing",
          }}
        />
      </AppProvider>,
    );

    await waitFor(() => {
      const btn = screen.getByTestId("vnc-input-action");
      expect(btn).toBeDisabled();
      expect(btn).toHaveAttribute("title", expect.stringMatching(/preview/i));
      expect(screen.getByTestId("vnc-input-disabled-reason")).toHaveTextContent(/preview/i);
    });

    first.unmount();
    MockWebSocket.instances = [];

    // Connected Founder session not yet opened (open_requested: false)
    createSyntheticHarness({
      actor: FOUNDER_ACTOR,
      preview: false,
      sessions: [makeFounderSession({ open_requested: false })],
    });

    render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Screen Session (noVNC) · Worker",
            mode: "vnc",
            command: ["share", "open", WORKER_ID, "--mode", "vnc"],
            targetAgentId: WORKER_ID,
            sessionId: SESSION_ID,
            sessionPurpose: "sharing",
          }}
        />
      </AppProvider>,
    );

    await waitFor(() => {
      const btn = screen.getByTestId("vnc-input-action");
      expect(btn).toBeDisabled();
      expect(btn).toHaveAttribute("title", expect.stringMatching(/opened/i));
      expect(screen.getByTestId("vnc-input-disabled-reason")).toHaveTextContent(/opened/i);
    });
  });

  it("auto-discovers Founder sharing session without explicit sessionId, supports cancelling pending request, handles process exit, and clears input on lease-only expiry", async () => {
    const permanentSession = makeFounderSession({ expires_at: 0 });
    const harness = createSyntheticHarness({
      actor: FOUNDER_ACTOR,
      sessions: [permanentSession],
      onMutate: (mutation) => {
        if (mutation.kind === "sharingInput") {
          const pendingSession = makeFounderSession({
            revision: 3,
            expires_at: 0,
            input_requested_by: FOUNDER_ID,
            input_granted: false,
            input_lease_id: LEASE_ID,
          });
          const pendingLease = makeLease({ state: "consented", input_granted: false });
          harness.setSessionRecord(pendingSession);
          harness.setSessionRecord(pendingLease);
          return { ok: true, data: pendingSession };
        }
        if (mutation.kind === "sharingReleaseInput") {
          const cancelledSession = makeFounderSession({
            revision: 4,
            expires_at: 0,
            input_requested_by: "",
            input_granted: false,
            input_lease_id: "",
            input_epoch: 1,
          });
          const closedLease = makeLease({
            revision: 2,
            state: "closed",
            input_requested_by: "",
            input_granted: false,
          });
          harness.setSessionRecord(cancelledSession);
          harness.setSessionRecord(closedLease);
          return { ok: true, data: cancelledSession };
        }
        return { ok: true, data: {} };
      },
    });

    render(
      <AppProvider>
        <ModalHost
          request={{
            title: "Screen Session (noVNC) · Worker",
            mode: "vnc",
            command: ["share", "open", WORKER_ID, "--mode", "vnc"],
            targetAgentId: WORKER_ID,
            sessionPurpose: "sharing",
          }}
        />
      </AppProvider>,
    );

    // Discovers SESSION_ID automatically from sessions list
    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-action")).toBeEnabled();
      expect(screen.getByTestId("vnc-input-action")).toHaveTextContent("Request input");
    });

    // Request input -> pending -> Cancel input request -> returns to view-only
    fireEvent.click(screen.getByTestId("vnc-input-action"));
    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-action")).toHaveTextContent("Cancel input request");
      expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");
    });

    fireEvent.click(screen.getByTestId("vnc-input-action"));
    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-action")).toHaveTextContent("Request input");
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("View-only");
    });

    // Grant input with a short-lived lease on the permanent Founder sharing session
    const leaseNow = Math.floor(Date.now() / 1000);
    const grantedPermanent = makeFounderSession({
      revision: 6,
      expires_at: 0,
      input_requested_by: FOUNDER_ID,
      input_granted: true,
      input_lease_id: LEASE_ID,
    });
    const expiringLeaseOnly = makeLease({
      revision: 4,
      state: "active",
      input_granted: true,
      server_observed_at: leaseNow,
      expires_at: leaseNow + 2,
    });
    harness.setSessionRecord(grantedPermanent);
    harness.setSessionRecord(expiringLeaseOnly);
    act(() => {
      harness.pushObservation({ kind: "session", id: SESSION_ID }, grantedPermanent);
      harness.pushObservation({ kind: "session", id: LEASE_ID }, expiringLeaseOnly);
    });

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("Input granted");
    });

    // Lease-only expiry clears input even while permanent session stays alive
    await waitFor(
      () => {
        expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent(/Input lease expired/i);
        expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");
      },
      { timeout: 4500 },
    );

    // Re-grant with unexpired lease, then simulate terminal process exit -> clears control with exit code reason
    const freshLease = makeLease({
      revision: 5,
      state: "active",
      input_granted: true,
      expires_at: 0,
    });
    harness.setSessionRecord(freshLease);
    act(() => {
      harness.pushObservation({ kind: "session", id: LEASE_ID }, freshLease);
    });
    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("Input granted");
    });

    act(() => {
      for (const ws of harness.getTerminalSockets()) {
        ws.emitMessage({ type: "exit", code: 2 });
      }
    });

    await waitFor(() => {
      expect(screen.getByTestId("vnc-input-status-badge")).toHaveTextContent("Disconnected · View-only");
      expect(screen.getByTestId("vnc-input-status-panel")).toHaveAttribute("data-control-granted", "false");
      expect(screen.getByTestId("vnc-input-action")).toBeDisabled();
      expect(screen.getByTestId("vnc-input-disabled-reason")).toHaveTextContent(/exit code 2/i);
    });
  });
});
