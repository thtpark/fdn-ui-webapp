import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, ReadQuery } from "../shared/types";
import { queryKey } from "../shared/commands";
import { App } from "../src/App";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const WORKER_ID = "agent_22222222222222222222222222222222";

function buildSnapshot(params: {
  agentId: string;
  name: string;
  founder: boolean;
  mode?: "ai" | "manual";
}): ConnectionSnapshot {
  const mode = params.mode ?? "manual";
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["task", "agent", "device"],
    unresolvedCount: 0,
    binding: {
      instance_id: "inst_devices_ui",
      agent_id: params.agentId,
      device_id: params.agentId,
      generation: 1,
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

function setupMockFetch(params: {
  snapshot: ConnectionSnapshot;
  getDevices: () => JSONObject[];
  mutateSpy?: ReturnType<typeof vi.fn>;
}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as ReadQuery) : undefined;

    if (url === "/api/connection") {
      return { ok: true, status: 200, json: async () => ({ ok: true, snapshot: params.snapshot }) };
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
    if (url === "/api/mutate") {
      params.mutateSpy?.(body);
      return {
        ok: false,
        status: 403,
        json: async () => ({
          ok: false,
          error: { code: "permission-denied", message: "Forbidden" },
        }),
      };
    }
    if (url === "/api/query" && body) {
      if (body.kind === "devices") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            response: { ok: true, data: params.getDevices(), warnings: [] },
          }),
        };
      }
      if (body.kind === "agents") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            response: {
              ok: true,
              data: { items: [params.snapshot.actor?.raw].filter(Boolean) },
              warnings: [],
            },
          }),
        };
      }
      if (body.kind === "taskSummary") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            response: { ok: true, data: { total: 0, by_status: {} }, warnings: [] },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          response: { ok: true, data: { items: [] }, warnings: [] },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  });
}

async function openFounderDevicesSection() {
  fireEvent.click(screen.getByTestId("sidebar-account-button"));
  const navBtn = await screen.findByRole("button", { name: /Founder devices/i });
  fireEvent.click(navBtn);
  await screen.findByRole("heading", { name: "Founder devices" });
}

