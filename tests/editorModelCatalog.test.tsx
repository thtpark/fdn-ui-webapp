import React, { useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppProvider, useApp } from "../src/state/AppContext";
import { EditorModal } from "../src/components/EditorModal";
import { queryKey } from "../shared/commands";
import type { ConnectionSnapshot, EditorRequest, JSONObject, JSONValue, Mutation, ReadQuery } from "../shared/types";

const BASE_NOW = 1_797_600_000;
const FOUNDER_ID = "agent_founder_000000000000000000000001";
const FOUNDER_DEVICE_ID = "device_founder_workstation_0000000001";
const WORKER_ID = "agent_worker_000000000000000000000002";

const DEFAULT_SNAPSHOT: ConnectionSnapshot = {
  connected: true,
  preview: false,
  settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
  binding: {
    instance_id: "inst_test",
    agent_id: FOUNDER_ID,
    device_id: FOUNDER_DEVICE_ID,
    generation: 2,
  },
  actor: {
    raw: { id: FOUNDER_ID, name: "Founder", mode: "manual", founder: true, active: true, revision: 1 },
    id: FOUNDER_ID,
    name: "Founder",
    mode: "manual",
    revision: 1,
    founder: true,
    active: true,
  },
  availableCommands: ["status", "agent", "task", "preferences"],
  unresolvedCount: 0,
};

const AGENTS_LIST: JSONObject[] = [
  { id: FOUNDER_ID, name: "Founder", mode: "manual", founder: true, active: true, revision: 1 },
  {
    id: WORKER_ID,
    name: "Worker",
    mode: "ai",
    founder: false,
    active: true,
    revision: 3,
    preferences: { provider: "antigravity", model: "gemini-4-neon", revision: 2 },
  },
];

const PROJECTS_LIST: JSONObject[] = [
  { id: "project_test_1", name: "Foundation MVP", revision: 1, archived: false },
];

function makeProviderObs(overrides: Partial<JSONObject> = {}): JSONObject {
  return {
    provider: "copilot",
    version: "1.0.128",
    authentication: "authenticated",
    observed_at: BASE_NOW - 10,
    models: ["claude-sonnet-4.5", "gpt-5.4"],
    ...overrides,
  };
}

function makeComputerCatalog(overrides: Partial<JSONObject> = {}): JSONObject {
  return {
    binding_id: FOUNDER_DEVICE_ID,
    device_name: "Founder Workstation",
    generation: 2,
    received_at: BASE_NOW - 10,
    stale: false,
    observation: {
      version: 1,
      observed_at: BASE_NOW - 10,
      providers: [
        makeProviderObs({
          provider: "copilot",
          authentication: "authenticated",
          models: ["claude-sonnet-4.5", "gpt-5.4"],
        }),
        makeProviderObs({
          provider: "antigravity",
          authentication: "authenticated",
          models: ["gemini-4-neon", "gemini-4-carbon"],
        }),
        makeProviderObs({
          provider: "codex",
          authentication: "login-required",
          models: [],
        }),
      ],
    },
    ...overrides,
  };
}

function makeModelOptionsResponse(
  agentId: string,
  computers: JSONObject[],
  serverObservedAt = BASE_NOW,
): JSONObject {
  return {
    agent_id: agentId,
    server_observed_at: serverObservedAt,
    computers,
  };
}

interface MockSocket {
  onmessage: ((ev: { data: string }) => void) | null;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  close: () => void;
}

interface HarnessOptions {
  snapshot?: ConnectionSnapshot;
  modelOptionsByAgent: (agentId: string, callCount: number) => JSONValue;
  editorRequest: Omit<EditorRequest, "id">;
}

