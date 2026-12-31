import React, { useEffect, useRef } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKey } from "../shared/commands";
import type { AgentSnapshot, ConnectionSnapshot, JSONObject, Mutation, ReadQuery } from "../shared/types";
import { AppProvider, useApp } from "../src/state/AppContext";
import { AssistanceWorkspace } from "../src/workspaces/AssistanceWorkspace";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const TARGET_A_ID = "agent_22222222222222222222222222222222";
const TARGET_B_ID = "agent_33333333333333333333333333333333";
const DELEGATE_ID = "agent_44444444444444444444444444444444";
const PROJECT_ID = "project_55555555555555555555555555555555";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class MockWebSocket {
  public static instances: MockWebSocket[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;
  public closed = false;

  constructor(public readonly url: string) {
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (!this.closed) this.onopen?.();
    });
  }

  public sendJson(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  public triggerDisconnect(): void {
    this.onclose?.();
  }

  public close(): void {
    this.closed = true;
  }
}

interface FixtureState {
  serverNow: number;
  actor: AgentSnapshot;
  agents: JSONObject[];
  sharingByAgent: Record<string, JSONObject>;
  sharingFailureByAgent: Record<string, { status: number; code: string; message: string } | undefined>;
  sessions: JSONObject[];
  grants: JSONObject[];
  subscriptionsLog: ReadQuery[][];
  mutationsLog: Mutation[];
  terminalOpenCalls: number;
  queryHook?: (q: ReadQuery) => Promise<Response> | null;
}

function createDisposableFixture(actorRole: "founder" | "target" | "delegate", serverNow = 1_700_000_000): FixtureState {
  const founderAgent: JSONObject = {
    id: FOUNDER_ID,
    name: "Mira",
    founder: true,
    active: true,
    mode: "manual",
    revision: 2,
    screens: [],
  };
  const targetA: JSONObject = {
    id: TARGET_A_ID,
    name: "Atlas",
    founder: false,
    active: true,
    mode: "ai",
    revision: 4,
    screens: [
      {
        id: "display-0",
        name: "Atlas Display 0",
        scope: "screen",
        width: 1920,
        height: 1080,
        primary: true,
        applications: ["Chromium", "Terminal"],
      },
      {
        id: "desktop-1",
        name: "Atlas Whole Desktop",
        scope: "desktop",
        width: 2560,
        height: 1440,
        primary: false,
        applications: [],
      },
    ],
  };
  const targetB: JSONObject = {
    id: TARGET_B_ID,
    name: "Ember",
    founder: false,
    active: true,
    mode: "ai",
    revision: 3,
    screens: [],
  };
  const delegateAgent: JSONObject = {
    id: DELEGATE_ID,
    name: "Nora",
    founder: false,
    active: true,
    mode: "manual",
    revision: 2,
    screens: [],
  };

  const actorRaw =
    actorRole === "founder" ? founderAgent : actorRole === "target" ? targetA : delegateAgent;
  const actor: AgentSnapshot = {
    raw: actorRaw,
    id: String(actorRaw.id),
    name: String(actorRaw.name),
    mode: actorRaw.mode === "ai" ? "ai" : "manual",
    revision: Number(actorRaw.revision),
    founder: Boolean(actorRaw.founder),
    active: true,
  };

  const sharingGrantId = "assistance_share_delegate_01";
  const authGrantId = "assistance_auth_atlas_01";

  return {
    serverNow,
    actor,
    agents: [founderAgent, targetA, targetB, delegateAgent],
    sharingByAgent: {
      [TARGET_A_ID]: {
        agent_id: TARGET_A_ID,
        terminals: [
          {
            id: "term_atlas_shell",
            name: "Atlas Main Shell",
            generation: "g1",
            kind: "shell",
            can_input: true,
            protected: false,
          },
          {
            id: "execution",
            name: "Current execution output",
            generation: "g1",
            kind: "execution",
            can_input: false,
            protected: false,
          },
        ],
        terminal_id: "term_atlas_shell",
        screen_id: "display-0",
        terminal_backend: "tmux",
        terminal_status: "ready",
        screen_status: "ready",
        protected: false,
        follow_execution: false,
        revision: 2,
        selection_revision: 2,
        updated_at: serverNow - 60,
        server_observed_at: serverNow,
      },
      [TARGET_B_ID]: {
        agent_id: TARGET_B_ID,
        terminals: [
          {
            id: "term_ember_shell",
            name: "Ember Headless Shell",
            generation: "g1",
            kind: "shell",
            can_input: true,
            protected: false,
          },
        ],
        terminal_id: "term_ember_shell",
        screen_id: "",
        terminal_backend: "tmux",
        terminal_status: "ready",
        screen_status: "",
        protected: false,
        follow_execution: false,
        revision: 1,
        selection_revision: 1,
        updated_at: serverNow - 120,
        server_observed_at: serverNow,
      },
      [DELEGATE_ID]: {
        agent_id: DELEGATE_ID,
        terminals: [],
        terminal_id: "",
        screen_id: "",
        terminal_backend: "",
        terminal_status: "",
        screen_status: "",
        protected: false,
        follow_execution: true,
        revision: 0,
        selection_revision: 0,
        updated_at: 0,
        server_observed_at: serverNow,
      },
    },
    sharingFailureByAgent: {},
    sessions: [
      {
        id: "session_founder_01",
        requester_id: FOUNDER_ID,
        target_id: TARGET_A_ID,
        project_id: "",
        mode: "tmux",
        purpose: "sharing",
        provider: "",
        reason: "Founder viewing",
        state: "active",
        open_requested: true,
        expires_at: 0,
        revision: 2,
        created_at: serverNow - 600,
        grant_id: "",
        screen_id: "",
        application_id: "",
        desktop_fallback: false,
        terminal_id: "term_atlas_shell",
        selection_revision: 2,
        input_requested_by: "",
        input_granted: false,
        input_lease_id: "",
        parent_session_id: "",
        input_epoch: 0,
        server_observed_at: serverNow,
      },
      {
        id: "session_delegate_02",
        requester_id: DELEGATE_ID,
        target_id: TARGET_A_ID,
        project_id: PROJECT_ID,
        mode: "vnc",
        purpose: "sharing",
        provider: "",
        reason: "Delegate bounded viewing",
        state: "active",
        open_requested: true,
        expires_at: serverNow + 1800, // 30m left relative to server_observed_at
        revision: 2,
        created_at: serverNow - 300,
        grant_id: sharingGrantId,
        screen_id: "display-0",
        application_id: "",
        desktop_fallback: false,
        terminal_id: "",
        selection_revision: 2,
        input_requested_by: "",
        input_granted: false,
        input_lease_id: "",
        parent_session_id: "",
        input_epoch: 0,
        server_observed_at: serverNow,
      },
      {
        id: "handoff_input_01",
        requester_id: FOUNDER_ID,
        target_id: TARGET_A_ID,
        project_id: "",
        mode: "tmux",
        purpose: "sharing-input",
        provider: "",
        reason: "Temporary input handoff",
        state: "active",
        open_requested: true,
        expires_at: 0,
        revision: 2,
        created_at: serverNow - 60,
        grant_id: "",
        screen_id: "",
        application_id: "",
        desktop_fallback: false,
        terminal_id: "term_atlas_shell",
        selection_revision: 2,
        input_requested_by: FOUNDER_ID,
        input_granted: true,
        input_lease_id: "",
        parent_session_id: "session_founder_01",
        input_epoch: 1,
        server_observed_at: serverNow,
      },
    ],
    grants: [
      {
        id: sharingGrantId,
        requester_id: DELEGATE_ID,
        target_id: TARGET_A_ID,
        project_id: PROJECT_ID,
        mode: "both",
        purpose: "sharing",
        provider: "",
        active: true,
        revision: 1,
        created_by: FOUNDER_ID,
        created_at: serverNow - 600,
        updated_at: serverNow - 600,
        reason: "Pair debugging window",
        desktop_fallback: false,
        expires_at: serverNow + 1800,
      },
      {
        id: authGrantId,
        requester_id: FOUNDER_ID,
        target_id: TARGET_A_ID,
        project_id: PROJECT_ID,
        mode: "tmux",
        purpose: "authentication",
        provider: "copilot",
        active: true,
        revision: 1,
        created_by: FOUNDER_ID,
        created_at: serverNow - 1200,
        updated_at: serverNow - 1200,
        reason: "Copilot sign-in assistance",
        desktop_fallback: false,
        expires_at: 0,
      },
    ],
    subscriptionsLog: [],
    mutationsLog: [],
    terminalOpenCalls: 0,
  };
}

