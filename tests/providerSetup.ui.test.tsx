import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkTerminalLaunchPolicy } from "../shared/commandPolicy";
import type { ChatProviderOption, ConnectionSnapshot } from "../shared/types";
import { App } from "../src/App";

vi.mock("@xterm/xterm", () => {
  class FakeTerminal {
    public loadAddon() {}
    public open() {}
    public write() {}
    public writeln() {}
    public onData() {
      return { dispose() {} };
    }
    public dispose() {}
  }
  return { Terminal: FakeTerminal };
});

vi.mock("@xterm/addon-fit", () => {
  class FakeFitAddon {
    public fit() {}
  }
  return { FitAddon: FakeFitAddon };
});

const FOUNDER_ID = "agent_11111111111111111111111111111111";

const MANUAL_FOUNDER_SNAPSHOT: ConnectionSnapshot = {
  connected: true,
  preview: false,
  settings: { executable: "/usr/bin/agent-cli", configuration: "" },
  availableCommands: ["provider", "local-model", "status"],
  unresolvedCount: 0,
  binding: {
    instance_id: "inst_provider_ui_test",
    agent_id: FOUNDER_ID,
    device_id: "dev_provider_ui_test",
    generation: 1,
  },
  actor: {
    raw: {
      id: FOUNDER_ID,
      name: "SimFounder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    },
    id: FOUNDER_ID,
    name: "SimFounder",
    mode: "manual",
    revision: 1,
    founder: true,
    active: true,
  },
};

const TEST_PROVIDERS: ChatProviderOption[] = [
  {
    id: "copilot",
    name: "GitHub Copilot",
    authenticated: false,
    ready: false,
    statusText: "Login required",
    models: [],
  },
  {
    id: "codex",
    name: "OpenAI Codex",
    authenticated: false,
    ready: false,
    statusText: "Not installed",
    models: [],
  },
  {
    id: "antigravity",
    name: "Antigravity (Gemini)",
    authenticated: false,
    ready: false,
    statusText: "Login required",
    models: [],
  },
  {
    id: "local",
    name: "Local (Ollama)",
    authenticated: true,
    ready: true,
    statusText: "Ready",
    models: ["qwen2.5:7b"],
  },
];

class MockWebSocket {
  public static OPEN = 1;
  public readyState = 1;
  public onopen: (() => void) | null = null;
  public onmessage: ((ev: { data: string }) => void) | null = null;
  public onclose: (() => void) | null = null;

  constructor(_url: string) {
    queueMicrotask(() => this.onopen?.());
  }

  public send(_data: string): void {}
  public close(): void {}
}

describe("Providers & preferences UI stub terminal launches", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function setupProvidersApp() {
    const capturedLaunches: Array<{ title: string; args: string[] }> = [];
    let sessionSeq = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (url === "/api/connection") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, snapshot: MANUAL_FOUNDER_SNAPSHOT }),
        };
      }
      if (url === "/api/chat/providers") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, providers: TEST_PROVIDERS }),
        };
      }
      if (url === "/api/terminal/open" && method === "POST") {
        const policy = checkTerminalLaunchPolicy(MANUAL_FOUNDER_SNAPSHOT.actor, body, {
          preview: false,
        });
        expect(policy.allowed).toBe(true);
        const payload = body as { title: string; args: string[] };
        capturedLaunches.push({ title: payload.title, args: [...payload.args] });
        sessionSeq += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            session: { id: `stub_ui_term_${sessionSeq}`, title: payload.title, active: true },
          }),
        };
      }
      if (url === "/api/terminal/close" && method === "POST") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url === "/api/query") {
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, response: { data: { items: [] }, warnings: [] } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, items: [] }),
      };
    });

    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);

    render(<App />);
    return { capturedLaunches };
  }

  async function openProvidersSection() {
    await waitFor(() => {
      expect(screen.getByTestId("sidebar-account-button")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("sidebar-account-button"));
    fireEvent.click(screen.getByRole("button", { name: /Providers & preferences/i }));
    await waitFor(() => {
      expect(screen.getByTestId("provider-card-antigravity")).toBeInTheDocument();
    });
  }

  async function closeTerminalModal() {
    const closeBtn = await screen.findByRole("button", { name: /Stop & Close/i });
    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Stop & Close/i })).not.toBeInTheDocument();
    });
  }

  it("requires an exact version for explicit install, uses update for latest, uses --oauth for Antigravity OAuth, and keeps ordinary login unchanged", async () => {
    const { capturedLaunches } = setupProvidersApp();
    await openProvidersSection();

    // 1. Explicit install without a version or with invalid versions is blocked with inline feedback and 0 launches
    fireEvent.click(screen.getByTestId("provider-install-version-copilot"));
    expect(screen.getByTestId("provider-version-error-copilot")).toHaveTextContent(
      /Explicit install requires a version/i,
    );
    expect(capturedLaunches).toHaveLength(0);

    const copilotInput = screen.getByTestId("provider-version-input-copilot");
    fireEvent.change(copilotInput, { target: { value: "latest" } });
    expect(screen.queryByTestId("provider-version-error-copilot")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("provider-install-version-copilot"));
    expect(screen.getByTestId("provider-version-error-copilot")).toHaveTextContent(
      /exact semantic version/i,
    );
    expect(capturedLaunches).toHaveLength(0);

    fireEvent.change(copilotInput, { target: { value: "v1.2.3" } });
    fireEvent.click(screen.getByTestId("provider-install-version-copilot"));
    expect(screen.getByTestId("provider-version-error-copilot")).toHaveTextContent(
      /exact semantic version/i,
    );
    expect(capturedLaunches).toHaveLength(0);

    // 2. Explicit install with exact versions launches provider install --provider <id> --version <ver>
    const versionedCases = [
      { id: "copilot", raw: "1.2.3", expected: "1.2.3" },
      { id: "codex", raw: "0.180.0", expected: "0.180.0" },
      { id: "antigravity", raw: " 1.6.4 ", expected: "1.6.4" },
    ] as const;

    for (const tc of versionedCases) {
      fireEvent.change(screen.getByTestId(`provider-version-input-${tc.id}`), {
        target: { value: tc.raw },
      });
      fireEvent.click(screen.getByTestId(`provider-install-version-${tc.id}`));
      await waitFor(() => {
        expect(capturedLaunches.at(-1)?.args).toEqual([
          "provider",
          "install",
          "--provider",
          tc.id,
          "--version",
          tc.expected,
        ]);
      });
      expect(screen.queryByTestId(`provider-version-error-${tc.id}`)).not.toBeInTheDocument();
      await closeTerminalModal();
    }

    // 3. Install / Update latest uses provider update --provider <id>
    for (const id of ["copilot", "codex", "antigravity"] as const) {
      fireEvent.click(screen.getByTestId(`provider-update-${id}`));
      await waitFor(() => {
        expect(capturedLaunches.at(-1)?.args).toEqual(["provider", "update", "--provider", id]);
      });
      await closeTerminalModal();
    }

    // 4. Antigravity Google OAuth uses --oauth (never --flow) and only appears on Antigravity card
    expect(within(screen.getByTestId("provider-card-copilot")).queryByRole("button", { name: /Google OAuth/i })).not.toBeInTheDocument();
    expect(within(screen.getByTestId("provider-card-codex")).queryByRole("button", { name: /Google OAuth/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("provider-oauth-antigravity"));
    await waitFor(() => {
      expect(capturedLaunches.at(-1)?.args).toEqual([
        "provider",
        "login",
        "--provider",
        "antigravity",
        "--oauth",
      ]);
    });
    expect(capturedLaunches.at(-1)?.args).not.toContain("--flow");
    await closeTerminalModal();

    // 5. Ordinary Sign in stays unchanged for copilot, codex, and antigravity
    for (const id of ["copilot", "codex", "antigravity"] as const) {
      fireEvent.click(screen.getByTestId(`provider-login-${id}`));
      await waitFor(() => {
        expect(capturedLaunches.at(-1)?.args).toEqual(["provider", "login", "--provider", id]);
      });
      await closeTerminalModal();
    }

    // 6. Local provider keeps local-model init and omits version install / Google OAuth controls
    const localCard = screen.getByTestId("provider-card-local");
    expect(within(localCard).queryByPlaceholderText(/Exact version/i)).not.toBeInTheDocument();
    expect(within(localCard).queryByRole("button", { name: /Google OAuth/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("provider-init-local"));
    await waitFor(() => {
      expect(capturedLaunches.at(-1)?.args).toEqual(["local-model", "init"]);
    });
    await closeTerminalModal();

    expect(capturedLaunches).toHaveLength(11);
  });
});