function setupHarness(opts: HarnessOptions) {
  const snapshot = opts.snapshot ?? DEFAULT_SNAPSHOT;
  const modelQueries: string[] = [];
  const mutations: Array<{ mutation: Mutation; draftKey?: string }> = [];
  const sockets: MockSocket[] = [];
  const perAgentCalls = new Map<string, number>();

  class FakeWebSocket implements MockSocket {
    onmessage: ((ev: { data: string }) => void) | null = null;
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      sockets.push(this);
    }
    close() {}
  }
  vi.stubGlobal("WebSocket", FakeWebSocket);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const okJson = (payload: unknown) => ({
        ok: true,
        status: 200,
        json: async () => payload,
      });

      if (url === "/api/connection") {
        return okJson({ ok: true, snapshot });
      }
      if (url === "/api/saved-filters" || url === "/api/chat/conversations" || url === "/api/proposals") {
        return okJson({ ok: true, items: [] });
      }
      if (url === "/api/chat/providers") {
        return okJson({ ok: true, providers: [] });
      }
      if (url.startsWith("/api/drafts")) {
        return okJson({ ok: true, draft: null });
      }
      if (url === "/api/subscriptions") {
        return okJson({ ok: true });
      }
      if (url === "/api/query") {
        const q = JSON.parse(String(init?.body ?? "{}")) as ReadQuery;
        if (q.kind === "modelOptions") {
          const aid = q.id ?? "";
          const count = (perAgentCalls.get(aid) ?? 0) + 1;
          perAgentCalls.set(aid, count);
          modelQueries.push(aid);
          return okJson({
            ok: true,
            response: { data: opts.modelOptionsByAgent(aid, count), warnings: [] },
          });
        }
        if (q.kind === "agents") {
          return okJson({ ok: true, response: { data: { items: AGENTS_LIST }, warnings: [] } });
        }
        if (q.kind === "projects") {
          return okJson({ ok: true, response: { data: { items: PROJECTS_LIST }, warnings: [] } });
        }
        return okJson({ ok: true, response: { data: { items: [] }, warnings: [] } });
      }
      if (url === "/api/mutate") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          mutation: Mutation;
          draftKey?: string;
        };
        mutations.push(body);
        return okJson({
          ok: true,
          response: { data: { ok: true }, warnings: [] },
          proposal: {
            id: "op_test",
            state: "accepted",
            mutation: body.mutation,
            warnings: [],
          },
          snapshot,
        });
      }
      return okJson({ ok: true });
    }),
  );

  const ModalHost: React.FC = () => {
    const { snapshot: liveSnapshot, openEditor, editorRequest } = useApp();
    useEffect(() => {
      if (liveSnapshot.connected && !editorRequest) {
        openEditor(opts.editorRequest);
      }
    }, [liveSnapshot.connected]);
    return editorRequest ? <EditorModal request={editorRequest} /> : null;
  };

  const rendered = render(
    <AppProvider>
      <ModalHost />
    </AppProvider>,
  );

  const pushObservation = (agentId: string, data: JSONValue) => {
    const q: ReadQuery = { kind: "modelOptions", id: agentId };
    const frame = JSON.stringify({
      type: "observation",
      event: {
        type: "snapshot",
        queryKey: queryKey(q),
        query: q,
        response: { data, warnings: [] },
      },
    });
    for (const sock of sockets) {
      sock.onmessage?.({ data: frame });
    }
  };

  return { rendered, modelQueries, mutations, pushObservation };
}