function makeSnapshot(fixture: FixtureState): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_test",
      agent_id: fixture.actor.id,
      device_id: "dev_test",
      generation: 1,
    },
    actor: fixture.actor,
    availableCommands: ["status", "agent", "share", "session", "assistance"],
    unresolvedCount: 0,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  const cloned = JSON.parse(JSON.stringify(payload));
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => cloned,
  } as unknown as Response;
}

function installFixtureMocks(fixture: FixtureState): void {
  MockWebSocket.instances = [];
  vi.stubGlobal("WebSocket", MockWebSocket);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (url === "/api/terminal/open") {
        fixture.terminalOpenCalls += 1;
        return jsonResponse({ ok: false, error: { code: "invalid", message: "No live viewing in tests" } }, 500);
      }
      if (url === "/api/connection") {
        return jsonResponse({ ok: true, snapshot: makeSnapshot(fixture) });
      }
      if (url === "/api/proposals" || url === "/api/saved-filters" || url === "/api/chat/conversations") {
        return jsonResponse({ ok: true, items: [] });
      }
      if (url === "/api/chat/providers") {
        return jsonResponse({ ok: true, providers: [] });
      }
      if (url === "/api/subscriptions") {
        fixture.subscriptionsLog.push((body.queries ?? []) as ReadQuery[]);
        return jsonResponse({ ok: true });
      }
      if (url === "/api/query") {
        const q = body as ReadQuery;
        if (fixture.queryHook) {
          const hooked = fixture.queryHook(q);
          if (hooked) return hooked;
        }
        switch (q.kind) {
          case "agents":
            return jsonResponse({ ok: true, response: { data: { items: fixture.agents }, warnings: [] } });
          case "agent": {
            const found = fixture.agents.find((a) => a.id === q.id);
            if (!found) {
              return jsonResponse({ ok: false, error: { code: "not-found", message: "Agent not found" } }, 404);
            }
            return jsonResponse({ ok: true, response: { data: found, warnings: [] } });
          }
          case "sharing": {
            const targetId = q.id ?? "";
            const err = fixture.sharingFailureByAgent[targetId];
            if (err) {
              return jsonResponse(
                { ok: false, error: { code: err.code, message: err.message } },
                err.status,
              );
            }
            const record = fixture.sharingByAgent[targetId];
            if (!record) {
              return jsonResponse(
                { ok: false, error: { code: "not-found", message: "Sharing record not found" } },
                404,
              );
            }
            return jsonResponse({
              ok: true,
              response: { data: { ...record, server_observed_at: fixture.serverNow }, warnings: [] },
            });
          }
          case "sharingSessions": {
            const targetId = q.id ?? "";
            if (!fixture.actor.founder && fixture.actor.id !== targetId) {
              return jsonResponse(
                { ok: false, error: { code: "permission-denied", message: "Denied" } },
                403,
              );
            }
            const items = fixture.sessions
              .filter((s) => s.target_id === targetId && s.purpose === "sharing" && (s.state === "active" || s.state === "consented"))
              .map((s) => ({ ...s, server_observed_at: fixture.serverNow }));
            return jsonResponse({ ok: true, response: { data: { items }, warnings: [] } });
          }
          case "sessions": {
            const items = fixture.sessions
              .filter(
                (s) =>
                  (s.requester_id === fixture.actor.id || s.target_id === fixture.actor.id) &&
                  ["requested", "consented", "active"].includes(String(s.state)),
              )
              .map((s) => ({ ...s, server_observed_at: fixture.serverNow }));
            return jsonResponse({ ok: true, response: { data: { items }, warnings: [] } });
          }
          case "grants": {
            const items = fixture.grants.filter((g) => g.active === true);
            return jsonResponse({ ok: true, response: { data: { items }, warnings: [] } });
          }
          default:
            return jsonResponse({ ok: true, response: { data: { items: [] }, warnings: [] } });
        }
      }
      if (url === "/api/mutate") {
        const mutation = body.mutation as Mutation;
        fixture.mutationsLog.push(mutation);
        if (mutation.kind === "sharingSelect") {
          const targetId = mutation.target ?? "";
          const rec = fixture.sharingByAgent[targetId];
          if (!rec) {
            return jsonResponse({ ok: false, error: { code: "not-found", message: "Not found" } }, 404);
          }
          const m = String(mutation.body?.mode ?? "");
          const rid = String(mutation.body?.resource_id ?? "");
          if (m === "tmux") {
            rec.terminal_id = rid;
            rec.follow_execution = rid === "execution";
          } else if (m === "vnc") {
            rec.screen_id = rid;
          }
          rec.revision = Number(rec.revision) + 1;
          rec.selection_revision = Number(rec.selection_revision) + 1;
          return jsonResponse({
            ok: true,
            response: { data: rec, warnings: [] },
            proposal: { id: "op_select", state: "accepted", result: rec },
            snapshot: makeSnapshot(fixture),
          });
        }
        if (mutation.kind === "sharingRevoke" || mutation.kind === "assistanceRevoke") {
          // Matches real fdn: RevokeAssistance deactivates the grant without immediately deleting session rows
          const g = fixture.grants.find((x) => x.id === mutation.target);
          if (g) {
            g.active = false;
            g.revision = Number(g.revision) + 1;
          }
          return jsonResponse({
            ok: true,
            response: { data: g ?? {}, warnings: [] },
            proposal: { id: "op_revoke_grant", state: "accepted", result: g ?? {} },
            snapshot: makeSnapshot(fixture),
          });
        }
        if (mutation.kind === "sharingReleaseInput") {
          // Matches real fdn: clears input_requested_by/input_granted on parent and lease,
          // leaving an active sharing-input lease in state "active" until target cleanup closes it.
          const s = fixture.sessions.find((x) => x.id === mutation.target);
          if (s) {
            s.input_requested_by = "";
            s.input_granted = false;
            s.input_epoch = Number(s.input_epoch ?? 0) + 1;
            s.revision = Number(s.revision) + 1;
            const leaseId = String(s.input_lease_id ?? "");
            if (leaseId) {
              const lease = fixture.sessions.find((l) => l.id === leaseId);
              if (lease) {
                lease.input_requested_by = "";
                lease.input_granted = false;
                if (lease.state === "consented") {
                  lease.state = "closed";
                }
                lease.revision = Number(lease.revision) + 1;
              }
            }
          }
          return jsonResponse({
            ok: true,
            response: { data: s ?? {}, warnings: [] },
            proposal: { id: "op_release_input", state: "accepted", result: s ?? {} },
            snapshot: makeSnapshot(fixture),
          });
        }
        if (mutation.kind === "sessionClose") {
          const s = fixture.sessions.find((x) => x.id === mutation.target);
          if (s) {
            s.state = mutation.body?.action === "close" ? "closed" : "revoked";
            s.revision = Number(s.revision) + 1;
            if (s.purpose === "sharing-input") {
              const parent = fixture.sessions.find((p) => p.id === s.parent_session_id);
              if (parent) {
                parent.input_granted = false;
                parent.input_requested_by = "";
                parent.input_lease_id = "";
              }
            }
          }
          return jsonResponse({
            ok: true,
            response: { data: s ?? {}, warnings: [] },
            proposal: { id: "op_close_session", state: "accepted", result: s ?? {} },
            snapshot: makeSnapshot(fixture),
          });
        }
        return jsonResponse({
          ok: true,
          response: { data: { ok: true }, warnings: [] },
          proposal: { id: "op_ok", state: "accepted", result: { ok: true } },
          snapshot: makeSnapshot(fixture),
        });
      }

      return jsonResponse({ ok: true });
    }),
  );
}

