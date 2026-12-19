import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JSONObject, ReadQuery } from "@shared/types";
import { AppProvider } from "../src/state/AppContext";
import { InformationWorkspace } from "../src/workspaces/InformationWorkspace";

interface MockResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

function jsonResponse(status: number, body: unknown): MockResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function makeInventory(id: string, collectedAt: number, cpus: number, codexPresent: boolean): JSONObject {
  return {
    id,
    collected_at: collectedAt,
    os: "linux",
    arch: "amd64",
    cpus,
    observations: [
      { category: "tool", name: "git", present: true, availability: "unknown", permission: "not-checked" },
      { category: "tool", name: "codex", present: codexPresent, availability: "unknown", permission: "not-checked" },
    ],
  };
}

function setupMockFetch(
  onQuery: (query: ReadQuery) => Promise<MockResponse> | MockResponse,
): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/connection") {
      return jsonResponse(200, {
        ok: true,
        snapshot: {
          connected: true,
          preview: false,
          settings: { executable: "/usr/bin/agent-cli", configuration: "" },
          actor: {
            raw: {},
            id: "agent_founder",
            name: "Founder",
            mode: "manual",
            revision: 1,
            founder: true,
            active: true,
          },
          availableCommands: ["inventory", "workspace"],
          unresolvedCount: 0,
        },
      });
    }
    if (url === "/api/query") {
      const query = JSON.parse(String(init?.body ?? "{}")) as ReadQuery;
      if (query.kind === "inventory" || query.kind === "inventoryRefresh") {
        return onQuery(query);
      }
      if (query.kind === "workspaces") {
        return jsonResponse(200, { ok: true, response: { data: [], warnings: [] } });
      }
      return jsonResponse(200, { ok: true, response: { data: { items: [] }, warnings: [] } });
    }
    if (url === "/api/subscriptions") {
      return jsonResponse(200, { ok: true });
    }
    if (url === "/api/proposals" || url === "/api/saved-filters" || url === "/api/chat/conversations") {
      return jsonResponse(200, { ok: true, items: [] });
    }
    if (url === "/api/chat/providers") {
      return jsonResponse(200, { ok: true, providers: [] });
    }
    return jsonResponse(200, { ok: true });
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Workspaces & inventory refresh", () => {
  it("refreshes from empty prerequisite state, updates on changed data, surfaces failure as stale, and recovers", async () => {
    let storedInventory: JSONObject | null = null;
    let nextCollection: (() => JSONObject) | null = () =>
      makeInventory("inventory_0001", 1797693000, 8, false);
    const inventoryCalls: string[] = [];

    setupMockFetch(async (query) => {
      inventoryCalls.push(query.kind);
      if (query.kind === "inventory") {
        if (!storedInventory) {
          return jsonResponse(412, {
            ok: false,
            error: {
              code: "prerequisite",
              message: "collect local capabilities before the initial AI review",
              retryable: false,
            },
          });
        }
        return jsonResponse(200, { ok: true, response: { data: storedInventory, warnings: [] } });
      }
      if (!nextCollection) {
        return jsonResponse(500, {
          ok: false,
          error: {
            code: "internal",
            message: "managed provider metadata failed validation",
            retryable: false,
          },
        });
      }
      storedInventory = nextCollection();
      return jsonResponse(200, { ok: true, response: { data: storedInventory, warnings: [] } });
    });

    render(
      <AppProvider>
        <InformationWorkspace section="workspaces" />
      </AppProvider>,
    );

    // 1. Starts with no inventory and a prerequisite response
    await waitFor(() => {
      expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "prerequisite");
    });
    expect(screen.getByText("Not collected")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "collect local capabilities before the initial AI review",
    );
    expect(screen.queryByText("Current")).not.toBeInTheDocument();
    expect(screen.queryByText("Stale")).not.toBeInTheDocument();

    // 2. Click Refresh inventory once -> collects and reloads visible inventory in place
    fireEvent.click(screen.getByRole("button", { name: /Refresh inventory/i }));

    await waitFor(() => {
      expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "current");
    });
    expect(screen.getByTestId("inventory-snapshot")).toHaveAttribute("data-inventory-freshness", "current");
    expect(screen.getByText("Current")).toBeInTheDocument();
    expect(screen.getByText("Current snapshot")).toBeInTheDocument();
    expect(screen.getAllByText("inventory_0001").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("8 CPUs")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(inventoryCalls).toEqual(["inventory", "inventoryRefresh", "inventory"]);

    // 3. Repeat with changed inventory data -> updates visible inventory without navigating or reloading
    nextCollection = () => makeInventory("inventory_0002", 1797693060, 16, true);
    fireEvent.click(screen.getByRole("button", { name: /Refresh inventory/i }));

    await waitFor(() => {
      expect(screen.getAllByText("inventory_0002").length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "current");
    expect(screen.getByTestId("inventory-snapshot")).toHaveAttribute("data-inventory-freshness", "current");
    expect(screen.getByText("16 CPUs")).toBeInTheDocument();
    expect(screen.queryByText("inventory_0001")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // 4. Simulate collection failure -> shows error and clearly marks prior data as stale
    nextCollection = null;
    const callsBeforeFail = inventoryCalls.length;
    fireEvent.click(screen.getByRole("button", { name: /Refresh inventory/i }));

    await waitFor(() => {
      expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "stale");
    });
    expect(screen.getByTestId("inventory-snapshot")).toHaveAttribute("data-inventory-freshness", "stale");
    expect(screen.getByText("Stale")).toBeInTheDocument();
    expect(screen.getByText("Stale snapshot")).toBeInTheDocument();
    expect(screen.getByText("Inventory details (stale)")).toBeInTheDocument();
    expect(screen.queryByText("Current")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Inventory collection failed: managed provider metadata failed validation",
    );
    expect(screen.getByText(/Showing stale inventory from the last successful load/i)).toBeInTheDocument();
    // Prior inventory remains visible for inspection, and failed collection did not trigger an extra inventory read
    expect(screen.getAllByText("inventory_0002").length).toBeGreaterThanOrEqual(1);
    expect(inventoryCalls.slice(callsBeforeFail)).toEqual(["inventoryRefresh"]);

    // 5. Recovery: subsequent successful refresh clears error and stale marker
    nextCollection = () => makeInventory("inventory_0003", 1797693120, 32, true);
    fireEvent.click(screen.getByRole("button", { name: /Refresh inventory/i }));

    await waitFor(() => {
      expect(screen.getAllByText("inventory_0003").length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "current");
    expect(screen.getByTestId("inventory-snapshot")).toHaveAttribute("data-inventory-freshness", "current");
    expect(screen.getByText("Current")).toBeInTheDocument();
    expect(screen.queryByText("Stale")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows collection failure clearly when no prior inventory exists", async () => {
    setupMockFetch(async (query) => {
      if (query.kind === "inventory") {
        return jsonResponse(412, {
          ok: false,
          error: {
            code: "prerequisite",
            message: "collect local capabilities before the initial AI review",
            retryable: false,
          },
        });
      }
      return jsonResponse(500, {
        ok: false,
        error: {
          code: "internal",
          message: "state directory is read-only",
          retryable: false,
        },
      });
    });

    render(
      <AppProvider>
        <InformationWorkspace section="workspaces" />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "prerequisite");
    });

    fireEvent.click(screen.getByRole("button", { name: /Refresh inventory/i }));

    await waitFor(() => {
      expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "failed");
    });
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Inventory collection failed: state directory is read-only",
    );
    expect(screen.queryByTestId("inventory-snapshot")).not.toBeInTheDocument();
    expect(screen.queryByText("Current")).not.toBeInTheDocument();
    expect(screen.queryByText("Stale")).not.toBeInTheDocument();
  });

  it("marks previously displayed inventory stale if follow-up inventory reload fails after collection", async () => {
    let showCount = 0;
    const inv1 = makeInventory("inventory_initial", 1797693000, 8, false);
    const inv2 = makeInventory("inventory_collected", 1797693060, 16, true);

    setupMockFetch(async (query) => {
      if (query.kind === "inventory") {
        showCount += 1;
        if (showCount === 1) {
          return jsonResponse(200, { ok: true, response: { data: inv1, warnings: [] } });
        }
        return jsonResponse(500, {
          ok: false,
          error: {
            code: "internal",
            message: "local sqlite read failed",
            retryable: false,
          },
        });
      }
      return jsonResponse(200, { ok: true, response: { data: inv2, warnings: [] } });
    });

    render(
      <AppProvider>
        <InformationWorkspace section="workspaces" />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "current");
    });

    fireEvent.click(screen.getByRole("button", { name: /Refresh inventory/i }));

    await waitFor(() => {
      expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "stale");
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Inventory collected, but reloading displayed inventory failed: local sqlite read failed",
    );
    expect(screen.getByText("Stale")).toBeInTheDocument();
    expect(screen.getAllByText("inventory_initial").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("inventory_collected")).not.toBeInTheDocument();
  });

  it("deduplicates concurrent refresh clicks and ignores stale out-of-order initial responses", async () => {
    let resolveInitialInventory!: (res: MockResponse) => void;
    let resolveRefresh!: (res: MockResponse) => void;
    let inventoryShowCalls = 0;
    let refreshCalls = 0;
    const freshInv = makeInventory("inventory_fresh", 1797693200, 12, true);

    setupMockFetch((query) => {
      if (query.kind === "inventory") {
        inventoryShowCalls += 1;
        if (inventoryShowCalls === 1) {
          return new Promise<MockResponse>((resolve) => {
            resolveInitialInventory = resolve;
          });
        }
        return jsonResponse(200, { ok: true, response: { data: freshInv, warnings: [] } });
      }
      refreshCalls += 1;
      return new Promise<MockResponse>((resolve) => {
        resolveRefresh = resolve;
      });
    });

    render(
      <AppProvider>
        <InformationWorkspace section="workspaces" />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(inventoryShowCalls).toBe(1);
    });

    const refreshBtn = screen.getByRole("button", { name: /Refresh inventory/i });
    fireEvent.click(refreshBtn);
    fireEvent.click(refreshBtn);

    expect(refreshCalls).toBe(1);
    expect(screen.getByRole("button", { name: /Refreshing/i })).toBeDisabled();

    resolveRefresh(jsonResponse(200, { ok: true, response: { data: freshInv, warnings: [] } }));

    await waitFor(() => {
      expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "current");
    });
    expect(screen.getAllByText("inventory_fresh").length).toBeGreaterThanOrEqual(1);

    // Now the slower initial prerequisite response finally arrives; it must NOT overwrite current data.
    resolveInitialInventory(
      jsonResponse(412, {
        ok: false,
        error: {
          code: "prerequisite",
          message: "collect local capabilities before the initial AI review",
          retryable: false,
        },
      }),
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("inventory-card")).toHaveAttribute("data-inventory-status", "current");
    expect(screen.getAllByText("inventory_fresh").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