describe("Account -> Founder devices UI", () => {
  afterEach(() => {
    cleanup();
    MockWebSocket.instances = [];
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders synthetic active, pending (including active=false), revoked, and unknown states with distinct accurate badges and no enroll/revoke actions", async () => {
    const founderSnap = buildSnapshot({
      agentId: FOUNDER_ID,
      name: "SimFounder",
      founder: true,
    });
    const mutateSpy = vi.fn();
    const devices: JSONObject[] = [
      {
        agent_id: FOUNDER_ID,
        device_name: "Primary Workstation",
        generation: 1,
        state: "active",
      },
      {
        agent_id: FOUNDER_ID,
        device_id: "device_pending_01",
        device_name: "Pending Travel Laptop",
        generation: 1,
        state: "pending",
        active: false,
      },
      {
        agent_id: FOUNDER_ID,
        device_id: "device_revoked_01",
        device_name: "Lost Old Laptop",
        generation: 2,
        state: "revoked",
        active: false,
      },
      {
        agent_id: FOUNDER_ID,
        device_id: "device_provisioned_01",
        device_name: "Provisioned Mini",
        generation: 1,
        state: "provisioned",
        active: false,
      },
      {
        agent_id: FOUNDER_ID,
        device_id: "device_missing_state_01",
        device_name: "Unreported State Device",
        generation: 1,
        active: false,
      },
      {
        agent_id: FOUNDER_ID,
        device_id: "device_custom_state_01",
        device_name: "Quarantined Box",
        generation: 1,
        state: "quarantined",
        active: false,
      },
      {
        agent_id: FOUNDER_ID,
        device_id: "device_blank_state_01",
        device_name: "Blank State Box",
        generation: 1,
        state: "   ",
        active: false,
      },
    ];

    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal(
      "fetch",
      setupMockFetch({ snapshot: founderSnap, getDevices: () => devices, mutateSpy }),
    );

    render(<App />);
    await waitFor(() => expect(screen.getByTestId("sidebar-account-button")).toBeInTheDocument());
    await openFounderDevicesSection();

    const activeRow = await screen.findByTestId(`founder-device-row-${FOUNDER_ID}`);
    const activeBadge = within(activeRow).getByText("active");
    expect(activeBadge).toHaveClass("badge-accent");
    expect(within(activeRow).queryByText("revoked")).not.toBeInTheDocument();

    const pendingRow = screen.getByTestId("founder-device-row-device_pending_01");
    const pendingBadge = within(pendingRow).getByText("pending");
    expect(pendingBadge).toHaveClass("badge-orange");
    expect(within(pendingRow).queryByText("revoked")).not.toBeInTheDocument();
    expect(within(pendingRow).queryByText("active")).not.toBeInTheDocument();

    const revokedRow = screen.getByTestId("founder-device-row-device_revoked_01");
    const revokedBadge = within(revokedRow).getByText("revoked");
    expect(revokedBadge).toHaveClass("badge-red");
    expect(within(revokedRow).getByText(/Gen 2/)).toBeInTheDocument();

    const provisionedRow = screen.getByTestId("founder-device-row-device_provisioned_01");
    const provisionedBadge = within(provisionedRow).getByText("provisioned");
    expect(provisionedBadge).toHaveClass("badge-blue");
    expect(within(provisionedRow).queryByText("revoked")).not.toBeInTheDocument();

    const missingStateRow = screen.getByTestId("founder-device-row-device_missing_state_01");
    const missingBadge = within(missingStateRow).getByText("unknown");
    expect(missingBadge).toHaveClass("badge-neutral");
    expect(missingBadge).not.toHaveClass("badge-red");
    expect(within(missingStateRow).queryByText("revoked")).not.toBeInTheDocument();

    const customStateRow = screen.getByTestId("founder-device-row-device_custom_state_01");
    const customBadge = within(customStateRow).getByText("quarantined");
    expect(customBadge).toHaveClass("badge-neutral");
    expect(customBadge).not.toHaveClass("badge-red");
    expect(within(customStateRow).queryByText("revoked")).not.toBeInTheDocument();

    const blankStateRow = screen.getByTestId("founder-device-row-device_blank_state_01");
    const blankBadge = within(blankStateRow).getByText("unknown");
    expect(blankBadge).toHaveClass("badge-neutral");
    expect(within(blankStateRow).queryByText("revoked")).not.toBeInTheDocument();

    // Verify existing enrollment and revoke permissions remain untouched:
    // no enroll/register/revoke action buttons are exposed in the Account view.
    const main = screen.getByRole("main");
    expect(within(main).queryByRole("button", { name: /revoke/i })).not.toBeInTheDocument();
    expect(within(main).queryByRole("button", { name: /enroll|register|add device/i })).not.toBeInTheDocument();
    expect(mutateSpy).not.toHaveBeenCalled();
  });

  it("replaces old badges cleanly when refreshed via page refresh, topbar refresh, and live observation snapshot", async () => {
    const founderSnap = buildSnapshot({
      agentId: FOUNDER_ID,
      name: "SimFounder",
      founder: true,
    });

    let currentDevices: JSONObject[] = [
      {
        agent_id: FOUNDER_ID,
        device_name: "Primary Workstation",
        generation: 1,
        state: "active",
      },
      {
        agent_id: FOUNDER_ID,
        device_id: "device_lifecycle_01",
        device_name: "Lifecycle Laptop",
        generation: 1,
        state: "pending",
        active: false,
      },
    ];

    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal(
      "fetch",
      setupMockFetch({ snapshot: founderSnap, getDevices: () => currentDevices }),
    );

    render(<App />);
    await waitFor(() => expect(screen.getByTestId("sidebar-account-button")).toBeInTheDocument());
    await openFounderDevicesSection();

    // Initial render: pending
    const row1 = await screen.findByTestId("founder-device-row-device_lifecycle_01");
    expect(within(row1).getByText("pending")).toHaveClass("badge-orange");
    expect(within(row1).queryByText("active")).not.toBeInTheDocument();
    expect(within(row1).queryByText("revoked")).not.toBeInTheDocument();

    // Refresh via Founder devices page Refresh button: pending -> active
    currentDevices = [
      {
        agent_id: FOUNDER_ID,
        device_name: "Primary Workstation",
        generation: 1,
        state: "active",
      },
      {
        agent_id: FOUNDER_ID,
        device_id: "device_lifecycle_01",
        device_name: "Lifecycle Laptop",
        generation: 1,
        state: "active",
        active: true,
      },
    ];
    const main = screen.getByRole("main");
    fireEvent.click(within(main).getByRole("button", { name: /^Refresh$/i }));

    await waitFor(() => {
      const updatedRow = screen.getByTestId("founder-device-row-device_lifecycle_01");
      expect(within(updatedRow).getByText("active")).toHaveClass("badge-accent");
      expect(within(updatedRow).queryByText("pending")).not.toBeInTheDocument();
      expect(within(updatedRow).queryByText("revoked")).not.toBeInTheDocument();
    });

    // Refresh via topbar Refresh button: active -> revoked (Gen 2)
    currentDevices = [
      {
        agent_id: FOUNDER_ID,
        device_name: "Primary Workstation",
        generation: 1,
        state: "active",
      },
      {
        agent_id: FOUNDER_ID,
        device_id: "device_lifecycle_01",
        device_name: "Lifecycle Laptop",
        generation: 2,
        state: "revoked",
        active: false,
      },
    ];
    fireEvent.click(screen.getByTitle("Refresh (Ctrl+R)"));

    await waitFor(() => {
      const revokedRow = screen.getByTestId("founder-device-row-device_lifecycle_01");
      expect(within(revokedRow).getByText("revoked")).toHaveClass("badge-red");
      expect(within(revokedRow).getByText(/Gen 2/)).toBeInTheDocument();
      expect(within(revokedRow).queryByText("active")).not.toBeInTheDocument();
      expect(within(revokedRow).queryByText("pending")).not.toBeInTheDocument();
    });

    // Live WebSocket observation snapshot replaces state with restore-pending (never implies revocation)
    act(() => {
      emitWs({
        type: "observation",
        event: {
          type: "snapshot",
          queryKey: queryKey({ kind: "devices" }),
          query: { kind: "devices" },
          response: {
            ok: true,
            data: [
              {
                agent_id: FOUNDER_ID,
                device_name: "Primary Workstation",
                generation: 1,
                state: "active",
              },
              {
                agent_id: FOUNDER_ID,
                device_id: "device_lifecycle_01",
                device_name: "Lifecycle Laptop",
                generation: 3,
                state: "restore-pending",
                active: false,
              },
            ],
            warnings: [],
          },
        },
      });
    });

    await waitFor(() => {
      const restoreRow = screen.getByTestId("founder-device-row-device_lifecycle_01");
      expect(within(restoreRow).getByText("restore-pending")).toHaveClass("badge-orange");
      expect(within(restoreRow).getByText(/Gen 3/)).toBeInTheDocument();
      expect(within(restoreRow).queryByText("revoked")).not.toBeInTheDocument();
    });
  });

  it("keeps Founder devices navigation hidden for connected non-Founder actors", async () => {
    const workerSnap = buildSnapshot({
      agentId: WORKER_ID,
      name: "SimWorker",
      founder: false,
      mode: "ai",
    });

    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal(
      "fetch",
      setupMockFetch({ snapshot: workerSnap, getDevices: () => [] }),
    );

    render(<App />);
    await waitFor(() =>
      expect(screen.getByTestId("sidebar-account-button")).toHaveTextContent(/SimWorker/),
    );
    fireEvent.click(screen.getByTestId("sidebar-account-button"));

    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Founder devices/i })).not.toBeInTheDocument();
  });
});