const SessionsHarness: React.FC = () => {
  const { snapshot, navigate } = useApp();
  const navigatedRef = useRef(false);

  useEffect(() => {
    if (snapshot.connected && !navigatedRef.current) {
      navigatedRef.current = true;
      navigate("sessions");
    }
  }, [snapshot.connected, navigate]);

  return snapshot.connected ? <AssistanceWorkspace /> : <div>Booting...</div>;
};

function renderAssistance(): ReturnType<typeof render> {
  return render(
    <AppProvider>
      <SessionsHarness />
    </AppProvider>,
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AssistanceWorkspace sharing contract UI", () => {
  it("renders disposable two-session fixture with published terminal, configured screen, accurate expiry, and strict separation (no live viewing)", async () => {
    // Deliberately run with server_observed_at far from browser Date.now() to prove clock-skew resilience
    const fixture = createDisposableFixture("founder", 1_700_000_000);
    installFixtureMocks(fixture);

    renderAssistance();

    // Target A (Atlas) is auto-selected for Founder
    await waitFor(() => {
      expect(screen.getByTestId("terminal-row-term_atlas_shell")).toBeInTheDocument();
    });

    // Published terminals & configured screens rendered from sharing contract + target agent.screens
    expect(screen.getByTestId("terminal-row-execution")).toBeInTheDocument();
    expect(screen.getByTestId("screen-row-display-0")).toBeInTheDocument();
    expect(screen.getByTestId("screen-row-desktop-1")).toBeInTheDocument();
    expect(screen.getByTestId("vnc-availability-badge")).toHaveTextContent("VNC available (2 screens)");
    expect(screen.getByTestId("open-vnc-btn")).toBeEnabled();

    // Active sharing sessions card shows both viewers with accurate expiry
    const viewersCard = screen.getByTestId("sharing-viewers-card");
    expect(within(viewersCard).getByTestId("viewer-row-session_founder_01")).toBeInTheDocument();
    expect(within(viewersCard).getByTestId("viewer-row-session_delegate_02")).toBeInTheDocument();
    expect(within(viewersCard).getByTestId("viewer-expiry-session_founder_01")).toHaveTextContent(
      "No timed expiry (permanent)",
    );
    expect(within(viewersCard).getByTestId("viewer-expiry-session_delegate_02")).toHaveTextContent(
      "30m left",
    );
    // Input lease must NOT appear inside viewers card
    expect(within(viewersCard).queryByText("handoff_input_01")).not.toBeInTheDocument();

    // Input leases card is strictly separate from viewers and assistance grants
    const leasesCard = screen.getByTestId("input-leases-card");
    expect(within(leasesCard).getByTestId("input-lease-row-handoff_input_01")).toBeInTheDocument();
    expect(within(leasesCard).getByText("session_founder_01")).toBeInTheDocument();
    expect(within(leasesCard).queryByText("assistance_auth_atlas_01")).not.toBeInTheDocument();

    // Sharing approvals card has only purpose: "sharing"
    const approvalsCard = screen.getByTestId("sharing-approvals-card");
    expect(within(approvalsCard).getByTestId("sharing-approval-row-assistance_share_delegate_01")).toBeInTheDocument();
    expect(within(approvalsCard).queryByTestId("assistance-grant-row-assistance_auth_atlas_01")).not.toBeInTheDocument();

    // Assistance grants card has only purpose: "authentication" (with "Until revoked", never "Time not recorded")
    const grantsCard = screen.getByTestId("assistance-grants-card");
    expect(within(grantsCard).getByTestId("assistance-grant-row-assistance_auth_atlas_01")).toBeInTheDocument();
    expect(within(grantsCard).getByTestId("assistance-grant-expiry-assistance_auth_atlas_01")).toHaveTextContent(
      "Until revoked (no timed expiry)",
    );
    expect(within(grantsCard).queryByTestId("sharing-approval-row-assistance_share_delegate_01")).not.toBeInTheDocument();
    expect(within(grantsCard).queryByText("handoff_input_01")).not.toBeInTheDocument();

    // Resource selection is locked while active input lease is granted
    expect(screen.getByTestId("selection-locked-input-notice")).toBeInTheDocument();
    expect(screen.getByTestId("select-terminal-execution")).toBeDisabled();
    expect(screen.getByTestId("select-screen-desktop-1")).toBeDisabled();

    // Releasing the input lease unlocks selection and lets Founder select terminal & screen
    fireEvent.click(within(leasesCard).getByTestId("release-lease-handoff_input_01"));
    await waitFor(() => {
      expect(screen.getByTestId("no-input-leases")).toBeInTheDocument();
      expect(screen.getByTestId("select-terminal-execution")).toBeEnabled();
      expect(screen.getByTestId("select-screen-desktop-1")).toBeEnabled();
    });

    fireEvent.click(screen.getByTestId("select-terminal-execution"));
    await waitFor(() => {
      expect(fixture.mutationsLog.some((m) => m.kind === "sharingSelect" && m.body?.resource_id === "execution")).toBe(true);
      expect(screen.getByTestId("select-terminal-execution")).toBeDisabled();
    });

    fireEvent.click(screen.getByTestId("select-screen-desktop-1"));
    await waitFor(() => {
      expect(
        fixture.mutationsLog.some(
          (m) => m.kind === "sharingSelect" && m.body?.mode === "vnc" && m.body?.resource_id === "desktop-1",
        ),
      ).toBe(true);
      expect(screen.getByTestId("select-screen-desktop-1")).toBeDisabled();
    });

    // Zero live viewing calls occurred
    expect(fixture.terminalOpenCalls).toBe(0);
  });

  it("allows target itself in AI mode to select resources, while delegates get read-only view with no select buttons", async () => {
    // 1) Target agent (Atlas, in AI mode) viewing itself
    const targetFixture = createDisposableFixture("target");
    // No active input lease blocking selection
    targetFixture.sessions = targetFixture.sessions.filter((s) => s.purpose !== "sharing-input");
    installFixtureMocks(targetFixture);

    const { unmount } = renderAssistance();

    await waitFor(() => {
      expect(screen.getByTestId("select-terminal-execution")).toBeEnabled();
      expect(screen.getByTestId("select-screen-desktop-1")).toBeEnabled();
    });
    expect(screen.queryByTestId("selection-readonly-notice")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("select-terminal-execution"));
    await waitFor(() => {
      expect(targetFixture.mutationsLog.some((m) => m.kind === "sharingSelect" && m.target === TARGET_A_ID)).toBe(true);
    });
    unmount();

    // 2) Delegate (Nora) inspecting Atlas (another target)
    const delegateFixture = createDisposableFixture("delegate");
    installFixtureMocks(delegateFixture);

    renderAssistance();

    // Switch target to Atlas
    await waitFor(() => {
      expect(screen.getByTestId("assistance-target-select")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByTestId("assistance-target-select"), { target: { value: TARGET_A_ID } });

    await waitFor(() => {
      expect(screen.getByTestId("terminal-row-term_atlas_shell")).toBeInTheDocument();
      expect(screen.getByTestId("screen-row-display-0")).toBeInTheDocument();
    });

    // Delegate sees read-only badge and ZERO select buttons
    expect(screen.getByTestId("selection-readonly-badge")).toBeInTheDocument();
    expect(screen.getByTestId("selection-readonly-notice")).toBeInTheDocument();
    expect(screen.queryByTestId("select-terminal-term_atlas_shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("select-terminal-execution")).not.toBeInTheDocument();
    expect(screen.queryByTestId("select-screen-display-0")).not.toBeInTheDocument();
    expect(screen.queryByTestId("select-screen-desktop-1")).not.toBeInTheDocument();

    // Delegate sees their own bounded viewer session with accurate remaining time
    expect(screen.getByTestId("viewer-row-session_delegate_02")).toBeInTheDocument();
    expect(screen.getByTestId("viewer-expiry-session_delegate_02")).toHaveTextContent("30m left");
    expect(screen.queryByTestId("viewer-row-session_founder_01")).not.toBeInTheDocument();
  });

  it("resets VNC mode and leaves zero stale state when switching between screen-capable and headless targets", async () => {
    const fixture = createDisposableFixture("founder");
    installFixtureMocks(fixture);

    renderAssistance();

    await waitFor(() => {
      expect(screen.getByTestId("screen-row-display-0")).toBeInTheDocument();
      expect(screen.getByTestId("viewer-row-session_founder_01")).toBeInTheDocument();
    });

    // Choose VNC mode on screen-capable Atlas
    const modeSelect = screen.getByTestId("assistance-mode-select") as HTMLSelectElement;
    fireEvent.change(modeSelect, { target: { value: "vnc" } });
    expect(modeSelect.value).toBe("vnc");

    // Switch target to headless Ember
    fireEvent.change(screen.getByTestId("assistance-target-select"), { target: { value: TARGET_B_ID } });

    await waitFor(() => {
      expect(screen.getByTestId("terminal-row-term_ember_shell")).toBeInTheDocument();
      expect(screen.getByTestId("no-configured-screens-notice")).toBeInTheDocument();
      expect(screen.getByTestId("no-active-viewers")).toBeInTheDocument();
    });

    // VNC availability & mode reset accurately; zero Atlas records leak into Ember
    expect(modeSelect.value).toBe("tmux");
    expect(screen.getByTestId("vnc-availability-badge")).toHaveTextContent("Headless (tmux only)");
    expect(screen.getByTestId("open-vnc-btn")).toBeDisabled();
    expect(screen.queryByTestId("terminal-row-term_atlas_shell")).not.toBeInTheDocument();
    expect(screen.queryByTestId("screen-row-display-0")).not.toBeInTheDocument();
    expect(screen.queryByTestId("viewer-row-session_founder_01")).not.toBeInTheDocument();
    expect(screen.queryByTestId("viewer-row-session_delegate_02")).not.toBeInTheDocument();
    expect(screen.queryByTestId("input-lease-row-handoff_input_01")).not.toBeInTheDocument();
    expect(screen.queryByTestId("assistance-grant-row-assistance_auth_atlas_01")).not.toBeInTheDocument();
    expect(screen.getByTestId("other-target-grants-footnote")).toHaveTextContent("2 active grants on other targets");
  });

  it("clears stale viewers and resources immediately after revoke and live permission-denied", async () => {
    // 1) Founder revokes delegate's sharing approval -> delegate viewer disappears immediately
    // even while sharingSessions mock still contains the unclosed session row (matching real fdn)
    const founderFixture = createDisposableFixture("founder");
    installFixtureMocks(founderFixture);

    const { unmount } = renderAssistance();

    await waitFor(() => {
      expect(screen.getByTestId("viewer-row-session_delegate_02")).toBeInTheDocument();
      expect(screen.getByTestId("sharing-approval-row-assistance_share_delegate_01")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId("revoke-sharing-grant-assistance_share_delegate_01"));

    await waitFor(() => {
      expect(screen.queryByTestId("sharing-approval-row-assistance_share_delegate_01")).not.toBeInTheDocument();
      expect(screen.queryByTestId("viewer-row-session_delegate_02")).not.toBeInTheDocument();
    });
    // Founder's own permanent viewer remains unaffected
    expect(screen.getByTestId("viewer-row-session_founder_01")).toBeInTheDocument();

    // Revoking Founder's viewer session removes it cleanly
    fireEvent.click(screen.getByTestId("revoke-session-session_founder_01"));
    await waitFor(() => {
      expect(screen.queryByTestId("viewer-row-session_founder_01")).not.toBeInTheDocument();
      expect(screen.getByTestId("no-active-viewers")).toBeInTheDocument();
    });
    unmount();

    // 2) Live observer permission-denied clears cached delegate sharing resources and viewer session
    const delegateFixture = createDisposableFixture("delegate");
    installFixtureMocks(delegateFixture);

    renderAssistance();

    await waitFor(() => {
      expect(screen.getByTestId("assistance-target-select")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByTestId("assistance-target-select"), { target: { value: TARGET_A_ID } });

    await waitFor(() => {
      expect(screen.getByTestId("terminal-row-term_atlas_shell")).toBeInTheDocument();
      expect(screen.getByTestId("viewer-row-session_delegate_02")).toBeInTheDocument();
    });

    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    const sharingQ: ReadQuery = { kind: "sharing", id: TARGET_A_ID };
    act(() => {
      ws.sendJson({
        type: "observation",
        event: {
          type: "failure",
          queryKey: queryKey(sharingQ),
          query: sharingQ,
          failure: {
            code: "permission-denied",
            message: "Sharing approval revoked",
            retryable: false,
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("terminal-row-term_atlas_shell")).not.toBeInTheDocument();
      expect(screen.queryByTestId("viewer-row-session_delegate_02")).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("Sharing approval revoked");
    });
  });

  it("refreshes cleanly on observer reconnect and discards out-of-order stale HTTP responses", async () => {
    const fixture = createDisposableFixture("founder");
    installFixtureMocks(fixture);

    renderAssistance();

    await waitFor(() => {
      expect(screen.getByTestId("terminal-row-term_atlas_shell")).toBeInTheDocument();
      expect(screen.getByTestId("viewer-row-session_delegate_02")).toBeInTheDocument();
      expect(screen.getByTestId("vnc-availability-badge")).toHaveTextContent("VNC available (2 screens)");
    });

    // Mutate backend while observer drops: remove screen (now headless), revoke delegate session, switch selected terminal
    const atlas = fixture.agents.find((a) => a.id === TARGET_A_ID)!;
    atlas.screens = [];
    fixture.sharingByAgent[TARGET_A_ID].terminal_id = "execution";
    fixture.sharingByAgent[TARGET_A_ID].screen_id = "";
    fixture.sharingByAgent[TARGET_A_ID].revision = 5;
    fixture.sessions = fixture.sessions.filter((s) => s.id !== "session_delegate_02");
    fixture.grants = fixture.grants.filter((g) => g.id !== "assistance_share_delegate_01");

    // Simulate observer disconnect -> reconnect
    const ws = MockWebSocket.instances[MockWebSocket.instances.length - 1];
    act(() => {
      ws.sendJson({ type: "observation", event: { type: "connection", live: false } });
      ws.sendJson({ type: "observation", event: { type: "connection", live: true } });
    });

    await waitFor(() => {
      expect(screen.getByTestId("vnc-availability-badge")).toHaveTextContent("Headless (tmux only)");
      expect(screen.getByTestId("open-vnc-btn")).toBeDisabled();
      expect(screen.queryByTestId("viewer-row-session_delegate_02")).not.toBeInTheDocument();
      expect(screen.getByTestId("no-configured-screens-notice")).toBeInTheDocument();
    });

    // Now verify out-of-order HTTP responses: first refresh hangs at rev 5, second refresh resolves first at rev 6
    const slowOldResponse = createDeferred<Response>();
    let interceptCount = 0;
    fixture.queryHook = (q) => {
      if (q.kind === "sharing" && q.id === TARGET_A_ID) {
        interceptCount += 1;
        if (interceptCount === 1) {
          return slowOldResponse.promise;
        }
      }
      return null;
    };

    // Trigger refresh #1 (slow, will eventually return old terminal_id "term_atlas_shell")
    fireEvent.click(screen.getByTestId("refresh-assistance-btn"));

    // Update backend to rev 6 with a brand-new published terminal, then trigger refresh #2 (fast)
    fixture.sharingByAgent[TARGET_A_ID].terminals = [
      {
        id: "term_fresh_v6",
        name: "Fresh Terminal Rev 6",
        generation: "g2",
        kind: "shell",
        can_input: true,
        protected: false,
      },
    ];
    fixture.sharingByAgent[TARGET_A_ID].terminal_id = "term_fresh_v6";
    fixture.sharingByAgent[TARGET_A_ID].revision = 6;
    fireEvent.click(screen.getByTestId("refresh-assistance-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("terminal-row-term_fresh_v6")).toBeInTheDocument();
    });

    // Now resolve the slow older request #1 -> it MUST be discarded
    await act(async () => {
      slowOldResponse.resolve(
        jsonResponse({
          ok: true,
          response: {
            data: {
              agent_id: TARGET_A_ID,
              terminals: [
                {
                  id: "term_stale_v5",
                  name: "Stale Terminal Rev 5",
                  generation: "g1",
                  kind: "shell",
                  can_input: true,
                  protected: false,
                },
              ],
              terminal_id: "term_stale_v5",
              screen_id: "",
              revision: 5,
              selection_revision: 5,
              server_observed_at: fixture.serverNow,
            },
            warnings: [],
          },
        }),
      );
      await Promise.resolve();
    });

    expect(screen.getByTestId("terminal-row-term_fresh_v6")).toBeInTheDocument();
    expect(screen.queryByTestId("terminal-row-term_stale_v5")).not.toBeInTheDocument();

    // Also verify a stale sharing HTTP response is discarded after a same-key WS snapshot arrives
    const slowPreWsResponse = createDeferred<Response>();
    let wsRaceIntercepted = false;
    fixture.queryHook = (q) => {
      if (q.kind === "sharing" && q.id === TARGET_A_ID && !wsRaceIntercepted) {
        wsRaceIntercepted = true;
        return slowPreWsResponse.promise;
      }
      return null;
    };
    fireEvent.click(screen.getByTestId("refresh-assistance-btn"));
    await waitFor(() => {
      expect(wsRaceIntercepted).toBe(true);
    });

    const sharingQuery: ReadQuery = { kind: "sharing", id: TARGET_A_ID };
    act(() => {
      ws.sendJson({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey(sharingQuery),
          query: sharingQuery,
          response: {
            data: {
              agent_id: TARGET_A_ID,
              terminals: [
                {
                  id: "term_ws_snapshot_v6b",
                  name: "WS Snapshot Terminal Rev 6b",
                  generation: "g2b",
                  kind: "shell",
                  can_input: true,
                  protected: false,
                },
              ],
              terminal_id: "term_ws_snapshot_v6b",
              screen_id: "",
              revision: 6,
              selection_revision: 6,
              server_observed_at: fixture.serverNow,
            },
            warnings: [],
          },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("terminal-row-term_ws_snapshot_v6b")).toBeInTheDocument();
    });

    await act(async () => {
      slowPreWsResponse.resolve(
        jsonResponse({
          ok: true,
          response: {
            data: {
              agent_id: TARGET_A_ID,
              terminals: [
                {
                  id: "term_stale_pre_ws",
                  name: "Stale Pre-WS Terminal",
                  generation: "g1b",
                  kind: "shell",
                  can_input: true,
                  protected: false,
                },
              ],
              terminal_id: "term_stale_pre_ws",
              screen_id: "",
              revision: 5,
              selection_revision: 5,
              server_observed_at: fixture.serverNow,
            },
            warnings: [],
          },
        }),
      );
      await Promise.resolve();
    });

    expect(screen.getByTestId("terminal-row-term_ws_snapshot_v6b")).toBeInTheDocument();
    expect(screen.queryByTestId("terminal-row-term_stale_pre_ws")).not.toBeInTheDocument();

    // Also verify WebSocket transport drop + reconnect refreshes fresh server state
    fixture.queryHook = undefined;
    fixture.sharingByAgent[TARGET_A_ID].terminals = [
      {
        id: "term_ws_reconnected_v7",
        name: "Post-WS-Reconnect Terminal",
        generation: "g3",
        kind: "shell",
        can_input: true,
        protected: false,
      },
    ];
    fixture.sharingByAgent[TARGET_A_ID].terminal_id = "term_ws_reconnected_v7";
    fixture.sharingByAgent[TARGET_A_ID].revision = 7;

    // Trigger WS close; connectEventSocket schedules a new WebSocket after 2000ms
    vi.useFakeTimers({ shouldAdvanceTime: true });
    act(() => {
      ws.triggerDisconnect();
      vi.advanceTimersByTime(2100);
    });
    vi.useRealTimers();

    await waitFor(() => {
      expect(screen.getByTestId("terminal-row-term_ws_reconnected_v7")).toBeInTheDocument();
      expect(screen.queryByTestId("terminal-row-term_ws_snapshot_v6b")).not.toBeInTheDocument();
    });
  });

  it("expires timed delegate viewer and approval at the exact server-relative deadline while keeping permanent Founder viewer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
    const serverNow = 1_700_000_000;
    const fixture = createDisposableFixture("founder", serverNow);
    // Delegate viewer and approval expire 20s after server_observed_at
    const delegateSession = fixture.sessions.find((s) => s.id === "session_delegate_02")!;
    delegateSession.expires_at = serverNow + 20;
    const delegateGrant = fixture.grants.find((g) => g.id === "assistance_share_delegate_01")!;
    delegateGrant.expires_at = serverNow + 20;

    installFixtureMocks(fixture);
    renderAssistance();

    await waitFor(() => {
      expect(screen.getByTestId("viewer-row-session_delegate_02")).toBeInTheDocument();
      expect(screen.getByTestId("viewer-expiry-session_delegate_02")).toHaveTextContent("20s left");
      expect(screen.getByTestId("sharing-approval-row-assistance_share_delegate_01")).toBeInTheDocument();
    });

    // At 19s (just before the 20s deadline), delegate viewer and approval are still present
    await act(async () => {
      vi.advanceTimersByTime(19_000);
    });
    expect(screen.getByTestId("viewer-row-session_delegate_02")).toBeInTheDocument();
    expect(screen.getByTestId("sharing-approval-row-assistance_share_delegate_01")).toBeInTheDocument();

    // Advance 2s more (21s total, well before the 30s 15-second tick) -> exact server-relative deadline fires
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });

    expect(screen.queryByTestId("viewer-row-session_delegate_02")).not.toBeInTheDocument();
    expect(screen.queryByTestId("sharing-approval-row-assistance_share_delegate_01")).not.toBeInTheDocument();
    // Permanent Founder viewer remains active
    expect(screen.getByTestId("viewer-row-session_founder_01")).toBeInTheDocument();
    expect(screen.getByTestId("viewer-expiry-session_founder_01")).toHaveTextContent(
      "No timed expiry (permanent)",
    );
    expect(fixture.terminalOpenCalls).toBe(0);
  });

  it("distinguishes released active input leases from pending target ack requests without pending controls", async () => {
    const serverNow = 1_700_000_000;
    const fixture = createDisposableFixture("founder", serverNow);
    const founderViewer = fixture.sessions.find((s) => s.id === "session_founder_01")!;
    founderViewer.input_requested_by = FOUNDER_ID;
    founderViewer.input_granted = true;
    founderViewer.input_lease_id = "handoff_input_01";

    // Add a separate actual pending input request awaiting target ack alongside the granted lease
    fixture.sessions.push({
      id: "handoff_pending_02",
      requester_id: FOUNDER_ID,
      target_id: TARGET_A_ID,
      project_id: "",
      mode: "tmux",
      purpose: "sharing-input",
      provider: "",
      reason: "Pending target input handoff",
      state: "consented",
      open_requested: true,
      expires_at: 0,
      revision: 1,
      created_at: serverNow - 10,
      grant_id: "",
      screen_id: "",
      application_id: "",
      desktop_fallback: false,
      terminal_id: "term_atlas_shell",
      selection_revision: 2,
      input_requested_by: FOUNDER_ID,
      input_granted: false,
      input_lease_id: "",
      parent_session_id: "session_founder_01",
      input_epoch: 1,
      server_observed_at: serverNow,
    });

    installFixtureMocks(fixture);
    renderAssistance();

    await waitFor(() => {
      expect(screen.getByTestId("terminal-row-term_atlas_shell")).toBeInTheDocument();
      expect(screen.getByTestId("release-viewer-input-session_founder_01")).toBeInTheDocument();
      expect(screen.getByTestId("input-lease-row-handoff_input_01")).toBeInTheDocument();
      expect(screen.getByTestId("input-lease-row-handoff_pending_02")).toBeInTheDocument();
    });

    // Granted lease shows "Input granted" with "Release lease"; pending request shows "Awaiting target ack" with "Cancel request"
    const grantedRow = screen.getByTestId("input-lease-row-handoff_input_01");
    expect(within(grantedRow).getByTestId("input-lease-status-handoff_input_01")).toHaveTextContent(
      "Input granted",
    );
    expect(within(grantedRow).getByTestId("release-lease-handoff_input_01")).toHaveTextContent(
      "Release lease",
    );

    const pendingRowBefore = screen.getByTestId("input-lease-row-handoff_pending_02");
    expect(
      within(pendingRowBefore).getByTestId("input-lease-status-handoff_pending_02"),
    ).toHaveTextContent("Awaiting target ack");
    expect(
      within(pendingRowBefore).getByTestId("release-lease-handoff_pending_02"),
    ).toHaveTextContent("Cancel request");

    // Release input on the viewer via sharingReleaseInput:
    // server clears input_requested_by & input_granted on the active lease while leaving state "active" until target cleanup
    fireEvent.click(screen.getByTestId("release-viewer-input-session_founder_01"));

    await waitFor(() => {
      expect(screen.getByTestId("input-lease-status-handoff_input_01")).toHaveTextContent(
        "Input released",
      );
    });

    const releasedRow = screen.getByTestId("input-lease-row-handoff_input_01");
    expect(releasedRow).not.toHaveTextContent("Awaiting target ack");
    expect(within(releasedRow).queryByTestId("release-lease-handoff_input_01")).not.toBeInTheDocument();
    expect(within(releasedRow).queryByRole("button")).not.toBeInTheDocument();
    expect(within(releasedRow).getByTestId("lease-cleanup-handoff_input_01")).toHaveTextContent(
      "Closing on target",
    );

    // Actual pending request retains "Awaiting target ack" and its pending control
    const pendingRowAfter = screen.getByTestId("input-lease-row-handoff_pending_02");
    expect(
      within(pendingRowAfter).getByTestId("input-lease-status-handoff_pending_02"),
    ).toHaveTextContent("Awaiting target ack");
    expect(
      within(pendingRowAfter).getByTestId("release-lease-handoff_pending_02"),
    ).toBeEnabled();

    // Parent viewer returns to View only and selection unlocks after input release
    const viewerRow = screen.getByTestId("viewer-row-session_founder_01");
    expect(viewerRow).toHaveTextContent("View only");
    expect(within(viewerRow).queryByTestId("release-viewer-input-session_founder_01")).not.toBeInTheDocument();
    expect(screen.getByTestId("select-terminal-execution")).toBeEnabled();

    // Cancelling the pending request removes only the pending row; released handoff remains labeled released
    fireEvent.click(within(pendingRowAfter).getByTestId("release-lease-handoff_pending_02"));
    await waitFor(() => {
      expect(screen.queryByTestId("input-lease-row-handoff_pending_02")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("input-lease-status-handoff_input_01")).toHaveTextContent(
      "Input released",
    );
    expect(fixture.terminalOpenCalls).toBe(0);
  });
});
