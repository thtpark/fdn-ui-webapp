import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionSnapshot, JSONObject, JSONValue, ReadQuery } from "@shared/types";
import { AppProvider } from "../src/state/AppContext";
import {
  EnvironmentSection,
  extractEnvironmentProblems,
  formatEnvironmentProblem,
} from "../src/components/EnvironmentSection";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const WORKER_ID = "agent_22222222222222222222222222222222";

class MockWebSocket {
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;

  constructor(_url: string) {
    queueMicrotask(() => this.onopen?.());
  }

  public close(): void {}
}

function makeSnapshot(): ConnectionSnapshot {
  return {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    availableCommands: ["agent"],
    unresolvedCount: 0,
    binding: {
      instance_id: "inst_env_test",
      agent_id: FOUNDER_ID,
      device_id: "dev_founder_01",
      generation: 1,
    },
    actor: {
      raw: {},
      id: FOUNDER_ID,
      name: "SimFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
  };
}

function makeNestedEnvironmentPayload(problems?: JSONValue): JSONObject {
  const observation: JSONObject = {
    version: 1,
    observed_at: 1798279420,
    system: {
      os: "linux",
      os_version: "Debian GNU/Linux 13 (trixie)",
      kernel: "6.12.0-sim",
      architecture: "amd64",
      go_version: "go1.24.0",
    },
    cpu: {
      model: "Simulated x86_64 vCPU",
      logical_cores: 8,
      physical_cores: 4,
    },
    memory: {
      total_bytes: 16 * 1024 * 1024 * 1024,
      available_bytes: 9 * 1024 * 1024 * 1024,
    },
    disk: {
      total_bytes: 120 * 1024 * 1024 * 1024,
      available_bytes: 64 * 1024 * 1024 * 1024,
    },
    executables: [
      {
        name: "agent-cli",
        state: "observed",
        version: "0.3.87",
        commit: "05597d0cebe752ced7de46a4f326aa12d7cf2539",
        running: true,
        running_version: "0.3.87",
        running_commit: "05597d0cebe752ced7de46a4f326aa12d7cf2539",
      },
    ],
  };
  if (problems !== undefined) {
    observation.problems = problems;
  }
  return {
    agent_id: WORKER_ID,
    server_observed_at: 1798279425,
    computers: [
      {
        binding_id: WORKER_ID,
        device_name: "sim-worker-01",
        generation: 1,
        received_at: 1798279420,
        stale: false,
        observation,
      },
    ],
  };
}

function stubEnvironmentBackend(envData: JSONValue) {
  const snapshot = makeSnapshot();
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as ReadQuery) : undefined;

    if (url === "/api/connection") {
      return { ok: true, status: 200, json: async () => ({ ok: true, snapshot }) };
    }
    if (
      url === "/api/proposals" ||
      url === "/api/saved-filters" ||
      url === "/api/chat/conversations" ||
      url === "/api/diagnostics-cache"
    ) {
      return { ok: true, status: 200, json: async () => ({ ok: true, items: [] }) };
    }
    if (url === "/api/chat/providers") {
      return { ok: true, status: 200, json: async () => ({ ok: true, providers: [] }) };
    }
    if (url === "/api/subscriptions") {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === "/api/query" && body?.kind === "environment") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, response: { data: envData, warnings: [] } }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, response: { data: {}, warnings: [] } }) };
  });

  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
}

