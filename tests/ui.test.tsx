import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Foundation React UI", () => {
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

  it("edits agent preferences at the preference revision, blocks blank reasons, persists on reopen, and visibly rejects stale edits", async () => {
    const founderId = "agent_11111111111111111111111111111111";
    const workerId = "agent_22222222222222222222222222222222";

    const founderAgent = {
      id: founderId,
      name: "SimFounder",
      founder: true,
      active: true,
      mode: "manual" as const,
      revision: 2,
      last_seen: 1797610000,
      status: { text: "Reviewing", stale: false },
    };

    const workerAgent: {
      id: string;
      name: string;
      founder: boolean;
      active: boolean;
      mode: "ai" | "manual";
      revision: number;
      last_seen: number;
      status: { text: string; stale: false };
      preferences?: {
        provider: string;
        model: string;
        revision: number;
        updated_by: string;
        updated_at: number;
        reason: string;
      };
    } = {
      id: workerId,
      name: "SimWorker",
      founder: false,
      active: true,
      mode: "ai",
      revision: 4,
      last_seen: 1797610000,
      status: { text: "Idle", stale: false },
    };

    const drafts = new Map<string, unknown>();
    const mutateCalls: Array<{
      mutation: {
        kind: string;
        target?: string;
        revision?: number;
        body?: Record<string, unknown>;
      };
      operationId?: string;
      draftKey?: string;
    }> = [];

    const connectionSnapshot = {
      connected: true,
      preview: false,
      settings: { executable: "/usr/bin/agent-cli", configuration: "/tmp/sim/config.json" },
      version: { api_version: 2, schema_version: 2, version: "0.3.85" },
      binding: {
        instance_id: "inst_test",
        agent_id: founderId,
        device_id: "dev_test",
        generation: 1,
      },
      actor: {
        raw: founderAgent,
        id: founderId,
        name: founderAgent.name,
        mode: "manual" as const,
        revision: founderAgent.revision,
        founder: true,
        active: true,
      },
      availableCommands: ["agent preferences", "agent show", "agent list"],
      unresolvedCount: 0,
    };

    const jsonResponse = (body: unknown, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    });

    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";

        if (url === "/api/connection") {
          return jsonResponse({ ok: true, snapshot: connectionSnapshot });
        }
        if (url === "/api/subscriptions") {
          return jsonResponse({ ok: true });
        }
        if (url === "/api/proposals") {
          return jsonResponse({ ok: true, items: [] });
        }
        if (url === "/api/saved-filters" || url === "/api/chat/conversations") {
          return jsonResponse({ ok: true, items: [] });
        }
        if (url === "/api/chat/providers") {
          return jsonResponse({ ok: true, providers: [] });
        }
        if (url.startsWith("/api/drafts")) {
          if (method === "GET") {
            const key = new URL(url, "http://127.0.0.1").searchParams.get("key") ?? "";
            return jsonResponse({ ok: true, draft: drafts.get(key) ?? null });
          }
          if (method === "PUT") {
            const body = JSON.parse(String(init?.body ?? "{}")) as { key: string; value: unknown };
            drafts.set(body.key, body.value);
            return jsonResponse({ ok: true });
          }
          if (method === "DELETE") {
            const key = new URL(url, "http://127.0.0.1").searchParams.get("key") ?? "";
            drafts.delete(key);
            return jsonResponse({ ok: true });
          }
        }
        if (url === "/api/query") {
          const query = JSON.parse(String(init?.body ?? "{}")) as { kind: string; id?: string };
          if (query.kind === "agents") {
            return jsonResponse({
              ok: true,
              response: { data: { items: [founderAgent, { ...workerAgent }] }, warnings: [] },
            });
          }
          if (query.kind === "agent") {
            const target = query.id === workerId ? { ...workerAgent } : founderAgent;
            return jsonResponse({ ok: true, response: { data: target, warnings: [] } });
          }
          if (query.kind === "agentPreferences") {
            if (query.id === workerId) {
              const prefs = workerAgent.preferences ?? { provider: "", model: "", revision: 1 };
              return jsonResponse({ ok: true, response: { data: { ...prefs }, warnings: [] } });
            }
            return jsonResponse({
              ok: true,
              response: { data: { provider: "", model: "", revision: 1 }, warnings: [] },
            });
          }
          if (query.kind === "modelOptions") {
            return jsonResponse({
              ok: true,
              response: {
                data: {
                  agent_id: query.id ?? workerId,
                  computers: [
                    {
                      device_id: "dev_worker",
                      generation: 1,
                      fresh: true,
                      providers: [
                        {
                          id: "codex",
                          authenticated: true,
                          fresh: true,
                          models: ["gpt-5.3-codex", "gpt-5.4"],
                        },
                        {
                          id: "local",
                          authenticated: true,
                          fresh: true,
                          models: ["qwen3.8:27b-q8_0"],
                        },
                      ],
                    },
                  ],
                },
                warnings: [],
              },
            });
          }
          return jsonResponse({ ok: true, response: { data: { items: [] }, warnings: [] } });
        }
        if (url === "/api/mutate") {
          const payload = JSON.parse(String(init?.body ?? "{}")) as {
            mutation: {
              kind: string;
              target?: string;
              revision?: number;
              body?: Record<string, unknown>;
            };
            operationId?: string;
            draftKey?: string;
          };
          mutateCalls.push(payload);
          const currentRev = workerAgent.preferences?.revision ?? 1;
          if (payload.mutation.revision !== currentRev) {
            return jsonResponse(
              {
                ok: false,
                error: {
                  code: "conflict",
                  message: "revision changed; read current state before deciding again",
                  retryable: false,
                },
              },
              400,
            );
          }
          const nextPrefs = {
            provider: String(payload.mutation.body?.provider ?? ""),
            model: String(payload.mutation.body?.model ?? ""),
            revision: currentRev + 1,
            updated_by: founderId,
            updated_at: 1797610500,
            reason: String(payload.mutation.body?.reason ?? ""),
          };
          workerAgent.preferences = nextPrefs;
          if (payload.draftKey) {
            drafts.delete(payload.draftKey);
          }
          return jsonResponse({
            ok: true,
            response: { data: { ...nextPrefs }, operation_id: payload.operationId ?? null, warnings: [] },
            proposal: {
              id: payload.operationId ?? "ui_test_op",
              state: "accepted",
              result: { ...nextPrefs },
              warnings: [],
            },
            snapshot: connectionSnapshot,
          });
        }
        return jsonResponse({ ok: true });
      }),
    );

    render(<App />);

    // Navigate to Agents and select SimWorker (agent revision 4, unset preferences -> revision 1)
    fireEvent.click(await screen.findByTestId("sidebar-agents"));
    const workerRow = await screen.findByRole("button", { name: /SimWorker/i });
    fireEvent.click(workerRow);

    await screen.findByText(/Preference revision 1/i);
    expect(screen.getByText(/Worker default \/ Session default/i)).toBeInTheDocument();

    // Open Edit on Preferred provider & model
    const prefCard = screen.getByText(/Preferred provider & model/i).closest(".card") as HTMLElement;
    fireEvent.click(within(prefCard).getByRole("button", { name: /Edit/i }));

    const modal = await waitFor(() => {
      const panel = document.querySelector(".modal-panel");
      expect(panel).not.toBeNull();
      return panel as HTMLElement;
    });

    // Verify prefill uses preference revision 1 (NOT agent revision 4) and empty provider/model
    await within(modal).findByText("Expected revision: 1");
    const providerSelect = within(modal).getByLabelText("Provider") as HTMLSelectElement;
    const modelSelect = within(modal).getByLabelText("Authenticated Model Choice") as HTMLSelectElement;
    const reasonInput = within(modal).getByLabelText(/Non-secret reason/i) as HTMLInputElement;
    expect(providerSelect.value).toBe("");
    expect(modelSelect.value).toBe("");
    expect(modelSelect.disabled).toBe(true);
    expect(reasonInput.value).toBe("");

    // Select Codex + gpt-5.3-codex, then verify blank and whitespace reasons send 0 requests
    fireEvent.change(providerSelect, { target: { value: "codex" } });
    expect(modelSelect.disabled).toBe(false);
    fireEvent.change(modelSelect, { target: { value: "gpt-5.3-codex" } });

    const publishBtn = within(modal).getByRole("button", { name: /^Publish$/i });
    fireEvent.click(publishBtn);
    await within(modal).findByText(/A clear non-secret reason is required\./i);
    expect(mutateCalls).toHaveLength(0);

    fireEvent.change(reasonInput, { target: { value: "   " } });
    fireEvent.click(publishBtn);
    await within(modal).findByText(/A clear non-secret reason is required\./i);
    expect(mutateCalls).toHaveLength(0);

    // Valid reason + rapid double click saves strictly once at preference revision 1
    fireEvent.change(reasonInput, { target: { value: "Pin Codex default for SimWorker" } });
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });
    expect(mutateCalls).toHaveLength(1);
    expect(mutateCalls[0].mutation).toEqual({
      kind: "agentPreferences",
      target: workerId,
      revision: 1,
      body: {
        provider: "codex",
        model: "gpt-5.3-codex",
        reason: "Pin Codex default for SimWorker",
      },
    });
    expect(workerAgent.revision).toBe(4);

    // Card updates live to persisted values at preference revision 2
    await screen.findByText(/codex \/ gpt-5\.3-codex/i);
    await screen.findByText(/Preference revision 2/i);

    // Reopen Edit and check persisted values and incremented preference revision 2
    fireEvent.click(within(prefCard).getByRole("button", { name: /Edit/i }));
    const reopened = await waitFor(() => {
      const panel = document.querySelector(".modal-panel");
      expect(panel).not.toBeNull();
      return panel as HTMLElement;
    });
    await within(reopened).findByText("Expected revision: 2");
    expect((within(reopened).getByLabelText("Provider") as HTMLSelectElement).value).toBe("codex");
    expect((within(reopened).getByLabelText("Authenticated Model Choice") as HTMLSelectElement).value).toBe(
      "gpt-5.3-codex",
    );
    expect((within(reopened).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe("");

    // Edit in the open modal, then simulate a concurrent server update to preference revision 3
    fireEvent.change(within(reopened).getByLabelText("Provider"), {
      target: { value: "antigravity" },
    });
    fireEvent.change(within(reopened).getByLabelText(/Non-secret reason/i), {
      target: { value: "Stale browser edit" },
    });

    workerAgent.preferences = {
      provider: "local",
      model: "qwen3.8:27b-q8_0",
      revision: 3,
      updated_by: workerId,
      updated_at: 1797610900,
      reason: "Concurrent worker update",
    };

    // Publish stale edit -> visibly rejected without overwriting concurrent revision 3 defaults
    fireEvent.click(within(reopened).getByRole("button", { name: /^Publish$/i }));

    await within(reopened).findByText(/revision changed; read current state before deciding again/i);
    await within(reopened).findByText(/Current server defaults \(Rev 3\)/i);
    expect(within(reopened).getByText(/qwen3\.8:27b-q8_0/i)).toBeInTheDocument();
    expect(within(reopened).getByText(/Concurrent worker update/i)).toBeInTheDocument();
    expect(mutateCalls).toHaveLength(2);
    expect(mutateCalls[1].mutation.revision).toBe(2);
    expect(workerAgent.preferences).toMatchObject({
      provider: "local",
      model: "qwen3.8:27b-q8_0",
      revision: 3,
      reason: "Concurrent worker update",
    });

    // Keep draft & close, then reopen -> restored draft shown alongside current server defaults at Rev 3
    fireEvent.click(within(reopened).getByRole("button", { name: /Keep draft & close/i }));
    await waitFor(() => {
      expect(document.querySelector(".modal-panel")).toBeNull();
    });

    fireEvent.click(within(prefCard).getByRole("button", { name: /Edit/i }));
    const afterConflict = await waitFor(() => {
      const panel = document.querySelector(".modal-panel");
      expect(panel).not.toBeNull();
      return panel as HTMLElement;
    });
    await within(afterConflict).findByText("Expected revision: 3");
    await within(afterConflict).findByText(/Restored unpublished private draft/i);
    await within(afterConflict).findByText(/Current server defaults \(Rev 3\)/i);
    expect((within(afterConflict).getByLabelText("Provider") as HTMLSelectElement).value).toBe(
      "antigravity",
    );
    expect((within(afterConflict).getByLabelText(/Non-secret reason/i) as HTMLInputElement).value).toBe(
      "Stale browser edit",
    );
  });
});
