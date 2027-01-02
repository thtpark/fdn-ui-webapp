import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, ReadQuery } from "../shared/types";
import { App } from "../src/App";

const FOUNDER_ALPHA_ID = "agent_11111111111111111111111111111111";
const WORKER_ALPHA_ID = "agent_22222222222222222222222222222222";
const OBSERVER_ALPHA_ID = "agent_33333333333333333333333333333333";
const FOUNDER_BETA_ID = "agent_44444444444444444444444444444444";

function buildSnapshot(params: {
  instanceId: string;
  agentId: string;
  name: string;
  deviceId: string;
  generation?: number;
  founder: boolean;
  mode?: "ai" | "manual";
}): ConnectionSnapshot {
  const mode = params.mode ?? "manual";
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["task", "agent"],
    unresolvedCount: 0,
    binding: {
      instance_id: params.instanceId,
      agent_id: params.agentId,
      device_id: params.deviceId,
      generation: params.generation ?? 1,
    },
    actor: {
      raw: {
        id: params.agentId,
        name: params.name,
        mode,
        founder: params.founder,
        active: true,
      },
      id: params.agentId,
      name: params.name,
      mode,
      revision: 1,
      founder: params.founder,
      active: true,
    },
  };
}

class MockWebSocket {
  public static instances: MockWebSocket[] = [];
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.());
  }

  public emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  public close(): void {}
}

function emitWs(payload: unknown): void {
  for (const ws of MockWebSocket.instances) {
    ws.emit(payload);
  }
}