function optionValues(select: HTMLSelectElement): string[] {
  return Array.from(select.options).map((o) => o.value);
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("EditorModal authenticated model catalog choices", () => {
  it("populates fresh authenticated models from observation.providers, preserves session default, and submits selected model in localPreferences payload", async () => {
    const { mutations } = setupHarness({
      modelOptionsByAgent: (aid) =>
        makeModelOptionsResponse(aid, [makeComputerCatalog()]),
      editorRequest: {
        kind: "localPreferences",
        initial: { provider: "copilot", model: "" },
      },
    });

    const modelSelect = (await screen.findByLabelText(/Authenticated Model Choice/i)) as HTMLSelectElement;
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);
    });
    expect(modelSelect.options[0].textContent).toBe("Provider session default");
    expect(modelSelect.value).toBe("");

    // Switch provider to antigravity -> swaps models and keeps session default
    const providerSelect = screen.getByLabelText(/^Provider$/i) as HTMLSelectElement;
    fireEvent.change(providerSelect, { target: { value: "antigravity" } });
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual(["", "gemini-4-neon", "gemini-4-carbon"]);
    });
    expect(modelSelect.value).toBe("");

    // Switch to signed-out codex -> only session default
    fireEvent.change(providerSelect, { target: { value: "codex" } });
    expect(optionValues(modelSelect)).toEqual([""]);

    // Pick eligible antigravity model and publish
    fireEvent.change(providerSelect, { target: { value: "antigravity" } });
    fireEvent.change(modelSelect, { target: { value: "gemini-4-carbon" } });
    expect(modelSelect.value).toBe("gemini-4-carbon");

    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => {
      expect(mutations.length).toBe(1);
    });
    expect(mutations[0].mutation).toEqual({
      kind: "preferences",
      body: { provider: "antigravity", model: "gemini-4-carbon" },
    });
  });

  it("offers only session default for stale, unverified, signed-out, and different-computer catalogs", async () => {
    const cases: Array<{ name: string; catalog: JSONObject }> = [
      {
        name: "stale",
        catalog: makeModelOptionsResponse(FOUNDER_ID, [
          makeComputerCatalog({ stale: true }),
        ]),
      },
      {
        name: "unverified",
        catalog: makeModelOptionsResponse(FOUNDER_ID, [
          makeComputerCatalog({
            observation: {
              version: 1,
              observed_at: BASE_NOW - 10,
              providers: [
                makeProviderObs({
                  provider: "copilot",
                  authentication: "credentials-present-unverified",
                  models: ["unverified-model"],
                }),
              ],
            },
          }),
        ]),
      },
      {
        name: "signed-out",
        catalog: makeModelOptionsResponse(FOUNDER_ID, [
          makeComputerCatalog({
            observation: {
              version: 1,
              observed_at: BASE_NOW - 10,
              providers: [
                makeProviderObs({
                  provider: "copilot",
                  authentication: "login-required",
                  models: ["signed-out-model"],
                }),
              ],
            },
          }),
        ]),
      },
      {
        name: "different-computer binding",
        catalog: makeModelOptionsResponse(FOUNDER_ID, [
          makeComputerCatalog({
            binding_id: "device_other_laptop_9999",
            generation: 2,
          }),
        ]),
      },
      {
        name: "different-computer generation",
        catalog: makeModelOptionsResponse(FOUNDER_ID, [
          makeComputerCatalog({
            binding_id: FOUNDER_DEVICE_ID,
            generation: 1,
          }),
        ]),
      },
      {
        name: "different-computer agent_id",
        catalog: makeModelOptionsResponse(WORKER_ID, [
          makeComputerCatalog({
            binding_id: FOUNDER_DEVICE_ID,
            generation: 2,
          }),
        ]),
      },
    ];

    for (const tc of cases) {
      const { mutations } = setupHarness({
        modelOptionsByAgent: () => tc.catalog,
        editorRequest: {
          kind: "localPreferences",
          initial: { provider: "copilot", model: "claude-sonnet-4.5" },
        },
      });

      const modelSelect = (await screen.findByLabelText(/Authenticated Model Choice/i)) as HTMLSelectElement;
      await waitFor(() => {
        expect(optionValues(modelSelect)).toEqual([""]);
        expect(modelSelect.value).toBe("");
      });

      fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
      await waitFor(() => {
        expect(mutations.length).toBe(1);
      });
      expect(mutations[0].mutation, `case: ${tc.name}`).toEqual({
        kind: "preferences",
        body: { provider: "copilot", model: "" },
      });

      cleanup();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("isolates multi-device Founder catalogs to the connected computer only", async () => {
    setupHarness({
      modelOptionsByAgent: (aid) =>
        makeModelOptionsResponse(aid, [
          makeComputerCatalog({
            binding_id: FOUNDER_ID,
            device_name: "Primary Desktop",
            generation: 1,
            observation: {
              version: 1,
              observed_at: BASE_NOW - 5,
              providers: [
                makeProviderObs({
                  provider: "copilot",
                  models: ["primary-only-model"],
                }),
              ],
            },
          }),
          makeComputerCatalog({
            binding_id: FOUNDER_DEVICE_ID,
            device_name: "Founder Workstation",
            generation: 2,
            observation: {
              version: 1,
              observed_at: BASE_NOW - 5,
              providers: [
                makeProviderObs({
                  provider: "copilot",
                  models: ["workstation-model-a", "workstation-model-b"],
                }),
              ],
            },
          }),
        ]),
      editorRequest: {
        kind: "localPreferences",
        initial: { provider: "copilot", model: "" },
      },
    });

    const modelSelect = (await screen.findByLabelText(/Authenticated Model Choice/i)) as HTMLSelectElement;
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual(["", "workstation-model-a", "workstation-model-b"]);
    });
    expect(optionValues(modelSelect)).not.toContain("primary-only-model");
  });

  it("preserves a valid selected model across catalog refresh and falls back to session default if refresh invalidates it", async () => {
    const { mutations, pushObservation } = setupHarness({
      modelOptionsByAgent: (aid, callCount) => {
        if (callCount === 1) {
          return makeModelOptionsResponse(aid, [
            makeComputerCatalog({
              observation: {
                version: 1,
                observed_at: BASE_NOW - 10,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    models: ["claude-sonnet-4.5", "gpt-5.4"],
                  }),
                ],
              },
            }),
          ]);
        }
        // Second call (manual Refresh): still fresh & authenticated, keeps gpt-5.4, adds gpt-5.5
        return makeModelOptionsResponse(
          aid,
          [
            makeComputerCatalog({
              received_at: BASE_NOW + 15,
              observation: {
                version: 1,
                observed_at: BASE_NOW + 15,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    observed_at: BASE_NOW + 15,
                    models: ["gpt-5.4", "gpt-5.5"],
                  }),
                ],
              },
            }),
          ],
          BASE_NOW + 20,
        );
      },
      editorRequest: {
        kind: "localPreferences",
        initial: { provider: "copilot", model: "" },
      },
    });

    const modelSelect = (await screen.findByLabelText(/Authenticated Model Choice/i)) as HTMLSelectElement;
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);
    });

    // Select gpt-5.4
    fireEvent.change(modelSelect, { target: { value: "gpt-5.4" } });
    expect(modelSelect.value).toBe("gpt-5.4");

    // Click Refresh -> catalog updates with ["gpt-5.4", "gpt-5.5"]; selection MUST remain "gpt-5.4"
    fireEvent.click(screen.getByRole("button", { name: /^Refresh$/i }));
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual(["", "gpt-5.4", "gpt-5.5"]);
    });
    expect(modelSelect.value).toBe("gpt-5.4");

    // Push a WebSocket observation that still includes gpt-5.4 -> selection remains "gpt-5.4"
    act(() => {
      pushObservation(
        FOUNDER_ID,
        makeModelOptionsResponse(
          FOUNDER_ID,
          [
            makeComputerCatalog({
              received_at: BASE_NOW + 25,
              observation: {
                version: 1,
                observed_at: BASE_NOW + 25,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    observed_at: BASE_NOW + 25,
                    models: ["gpt-5.4"],
                  }),
                ],
              },
            }),
          ],
          BASE_NOW + 30,
        ),
      );
    });
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual(["", "gpt-5.4"]);
    });
    expect(modelSelect.value).toBe("gpt-5.4");

    // Now push a stale catalog observation -> selection falls back to "" and Publish sends ""
    act(() => {
      pushObservation(
        FOUNDER_ID,
        makeModelOptionsResponse(
          FOUNDER_ID,
          [makeComputerCatalog({ stale: true })],
          BASE_NOW + 120,
        ),
      );
    });
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual([""]);
      expect(modelSelect.value).toBe("");
    });

    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => {
      expect(mutations.length).toBe(1);
    });
    expect(mutations[0].mutation).toEqual({
      kind: "preferences",
      body: { provider: "copilot", model: "" },
    });
  });

  it("loads the target agent catalog for agentPreferences and preserves existing agent.preferences selection into the form payload", async () => {
    const { modelQueries, mutations } = setupHarness({
      modelOptionsByAgent: (aid) =>
        makeModelOptionsResponse(aid, [
          makeComputerCatalog({
            binding_id: WORKER_ID,
            device_name: "Worker",
            generation: 1,
            observation: {
              version: 1,
              observed_at: BASE_NOW - 10,
              providers: [
                makeProviderObs({
                  provider: "antigravity",
                  authentication: "authenticated",
                  models: ["gemini-4-neon", "gemini-4-hydrogen"],
                }),
              ],
            },
          }),
        ]),
      editorRequest: {
        kind: "agentPreferences",
        target: WORKER_ID,
        revision: 3,
        initial: AGENTS_LIST[1],
      },
    });

    const modelSelect = (await screen.findByLabelText(/Authenticated Model Choice/i)) as HTMLSelectElement;
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual(["", "gemini-4-neon", "gemini-4-hydrogen"]);
      expect(modelSelect.value).toBe("gemini-4-neon");
    });
    expect(modelQueries).toEqual([WORKER_ID]);

    fireEvent.change(modelSelect, { target: { value: "gemini-4-hydrogen" } });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => {
      expect(mutations.length).toBe(1);
    });
    expect(mutations[0].mutation).toEqual({
      kind: "agentPreferences",
      target: WORKER_ID,
      revision: 3,
      body: { provider: "antigravity", model: "gemini-4-hydrogen" },
    });
  });

  it("targets the task assignee computer for taskProvider and taskCreate and forwards selected model into the form payload", async () => {
    const { modelQueries, mutations } = setupHarness({
      modelOptionsByAgent: (aid) => {
        if (aid === WORKER_ID) {
          return makeModelOptionsResponse(WORKER_ID, [
            makeComputerCatalog({
              binding_id: WORKER_ID,
              device_name: "Worker",
              generation: 1,
              observation: {
                version: 1,
                observed_at: BASE_NOW - 8,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    models: ["worker-copilot-model"],
                  }),
                ],
              },
            }),
          ]);
        }
        return makeModelOptionsResponse(FOUNDER_ID, [
          makeComputerCatalog({
            binding_id: FOUNDER_DEVICE_ID,
            generation: 2,
            observation: {
              version: 1,
              observed_at: BASE_NOW - 8,
              providers: [
                makeProviderObs({
                  provider: "copilot",
                  models: ["founder-copilot-model"],
                }),
              ],
            },
          }),
        ]);
      },
      editorRequest: {
        kind: "taskProvider",
        target: "task_123",
        revision: 4,
        initial: {
          id: "task_123",
          assignee_id: WORKER_ID,
          provider: "copilot",
          model: "",
        },
      },
    });

    const modelSelect = (await screen.findByLabelText(/Authenticated Model Choice/i)) as HTMLSelectElement;
    await waitFor(() => {
      expect(optionValues(modelSelect)).toEqual(["", "worker-copilot-model"]);
    });
    expect(modelQueries).toEqual([WORKER_ID]);
    expect(optionValues(modelSelect)).not.toContain("founder-copilot-model");

    fireEvent.change(modelSelect, { target: { value: "worker-copilot-model" } });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => {
      expect(mutations.length).toBe(1);
    });
    expect(mutations[0].mutation).toEqual({
      kind: "taskChange",
      target: "task_123",
      revision: 4,
      body: { provider: "copilot", model: "worker-copilot-model" },
    });

    // Now test taskCreate switching Assignee from Founder to Worker
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();

    const createHarness = setupHarness({
      modelOptionsByAgent: (aid) => {
        if (aid === WORKER_ID) {
          return makeModelOptionsResponse(WORKER_ID, [
            makeComputerCatalog({
              binding_id: WORKER_ID,
              device_name: "Worker",
              generation: 1,
              observation: {
                version: 1,
                observed_at: BASE_NOW - 8,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    models: ["worker-copilot-model"],
                  }),
                ],
              },
            }),
          ]);
        }
        return makeModelOptionsResponse(FOUNDER_ID, [
          makeComputerCatalog({
            binding_id: FOUNDER_DEVICE_ID,
            generation: 2,
            observation: {
              version: 1,
              observed_at: BASE_NOW - 8,
              providers: [
                makeProviderObs({
                  provider: "copilot",
                  models: ["founder-copilot-model"],
                }),
              ],
            },
          }),
        ]);
      },
      editorRequest: {
        kind: "taskCreate",
      },
    });

    const createModelSelect = (await screen.findByLabelText(/Authenticated Model Choice/i)) as HTMLSelectElement;
    await waitFor(() => {
      expect(optionValues(createModelSelect)).toEqual(["", "founder-copilot-model"]);
    });
    fireEvent.change(createModelSelect, { target: { value: "founder-copilot-model" } });
    expect(createModelSelect.value).toBe("founder-copilot-model");

    // Switch assignee to Worker -> clears Founder model and loads Worker catalog
    const assigneeSelect = screen.getByLabelText(/^Assignee$/i) as HTMLSelectElement;
    fireEvent.change(assigneeSelect, { target: { value: WORKER_ID } });
    await waitFor(() => {
      expect(optionValues(createModelSelect)).toEqual(["", "worker-copilot-model"]);
      expect(createModelSelect.value).toBe("");
    });

    fireEvent.change(createModelSelect, { target: { value: "worker-copilot-model" } });
    fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
    await waitFor(() => {
      expect(createHarness.mutations.length).toBe(1);
    });
    expect(createHarness.mutations[0].mutation.kind).toBe("taskCreate");
    expect(createHarness.mutations[0].mutation.body).toMatchObject({
      assignee_id: WORKER_ID,
      provider: "copilot",
      model: "worker-copilot-model",
    });
  });

  it("offers only session default and makes no modelOptions query for an unassigned taskProvider", async () => {
    const { modelQueries } = setupHarness({
      modelOptionsByAgent: (aid) =>
        makeModelOptionsResponse(aid, [makeComputerCatalog()]),
      editorRequest: {
        kind: "taskProvider",
        target: "task_unassigned",
        revision: 1,
        initial: {
          id: "task_unassigned",
          provider: "copilot",
          model: "",
        },
      },
    });

    const modelSelect = (await screen.findByLabelText(/Authenticated Model Choice/i)) as HTMLSelectElement;
    expect(optionValues(modelSelect)).toEqual([""]);
    expect(modelQueries).toEqual([]);
  });

  it("removes expired choices after 91 seconds without a new observation, prevents submitting expired models, and preserves a valid selection across a timely refresh", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T12:00:00Z"));

    const { mutations, pushObservation } = setupHarness({
      modelOptionsByAgent: (aid, callCount) => {
        if (callCount === 1) {
          // 10s old at load -> 80s remaining freshness window
          return makeModelOptionsResponse(
            aid,
            [
              makeComputerCatalog({
                received_at: BASE_NOW - 10,
                observation: {
                  version: 1,
                  observed_at: BASE_NOW - 10,
                  providers: [
                    makeProviderObs({
                      provider: "copilot",
                      observed_at: BASE_NOW - 10,
                      models: ["claude-sonnet-4.5", "gpt-5.4"],
                    }),
                  ],
                },
              }),
            ],
            BASE_NOW,
          );
        }
        // Timely manual refresh at t = +60s: fresh 5s-old observation -> 85s remaining
        return makeModelOptionsResponse(
          aid,
          [
            makeComputerCatalog({
              received_at: BASE_NOW + 55,
              observation: {
                version: 1,
                observed_at: BASE_NOW + 55,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    observed_at: BASE_NOW + 55,
                    models: ["claude-sonnet-4.5", "gpt-5.4"],
                  }),
                ],
              },
            }),
          ],
          BASE_NOW + 60,
        );
      },
      editorRequest: {
        kind: "localPreferences",
        initial: { provider: "copilot", model: "" },
      },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const modelSelect = screen.getByLabelText(/Authenticated Model Choice/i) as HTMLSelectElement;
    expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);

    fireEvent.change(modelSelect, { target: { value: "gpt-5.4" } });
    expect(modelSelect.value).toBe("gpt-5.4");

    // Advance 60s (total age 70s <= 90s): still eligible and selected
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);
    expect(modelSelect.value).toBe("gpt-5.4");

    // Timely manual Refresh extends the freshness window and preserves gpt-5.4
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Refresh$/i }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);
    expect(modelSelect.value).toBe("gpt-5.4");

    // Advance 50s more (110s total since open, 50s since refresh -> age 55s <= 90s): still valid
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50_000);
    });
    expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);
    expect(modelSelect.value).toBe("gpt-5.4");

    // Timely WebSocket observation also extends freshness and preserves gpt-5.4
    await act(async () => {
      pushObservation(
        FOUNDER_ID,
        makeModelOptionsResponse(
          FOUNDER_ID,
          [
            makeComputerCatalog({
              received_at: BASE_NOW + 110,
              observation: {
                version: 1,
                observed_at: BASE_NOW + 110,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    observed_at: BASE_NOW + 110,
                    models: ["claude-sonnet-4.5", "gpt-5.4"],
                  }),
                ],
              },
            }),
          ],
          BASE_NOW + 110,
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);
    expect(modelSelect.value).toBe("gpt-5.4");

    // Now advance 91s without a new observation: expired choices must be removed and selection cleared
    await act(async () => {
      await vi.advanceTimersByTimeAsync(91_000);
    });
    expect(optionValues(modelSelect)).toEqual([""]);
    expect(modelSelect.value).toBe("");
    expect(screen.getByText(/Reported catalog is stale/i)).toBeTruthy();

    // Publish must NOT send expired gpt-5.4; it submits the reconciled session default ""
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mutations).toHaveLength(1);
    expect(mutations[0].mutation).toEqual({
      kind: "preferences",
      body: { provider: "copilot", model: "" },
    });
  });

  it("rechecks catalog freshness on submission even if the clock jumps past expiry before the timer fires", async () => {
    vi.useFakeTimers();
    const startMs = new Date("2026-12-19T12:00:00Z").getTime();
    vi.setSystemTime(startMs);

    const { mutations } = setupHarness({
      modelOptionsByAgent: (aid) =>
        makeModelOptionsResponse(
          aid,
          [
            makeComputerCatalog({
              received_at: BASE_NOW,
              observation: {
                version: 1,
                observed_at: BASE_NOW,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    observed_at: BASE_NOW,
                    models: ["claude-sonnet-4.5", "gpt-5.4"],
                  }),
                ],
              },
            }),
          ],
          BASE_NOW,
        ),
      editorRequest: {
        kind: "localPreferences",
        initial: { provider: "copilot", model: "" },
      },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const modelSelect = screen.getByLabelText(/Authenticated Model Choice/i) as HTMLSelectElement;
    expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);

    fireEvent.change(modelSelect, { target: { value: "gpt-5.4" } });
    expect(modelSelect.value).toBe("gpt-5.4");

    // Jump wall clock by 91s without running pending expiration timers
    vi.setSystemTime(startMs + 91_000);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
      await vi.advanceTimersByTimeAsync(0);
    });

    // Submission must block the stale model, strip expired choices, and reset to session default
    expect(mutations).toHaveLength(0);
    expect(optionValues(modelSelect)).toEqual([""]);
    expect(modelSelect.value).toBe("");
    expect(screen.getByText(/no longer in a fresh authenticated catalog/i)).toBeTruthy();

    // Publishing again with Provider session default succeeds and sends ""
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mutations).toHaveLength(1);
    expect(mutations[0].mutation).toEqual({
      kind: "preferences",
      body: { provider: "copilot", model: "" },
    });
  });

  it("rejects selecting an expired model and strips expired choices if the clock jumps before timers fire", async () => {
    vi.useFakeTimers();
    const startMs = new Date("2026-12-19T12:00:00Z").getTime();
    vi.setSystemTime(startMs);

    setupHarness({
      modelOptionsByAgent: (aid) =>
        makeModelOptionsResponse(
          aid,
          [
            makeComputerCatalog({
              received_at: BASE_NOW,
              observation: {
                version: 1,
                observed_at: BASE_NOW,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    observed_at: BASE_NOW,
                    models: ["claude-sonnet-4.5", "gpt-5.4"],
                  }),
                ],
              },
            }),
          ],
          BASE_NOW,
        ),
      editorRequest: {
        kind: "localPreferences",
        initial: { provider: "copilot", model: "" },
      },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const modelSelect = screen.getByLabelText(/Authenticated Model Choice/i) as HTMLSelectElement;
    expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);

    // Jump wall clock by 91s without running pending timers, then attempt to select gpt-5.4
    vi.setSystemTime(startMs + 91_000);
    fireEvent.change(modelSelect, { target: { value: "gpt-5.4" } });

    expect(optionValues(modelSelect)).toEqual([""]);
    expect(modelSelect.value).toBe("");
    expect(screen.getByText(/Reported catalog is stale/i)).toBeTruthy();
  });

  it("submits the preserved model after a timely refresh past the initial 90s window and hides another provider whose observation already aged out", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T12:00:00Z"));

    const { mutations } = setupHarness({
      modelOptionsByAgent: (aid, callCount) => {
        if (callCount === 1) {
          return makeModelOptionsResponse(
            aid,
            [
              makeComputerCatalog({
                received_at: BASE_NOW - 10,
                observation: {
                  version: 1,
                  observed_at: BASE_NOW - 10,
                  providers: [
                    makeProviderObs({
                      provider: "copilot",
                      observed_at: BASE_NOW - 10,
                      models: ["claude-sonnet-4.5", "gpt-5.4"],
                    }),
                    makeProviderObs({
                      provider: "antigravity",
                      // Already 55s old at load -> expires after 35s
                      observed_at: BASE_NOW - 55,
                      models: ["gemini-4-neon"],
                    }),
                  ],
                },
              }),
            ],
            BASE_NOW,
          );
        }
        return makeModelOptionsResponse(
          aid,
          [
            makeComputerCatalog({
              received_at: BASE_NOW + 55,
              observation: {
                version: 1,
                observed_at: BASE_NOW + 55,
                providers: [
                  makeProviderObs({
                    provider: "copilot",
                    observed_at: BASE_NOW + 55,
                    models: ["gpt-5.4", "gpt-5.5"],
                  }),
                ],
              },
            }),
          ],
          BASE_NOW + 60,
        );
      },
      editorRequest: {
        kind: "localPreferences",
        initial: { provider: "copilot", model: "" },
      },
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const providerSelect = screen.getByLabelText(/^Provider$/i) as HTMLSelectElement;
    const modelSelect = screen.getByLabelText(/Authenticated Model Choice/i) as HTMLSelectElement;
    expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);

    // Advance 40s: copilot (age 50s) is still fresh, but antigravity (age 95s) already expired
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
    });
    fireEvent.change(providerSelect, { target: { value: "antigravity" } });
    expect(optionValues(modelSelect)).toEqual([""]);
    expect(modelSelect.value).toBe("");

    // Switch back to copilot, select gpt-5.4, then refresh at t = 60s
    fireEvent.change(providerSelect, { target: { value: "copilot" } });
    expect(optionValues(modelSelect)).toEqual(["", "claude-sonnet-4.5", "gpt-5.4"]);
    fireEvent.change(modelSelect, { target: { value: "gpt-5.4" } });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Refresh$/i }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(optionValues(modelSelect)).toEqual(["", "gpt-5.4", "gpt-5.5"]);
    expect(modelSelect.value).toBe("gpt-5.4");

    // Advance 50s (t = 110s total > original 90s window, but only 50s since refresh -> age 55s <= 90s)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50_000);
    });
    expect(modelSelect.value).toBe("gpt-5.4");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^Publish$/i }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mutations).toHaveLength(1);
    expect(mutations[0].mutation).toEqual({
      kind: "preferences",
      body: { provider: "copilot", model: "gpt-5.4" },
    });
  });
});
