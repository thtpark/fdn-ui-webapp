import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { AppProvider } from "../src/state/AppContext";
import { ProtectedTerminalModal } from "../src/components/ProtectedTerminalModal";

describe("Foundation React UI", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders Connection workspace with localhost-only boundary and Preview Mode button", async () => {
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
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);

    expect(screen.getByText("Localhost-only security boundary:")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Launch Preview Mode/i })).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-tasks")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-messages")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-agents")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-library")).toBeInTheDocument();
  });

  it("displays fail-closed launch errors in ProtectedTerminalModal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url === "/api/terminal/open") {
          return {
            ok: false,
            status: 400,
            json: async () => ({
              ok: false,
              error: {
                code: "invalid",
                message: "Protected terminal --config override conflicts with the active CLI configuration.",
              },
            }),
          };
        }
        return {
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
        };
      }),
    );
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(
      <AppProvider>
        <ProtectedTerminalModal
          request={{
            id: "term_test_err",
            title: "Protected Status",
            mode: "pty",
            command: ["status"],
          }}
        />
      </AppProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByText("Protected terminal --config override conflicts with the active CLI configuration."),
      ).toBeInTheDocument();
    });
  });
});