describe("EnvironmentSection problem formatting and rendering", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("formats structured, partial, plain-text, missing, and unrecognized problem entries safely", () => {
    expect(formatEnvironmentProblem({ component: "provider-catalog", code: "catalog-stale" })).toEqual({
      component: "provider-catalog",
      code: "catalog-stale",
      text: "provider-catalog: catalog-stale",
    });

    expect(
      formatEnvironmentProblem({
        component: "  provider-catalog  ",
        code: "  catalog-stale  ",
        raw_error: "secret-payload",
        nested: { token: "hidden" },
      }),
    ).toEqual({
      component: "provider-catalog",
      code: "catalog-stale",
      text: "provider-catalog: catalog-stale",
    });

    expect(formatEnvironmentProblem({ component: "provider-catalog" })).toEqual({
      component: "provider-catalog",
      text: "provider-catalog",
    });
    expect(formatEnvironmentProblem({ component: "provider-catalog", code: { nested: true } })).toEqual({
      component: "provider-catalog",
      text: "provider-catalog",
    });
    expect(formatEnvironmentProblem({ code: "catalog-stale" })).toEqual({
      code: "catalog-stale",
      text: "catalog-stale",
    });
    expect(formatEnvironmentProblem({ component: "", code: "catalog-stale" })).toEqual({
      code: "catalog-stale",
      text: "catalog-stale",
    });

    expect(formatEnvironmentProblem({})).toEqual({ text: "Unspecified problem" });
    expect(formatEnvironmentProblem({ unexpected: "raw-secret", nested: { a: 1 } })).toEqual({
      text: "Unspecified problem",
    });
    expect(formatEnvironmentProblem(["raw-array-secret"])).toEqual({ text: "Unspecified problem" });
    expect(formatEnvironmentProblem(42)).toEqual({ text: "Unspecified problem" });
    expect(formatEnvironmentProblem("[object Object]")).toEqual({ text: "Unspecified problem" });

    expect(formatEnvironmentProblem("  plain-text warning  ")).toEqual({ text: "plain-text warning" });
    expect(formatEnvironmentProblem("")).toBeUndefined();
    expect(formatEnvironmentProblem("   ")).toBeUndefined();
    expect(formatEnvironmentProblem(null)).toBeUndefined();
    expect(formatEnvironmentProblem(undefined)).toBeUndefined();

    expect(
      extractEnvironmentProblems({
        problems: [],
        computers: [{ observation: { problems: [{ component: "provider-catalog", code: "catalog-stale" }] } }],
      }),
    ).toEqual([
      {
        component: "provider-catalog",
        code: "catalog-stale",
        text: "provider-catalog: catalog-stale",
      },
    ]);
    expect(extractEnvironmentProblems({ computers: [{ observation: {} }] })).toEqual([]);
    expect(extractEnvironmentProblems({ computers: [{ observation: { problems: null } }] })).toEqual([]);
    expect(extractEnvironmentProblems({ computers: [{ observation: { problems: [] } }] })).toEqual([]);
    expect(
      extractEnvironmentProblems({ computers: [{ observation: { problems: [null, "", "   "] } }] }),
    ).toEqual([]);
  });

  it("renders provider-catalog and catalog-stale from a structured entry while preserving telemetry", async () => {
    stubEnvironmentBackend(
      makeNestedEnvironmentPayload([{ component: "provider-catalog", code: "catalog-stale" }]),
    );

    const { container } = render(
      <AppProvider>
        <EnvironmentSection agentId={WORKER_ID} />
      </AppProvider>,
    );

    const alert = await screen.findByRole("alert", { name: "Reported problems" });
    expect(within(alert).getByText("Reported problems")).toBeInTheDocument();
    expect(within(alert).getByText("provider-catalog")).toBeInTheDocument();
    expect(within(alert).getByText("catalog-stale")).toBeInTheDocument();
    expect(within(alert).getByRole("listitem")).toHaveTextContent("provider-catalog: catalog-stale");
    expect(container.textContent).not.toContain("[object Object]");

    // Surrounding telemetry remains intact
    expect(screen.getByText("sim-worker-01")).toBeInTheDocument();
    expect(screen.getByText("fresh")).toBeInTheDocument();
    expect(screen.getByText("Debian GNU/Linux 13 (trixie)")).toBeInTheDocument();
    expect(screen.getByText("6.12.0-sim · amd64")).toBeInTheDocument();
    expect(screen.getByText("Simulated x86_64 vCPU")).toBeInTheDocument();
    expect(screen.getByText("8 logical / 4 physical cores")).toBeInTheDocument();
    expect(screen.getByText("16.0 GB")).toBeInTheDocument();
    expect(screen.getByText("Available: 9.0 GB")).toBeInTheDocument();
    expect(screen.getByText("120.0 GB")).toBeInTheDocument();
    expect(screen.getByText("Available: 64.0 GB")).toBeInTheDocument();
    expect(screen.getAllByText("0.3.87")).toHaveLength(2);
    expect(screen.getByText("05597d0cebe7")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Full environment report JSON/i })).toBeInTheDocument();
  });

  it("covers multiple, partial, plain-text, and unknown entries without object coercion or raw data dumps", async () => {
    stubEnvironmentBackend(
      makeNestedEnvironmentPayload([
        {
          component: "provider-catalog",
          code: "catalog-stale",
          raw_dump: "SECRET_RAW_PAYLOAD",
        },
        { component: "memory-total", code: "os-observation-unavailable" },
        { component: "state-filesystem" },
        { code: "inventory-observation-unavailable" },
        "manual-network-warning",
        { unknown_field: "DO_NOT_DUMP_ME", nested: { secret: "HIDDEN_TOKEN" } },
        null,
        "   ",
      ]),
    );

    const { container } = render(
      <AppProvider>
        <EnvironmentSection agentId={WORKER_ID} />
      </AppProvider>,
    );

    const alert = await screen.findByRole("alert");
    const items = within(alert).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "provider-catalog: catalog-stale",
      "memory-total: os-observation-unavailable",
      "state-filesystem",
      "inventory-observation-unavailable",
      "manual-network-warning",
      "Unspecified problem",
    ]);

    const visibleText = container.textContent ?? "";
    expect(visibleText).not.toContain("[object Object]");
    expect(visibleText).not.toContain("SECRET_RAW_PAYLOAD");
    expect(visibleText).not.toContain("DO_NOT_DUMP_ME");
    expect(visibleText).not.toContain("HIDDEN_TOKEN");
    expect(visibleText).not.toContain("unknown_field");
    expect(visibleText).not.toContain("undefined");
    expect(visibleText).not.toContain("{");

    // Telemetry preserved alongside multiple problems
    expect(screen.getByText("sim-worker-01")).toBeInTheDocument();
    expect(screen.getByText("Debian GNU/Linux 13 (trixie)")).toBeInTheDocument();
    expect(screen.getByText("Simulated x86_64 vCPU")).toBeInTheDocument();
  });

  it("omits the problem alert when problems are missing, null, empty, or blank while keeping telemetry intact", async () => {
    for (const missingProblems of [undefined, null, [], [null, "", "   "]] as Array<JSONValue | undefined>) {
      stubEnvironmentBackend(makeNestedEnvironmentPayload(missingProblems));

      render(
        <AppProvider>
          <EnvironmentSection agentId={WORKER_ID} />
        </AppProvider>,
      );

      expect(await screen.findByText("sim-worker-01")).toBeInTheDocument();
      expect(screen.getByText("Debian GNU/Linux 13 (trixie)")).toBeInTheDocument();
      expect(screen.getByText("16.0 GB")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByText(/Reported problems/i)).not.toBeInTheDocument();
      cleanup();
    }
  });

  it("renders root-level plain-text and structured problems from flat environment payloads", async () => {
    stubEnvironmentBackend({
      agent_id: WORKER_ID,
      device_name: "flat-workstation-01",
      freshness: "stale",
      server_received_at: 1798279420,
      os: "Ubuntu 24.04.2 LTS",
      kernel: "6.8.0-51-generic",
      architecture: "x86_64",
      cpu_model: "AMD Ryzen 9 7950X",
      logical_cores: 32,
      physical_cores: 16,
      memory_total_bytes: 64 * 1024 * 1024 * 1024,
      memory_available_bytes: 42 * 1024 * 1024 * 1024,
      disk_total_bytes: 1000 * 1024 * 1024 * 1024,
      disk_available_bytes: 680 * 1024 * 1024 * 1024,
      installed_version: "0.3.84",
      running_version: "0.3.84",
      source_commit: "afb1e28d84a0094fe026722dfd9baaae76cd2a21",
      problems: ["disk-check-skipped", { component: "provider-catalog", code: "catalog-stale" }],
    });

    const { container } = render(
      <AppProvider>
        <EnvironmentSection agentId={WORKER_ID} />
      </AppProvider>,
    );

    const alert = await screen.findByRole("alert");
    const items = within(alert).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "disk-check-skipped",
      "provider-catalog: catalog-stale",
    ]);
    expect(container.textContent).not.toContain("[object Object]");
    expect(screen.getByText("flat-workstation-01")).toBeInTheDocument();
    expect(screen.getByText("stale")).toBeInTheDocument();
    expect(screen.getByText("Ubuntu 24.04.2 LTS")).toBeInTheDocument();
    expect(screen.getByText("AMD Ryzen 9 7950X")).toBeInTheDocument();
    expect(screen.getByText("32 logical / 16 physical cores")).toBeInTheDocument();
  });
});