describe("Diagnostics UI state isolation across identity switches and disconnect", () => {
  afterEach(() => {
    cleanup();
    MockWebSocket.instances = [];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("clears stale displayed diagnostics, control forms, and ignores in-flight responses when switching actors", async () => {
    const founderSnap = buildSnapshot({
      instanceId: "inst_alpha",
      agentId: FOUNDER_ALPHA_ID,
      name: "SimFounderAlpha",
      deviceId: "dev_alpha_founder",
      founder: true,
    });
    const observerSnap = buildSnapshot({
      instanceId: "inst_alpha",
      agentId: OBSERVER_ALPHA_ID,
      name: "SimObserverAlpha",
      deviceId: "dev_alpha_observer",
      founder: false,
    });

    let activeIdentity: "founder" | "observer" = "founder";
    let holdNextDiag = false;
    let releaseHeldDiag!: (response: { ok: boolean; status: number; body: unknown }) => void;

    const founderWorkerDiag: JSONObject = {
      agent_id: WORKER_ALPHA_ID,
      agent_name: "SimWorkerAlpha",
      state: "degraded",
      freshness: "fresh",
      authoritative_mode: "ai",
      reason: "FOUNDER_ALPHA_PRIVATE_REASON",
      active_problems: [{ message: "Worker A private stall" }],
      operations: [{ id: "op_founder_alpha_01", kind: "diagnose", reason: "Founder check", state: "completed" }],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as ReadQuery) : undefined;

      if (url === "/api/connection") {
        return { ok: true, status: 200, json: async () => ({ ok: true, snapshot: founderSnap }) };
      }
      if (url === "/api/proposals" || url === "/api/saved-filters" || url === "/api/chat/conversations") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
      }
      if (url === "/api/chat/providers") {
        return { ok: true, status: 200, json: async () => ({ ok: true, providers: [] }) };
      }
      if (url === "/api/subscriptions") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === "/api/query" && body) {
        if (body.kind === "agents") {
          const items =
            activeIdentity === "founder"
              ? [
                  { id: WORKER_ALPHA_ID, name: "SimWorkerAlpha", mode: "ai", founder: false },
                  { id: FOUNDER_ALPHA_ID, name: "SimFounderAlpha", mode: "manual", founder: true },
                ]
              : [{ id: WORKER_ALPHA_ID, name: "SimWorkerAlpha", mode: "ai", founder: false }];
          return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items }, warnings: [] } }) };
        }
        if (body.kind === "diagnostics") {
          if (holdNextDiag) {
            holdNextDiag = false;
            const held = await new Promise<{ ok: boolean; status: number; body: unknown }>((resolve) => {
              releaseHeldDiag = resolve;
            });
            return { ok: held.ok, status: held.status, json: async () => held.body };
          }
          if (activeIdentity === "founder") {
            return {
              ok: true,
              status: 200,
              json: async () => ({ ok: true, response: { data: founderWorkerDiag, warnings: [] } }),
            };
          }
          return {
            ok: false,
            status: 403,
            json: async () => ({
              ok: false,
              error: { code: "permission-denied", message: "Observer cannot read worker diagnostics." },
            }),
          };
        }
        if (body.kind === "configuration") {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: {
                data: {
                  profile: activeIdentity === "founder" ? "config_alpha_founder_only" : "config_alpha_observer",
                },
                warnings: [],
              },
            }),
          };
        }
        if (body.kind === "retention") {
          if (activeIdentity === "founder") {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ok: true,
                response: { data: { summary: "retention_alpha_founder_only" }, warnings: [] },
              }),
            };
          }
          return {
            ok: false,
            status: 403,
            json: async () => ({
              ok: false,
              error: { code: "permission-denied", message: "Retention requires Founder." },
            }),
          };
        }
        if (body.kind === "doctor") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, response: { data: { ok: true }, warnings: [] } }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

    render(<App />);
    await screen.findByText("SimFounderAlpha");

    // Open Diagnostics & maintenance
    fireEvent.click(screen.getByTestId("sidebar-account-button"));
    fireEvent.click(await screen.findByRole("button", { name: /Diagnostics & maintenance/i }));

    // Confirm Founder's displayed diagnostics, configuration, and retention are visible
    expect(await screen.findByText("FOUNDER_ALPHA_PRIVATE_REASON")).toBeInTheDocument();
    expect(screen.getByText(/Worker A private stall/i)).toBeInTheDocument();
    expect(screen.getByText("op_founder_alpha_01")).toBeInTheDocument();
    expect(screen.getByText("config_alpha_founder_only")).toBeInTheDocument();
    expect(screen.getByText("retention_alpha_founder_only")).toBeInTheDocument();

    // Open a Founder-only control confirmation panel so we can verify it also clears on switch
    fireEvent.click(screen.getByRole("button", { name: /Reset runtime/i }));
    expect(await screen.findByText(/Confirm Founder Control/i)).toBeInTheDocument();

    // Start an in-flight diagnostics reload as Founder, then switch to unprivileged Observer before it resolves
    holdNextDiag = true;
    fireEvent.click(screen.getByRole("button", { name: /Reload/i }));

    activeIdentity = "observer";
    await act(async () => {
      emitWs({ type: "connection_snapshot", snapshot: observerSnap });
    });

    // Resolve the stale in-flight Founder diagnostics response AFTER Observer is active
    await act(async () => {
      releaseHeldDiag({
        ok: true,
        status: 200,
        body: { ok: true, response: { data: founderWorkerDiag, warnings: [] } },
      });
    });

    await waitFor(() => {
      expect(screen.getByText("SimObserverAlpha")).toBeInTheDocument();
      expect(screen.getByText("Observer cannot read worker diagnostics.")).toBeInTheDocument();
      expect(screen.getByText("config_alpha_observer")).toBeInTheDocument();
    });

    // Zero stale Founder diagnostics, control confirmation UI, or "Showing saved data." fallback remain
    expect(screen.queryByText("FOUNDER_ALPHA_PRIVATE_REASON")).not.toBeInTheDocument();
    expect(screen.queryByText(/Worker A private stall/i)).not.toBeInTheDocument();
    expect(screen.queryByText("op_founder_alpha_01")).not.toBeInTheDocument();
    expect(screen.queryByText("config_alpha_founder_only")).not.toBeInTheDocument();
    expect(screen.queryByText("retention_alpha_founder_only")).not.toBeInTheDocument();
    expect(screen.queryByText(/Confirm Founder Control/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Showing saved data/i)).not.toBeInTheDocument();
  });

  it("resets selection and displayed diagnostics across instance switch, device switch, disconnect, and matching reconnect", async () => {
    const alphaSnap = buildSnapshot({
      instanceId: "inst_alpha",
      agentId: FOUNDER_ALPHA_ID,
      name: "SimFounderAlpha",
      deviceId: "dev_alpha_1",
      founder: true,
    });
    const betaDev1Snap = buildSnapshot({
      instanceId: "inst_beta",
      agentId: FOUNDER_BETA_ID,
      name: "SimFounderBeta",
      deviceId: "dev_beta_1",
      founder: true,
    });
    const betaDev2Snap = buildSnapshot({
      instanceId: "inst_beta",
      agentId: FOUNDER_BETA_ID,
      name: "SimFounderBeta",
      deviceId: "dev_beta_2",
      founder: true,
    });

    type ActiveMode = "alpha" | "beta_dev1" | "beta_dev2" | "disconnected";
    let mode: ActiveMode = "alpha";
    const diagQueriesByMode: Array<{ mode: ActiveMode; id?: string }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as ReadQuery) : undefined;

      if (url === "/api/connection") {
        return { ok: true, status: 200, json: async () => ({ ok: true, snapshot: alphaSnap }) };
      }
      if (url === "/api/proposals" || url === "/api/saved-filters" || url === "/api/chat/conversations") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
      }
      if (url === "/api/chat/providers") {
        return { ok: true, status: 200, json: async () => ({ ok: true, providers: [] }) };
      }
      if (url === "/api/subscriptions") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === "/api/query" && body) {
        if (body.kind === "doctor") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, response: { data: { status: `doctor_${mode}` }, warnings: [] } }),
          };
        }
        if (mode === "disconnected") {
          return {
            ok: false,
            status: 400,
            json: async () => ({ ok: false, error: { code: "prerequisite", message: "Not connected." } }),
          };
        }
        if (body.kind === "agents") {
          const items =
            mode === "alpha"
              ? [{ id: WORKER_ALPHA_ID, name: "SimWorkerAlpha", mode: "ai", founder: false }]
              : [{ id: FOUNDER_BETA_ID, name: "SimFounderBeta", mode: "manual", founder: true }];
          return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items }, warnings: [] } }) };
        }
        if (body.kind === "diagnostics") {
          const currentMode = mode;
          diagQueriesByMode.push({ mode: currentMode, id: body.id });
          const reasonByMode: Record<Exclude<ActiveMode, "disconnected">, string> = {
            alpha: "ALPHA_INSTANCE_DIAG_PAYLOAD",
            beta_dev1: "BETA_DEVICE_ONE_DIAG_PAYLOAD",
            beta_dev2: "BETA_DEVICE_TWO_DIAG_PAYLOAD",
          };
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: {
                data: {
                  agent_id: body.id ?? "",
                  agent_name: currentMode === "alpha" ? "SimWorkerAlpha" : "SimFounderBeta",
                  state: "healthy",
                  freshness: "fresh",
                  authoritative_mode: "manual",
                  reason: reasonByMode[currentMode],
                },
                warnings: [],
              },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

    render(<App />);
    await screen.findByText("SimFounderAlpha");

    fireEvent.click(screen.getByTestId("sidebar-account-button"));
    fireEvent.click(await screen.findByRole("button", { name: /Diagnostics & maintenance/i }));

    expect(await screen.findByText("ALPHA_INSTANCE_DIAG_PAYLOAD")).toBeInTheDocument();

    // 1. Switch to different instance (inst_beta, dev_beta_1)
    mode = "beta_dev1";
    await act(async () => {
      emitWs({ type: "connection_snapshot", snapshot: betaDev1Snap });
    });

    expect(await screen.findByText("BETA_DEVICE_ONE_DIAG_PAYLOAD")).toBeInTheDocument();
    expect(screen.queryByText("ALPHA_INSTANCE_DIAG_PAYLOAD")).not.toBeInTheDocument();
    // Instance Beta must never be queried with Instance Alpha's previously selected diagnosticsAgentId
    expect(diagQueriesByMode.filter((q) => q.mode === "beta_dev1" && q.id === WORKER_ALPHA_ID)).toEqual([]);

    // 2. Switch to different device on same instance & agent (dev_beta_1 -> dev_beta_2)
    mode = "beta_dev2";
    await act(async () => {
      emitWs({ type: "connection_snapshot", snapshot: betaDev2Snap });
    });

    expect(await screen.findByText("BETA_DEVICE_TWO_DIAG_PAYLOAD")).toBeInTheDocument();
    expect(screen.queryByText("BETA_DEVICE_ONE_DIAG_PAYLOAD")).not.toBeInTheDocument();

    // 3. Disconnect while staying on Diagnostics -> clears all per-agent displayed results
    mode = "disconnected";
    await act(async () => {
      emitWs({
        type: "connection_snapshot",
        snapshot: {
          connected: false,
          preview: false,
          settings: alphaSnap.settings,
          availableCommands: [],
          unresolvedCount: 0,
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryByText("BETA_DEVICE_TWO_DIAG_PAYLOAD")).not.toBeInTheDocument();
      expect(screen.queryByText("Per-agent diagnostics")).not.toBeInTheDocument();
    });

    // 4. Matching reconnect back to Alpha -> cleanly reloads Alpha's own diagnostics
    mode = "alpha";
    await act(async () => {
      emitWs({ type: "connection_snapshot", snapshot: alphaSnap });
    });

    expect(await screen.findByText("ALPHA_INSTANCE_DIAG_PAYLOAD")).toBeInTheDocument();
    expect(screen.queryByText("BETA_DEVICE_TWO_DIAG_PAYLOAD")).not.toBeInTheDocument();
  });

  it("clears displayed diagnostics and selection when disconnecting and connecting another identity from ConnectionView", async () => {
    const alphaSnap = buildSnapshot({
      instanceId: "inst_alpha",
      agentId: FOUNDER_ALPHA_ID,
      name: "SimFounderAlpha",
      deviceId: "dev_alpha_1",
      founder: true,
    });
    const betaSnap = buildSnapshot({
      instanceId: "inst_beta",
      agentId: FOUNDER_BETA_ID,
      name: "SimFounderBeta",
      deviceId: "dev_beta_1",
      founder: true,
    });

    let active: "alpha" | "beta" | "disconnected" = "alpha";
    const betaDiagIds: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;

      if (url === "/api/connection") {
        return { ok: true, status: 200, json: async () => ({ ok: true, snapshot: alphaSnap }) };
      }
      if (url === "/api/discover-cli") {
        return { ok: true, status: 200, json: async () => ({ ok: true, candidates: [], recommended: null }) };
      }
      if (url === "/api/disconnect") {
        active = "disconnected";
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            snapshot: {
              connected: false,
              preview: false,
              settings: alphaSnap.settings,
              availableCommands: [],
              unresolvedCount: 0,
            },
          }),
        };
      }
      if (url === "/api/connect") {
        active = "beta";
        return { ok: true, status: 200, json: async () => ({ ok: true, snapshot: betaSnap }) };
      }
      if (url === "/api/proposals" || url === "/api/saved-filters" || url === "/api/chat/conversations") {
        return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
      }
      if (url === "/api/chat/providers") {
        return { ok: true, status: 200, json: async () => ({ ok: true, providers: [] }) };
      }
      if (url === "/api/subscriptions") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === "/api/query" && body) {
        if (body.kind === "agents") {
          const items =
            active === "alpha"
              ? [{ id: WORKER_ALPHA_ID, name: "SimWorkerAlpha", mode: "ai", founder: false }]
              : [{ id: FOUNDER_BETA_ID, name: "SimFounderBeta", mode: "manual", founder: true }];
          return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items }, warnings: [] } }) };
        }
        if (body.kind === "diagnostics") {
          if (active === "beta" && typeof body.id === "string") {
            betaDiagIds.push(body.id);
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              response: {
                data: {
                  agent_id: String(body.id ?? ""),
                  agent_name: active === "alpha" ? "SimWorkerAlpha" : "SimFounderBeta",
                  state: "healthy",
                  freshness: "fresh",
                  authoritative_mode: "manual",
                  reason: active === "alpha" ? "ALPHA_UI_DISCONNECT_DIAG" : "BETA_UI_CONNECT_DIAG",
                },
                warnings: [],
              },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

    render(<App />);
    await screen.findByText("SimFounderAlpha");

    // View Alpha diagnostics
    fireEvent.click(screen.getByTestId("sidebar-account-button"));
    fireEvent.click(await screen.findByRole("button", { name: /Diagnostics & maintenance/i }));
    expect(await screen.findByText("ALPHA_UI_DISCONNECT_DIAG")).toBeInTheDocument();

    // Disconnect via Connection view
    fireEvent.click(screen.getByTestId("sidebar-account-button"));
    fireEvent.click(await screen.findByRole("button", { name: /Connection & mode/i }));
    fireEvent.click(await screen.findByRole("button", { name: /^Disconnect$/i }));

    // Connect as Beta via Connection view
    fireEvent.click(await screen.findByRole("button", { name: /Connect to local CLI/i }));
    await screen.findByText("SimFounderBeta");

    // Re-open Diagnostics: must show Beta's diagnostics only and never Alpha's data or agent ID
    fireEvent.click(screen.getByTestId("sidebar-account-button"));
    fireEvent.click(await screen.findByRole("button", { name: /Diagnostics & maintenance/i }));

    expect(await screen.findByText("BETA_UI_CONNECT_DIAG")).toBeInTheDocument();
    expect(screen.queryByText("ALPHA_UI_DISCONNECT_DIAG")).not.toBeInTheDocument();
    expect(betaDiagIds).not.toContain(WORKER_ALPHA_ID);
  });
});
