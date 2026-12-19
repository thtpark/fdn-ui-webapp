// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  computeCatalogHealthAge,
  modelCatalogHint,
  PROVIDER_CATALOG_FRESH_SECONDS,
  reconcileSelectedModel,
  resolveEditorModelCatalogTarget,
  resolveEligibleModelOptions,
  type ModelCatalogTarget,
} from "../shared/modelCatalog";
import type { ConnectionSnapshot, JSONObject } from "../shared/types";

const BASE_NOW = 1_797_600_000;

function makeProvider(overrides: Partial<JSONObject> = {}): JSONObject {
  return {
    provider: "copilot",
    version: "1.0.128",
    authentication: "authenticated",
    observed_at: BASE_NOW - 10,
    models: ["claude-sonnet-4.5", "gpt-5.4"],
    ...overrides,
  };
}

function makeComputer(overrides: Partial<JSONObject> = {}): JSONObject {
  return {
    binding_id: "agent_worker_1",
    device_name: "Worker-1",
    generation: 2,
    received_at: BASE_NOW - 10,
    stale: false,
    observation: {
      version: 1,
      observed_at: BASE_NOW - 10,
      providers: [makeProvider()],
    },
    ...overrides,
  };
}

function makeCatalog(overrides: Partial<JSONObject> = {}): JSONObject {
  return {
    agent_id: "agent_worker_1",
    server_observed_at: BASE_NOW,
    computers: [makeComputer()],
    ...overrides,
  };
}

describe("modelCatalog resolution", () => {
  const workerTarget: ModelCatalogTarget = {
    agentId: "agent_worker_1",
    bindingId: "agent_worker_1",
    generation: 2,
  };

  it("extracts deduplicated eligible models from a fresh authenticated observation.providers entry", () => {
    const catalog = makeCatalog({
      computers: [
        makeComputer({
          observation: {
            version: 1,
            observed_at: BASE_NOW - 15,
            providers: [
              makeProvider({
                provider: "antigravity",
                authentication: "authenticated",
                observed_at: BASE_NOW - 15,
                models: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-neon", ""],
              }),
              makeProvider({
                provider: "copilot",
                authentication: "authenticated",
                observed_at: BASE_NOW - 15,
                models: ["claude-sonnet-4.5"],
              }),
            ],
          },
        }),
      ],
    });

    const ag = resolveEligibleModelOptions(catalog, workerTarget, "antigravity");
    expect(ag.status).toBe("eligible");
    expect(ag.models).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(ag.matchedComputer?.bindingId).toBe("agent_worker_1");
    expect(ag.matchedComputer?.generation).toBe(2);

    const cp = resolveEligibleModelOptions(catalog, workerTarget, "copilot");
    expect(cp.status).toBe("eligible");
    expect(cp.models).toEqual(["claude-sonnet-4.5"]);
  });

  it("accepts boundary freshness at exactly 90 seconds and rejects 91 seconds", () => {
    const exactBoundary = makeCatalog({
      server_observed_at: BASE_NOW,
      computers: [
        makeComputer({
          received_at: BASE_NOW - PROVIDER_CATALOG_FRESH_SECONDS,
          stale: false,
          observation: {
            version: 1,
            observed_at: BASE_NOW - PROVIDER_CATALOG_FRESH_SECONDS,
            providers: [
              makeProvider({
                observed_at: BASE_NOW - PROVIDER_CATALOG_FRESH_SECONDS,
                models: ["boundary-model"],
              }),
            ],
          },
        }),
      ],
    });
    expect(resolveEligibleModelOptions(exactBoundary, workerTarget, "copilot")).toMatchObject({
      status: "eligible",
      models: ["boundary-model"],
    });

    const expiredReceipt = makeCatalog({
      server_observed_at: BASE_NOW,
      computers: [
        makeComputer({
          received_at: BASE_NOW - (PROVIDER_CATALOG_FRESH_SECONDS + 1),
          stale: false,
        }),
      ],
    });
    expect(resolveEligibleModelOptions(expiredReceipt, workerTarget, "copilot")).toEqual({
      models: [],
      status: "stale",
    });
  });

  it("rejects stale catalogs via explicit stale flag, future receipt, or provider HealthAge > 90s", () => {
    const flaggedStale = makeCatalog({
      computers: [makeComputer({ stale: true })],
    });
    expect(resolveEligibleModelOptions(flaggedStale, workerTarget, "copilot")).toEqual({
      models: [],
      status: "stale",
    });

    const missingStaleFlag = makeCatalog({
      computers: [
        (() => {
          const c = makeComputer();
          delete c.stale;
          return c;
        })(),
      ],
    });
    expect(resolveEligibleModelOptions(missingStaleFlag, workerTarget, "copilot")).toEqual({
      models: [],
      status: "stale",
    });

    const futureReceipt = makeCatalog({
      server_observed_at: BASE_NOW,
      computers: [makeComputer({ received_at: BASE_NOW + 5, stale: false })],
    });
    expect(resolveEligibleModelOptions(futureReceipt, workerTarget, "copilot")).toEqual({
      models: [],
      status: "stale",
    });

    // Receipt age 50s + provider lag 41s = 91s > 90s
    const staleProviderAge = makeCatalog({
      server_observed_at: BASE_NOW,
      computers: [
        makeComputer({
          received_at: BASE_NOW - 50,
          stale: false,
          observation: {
            version: 1,
            observed_at: BASE_NOW - 50,
            providers: [
              makeProvider({
                observed_at: BASE_NOW - 91,
                models: ["stale-provider-model"],
              }),
            ],
          },
        }),
      ],
    });
    expect(computeCatalogHealthAge(BASE_NOW - 50, BASE_NOW - 91, BASE_NOW - 50, BASE_NOW)).toBe(91);
    expect(resolveEligibleModelOptions(staleProviderAge, workerTarget, "copilot")).toEqual({
      models: [],
      status: "stale",
    });
  });

  it("accounts for local elapsed time since loadedAtMs and computes exact expiresAtMs", () => {
    const loadedAtMs = 1_700_000_000_000;

    // 10s old at load -> 80s remaining fresh window
    const tenSecondsOld = makeCatalog({
      server_observed_at: BASE_NOW,
      computers: [
        makeComputer({
          received_at: BASE_NOW - 10,
          observation: {
            version: 1,
            observed_at: BASE_NOW - 10,
            providers: [makeProvider({ observed_at: BASE_NOW - 10 })],
          },
        }),
      ],
    });

    const atLoad = resolveEligibleModelOptions(tenSecondsOld, workerTarget, "copilot", {
      loadedAtMs,
      nowMs: loadedAtMs,
    });
    expect(atLoad).toMatchObject({
      status: "eligible",
      models: ["claude-sonnet-4.5", "gpt-5.4"],
      expiresAtMs: loadedAtMs + 80_000,
    });

    // At exactly 80s elapsed (total age 90s), still eligible
    expect(
      resolveEligibleModelOptions(tenSecondsOld, workerTarget, "copilot", {
        loadedAtMs,
        nowMs: loadedAtMs + 80_000,
      }),
    ).toMatchObject({
      status: "eligible",
      models: ["claude-sonnet-4.5", "gpt-5.4"],
    });

    // At 80.001s elapsed (total age > 90s) and at 91s elapsed, expired -> stale
    expect(
      resolveEligibleModelOptions(tenSecondsOld, workerTarget, "copilot", {
        loadedAtMs,
        nowMs: loadedAtMs + 80_001,
      }),
    ).toEqual({ models: [], status: "stale" });

    expect(
      resolveEligibleModelOptions(tenSecondsOld, workerTarget, "copilot", {
        loadedAtMs,
        nowMs: loadedAtMs + 91_000,
      }),
    ).toEqual({ models: [], status: "stale" });

    // Provider lag (20s) + receipt age (10s) = 30s initial age -> expires at +60s
    const laggedProvider = makeCatalog({
      server_observed_at: BASE_NOW,
      computers: [
        makeComputer({
          received_at: BASE_NOW - 10,
          observation: {
            version: 1,
            observed_at: BASE_NOW - 10,
            providers: [makeProvider({ observed_at: BASE_NOW - 30 })],
          },
        }),
      ],
    });
    expect(
      resolveEligibleModelOptions(laggedProvider, workerTarget, "copilot", {
        loadedAtMs,
        nowMs: loadedAtMs + 60_000,
      }),
    ).toMatchObject({
      status: "eligible",
      expiresAtMs: loadedAtMs + 60_000,
    });
    expect(
      resolveEligibleModelOptions(laggedProvider, workerTarget, "copilot", {
        loadedAtMs,
        nowMs: loadedAtMs + 60_001,
      }),
    ).toEqual({ models: [], status: "stale" });

    // Backward local clock skew clamps elapsed to 0 (cannot rejuvenate stale catalogs)
    expect(
      resolveEligibleModelOptions(tenSecondsOld, workerTarget, "copilot", {
        loadedAtMs,
        nowMs: loadedAtMs - 5_000,
      }),
    ).toMatchObject({ status: "eligible", expiresAtMs: loadedAtMs + 80_000 });

    const alreadyStale = makeCatalog({
      server_observed_at: BASE_NOW,
      computers: [makeComputer({ received_at: BASE_NOW - 91 })],
    });
    expect(
      resolveEligibleModelOptions(alreadyStale, workerTarget, "copilot", {
        loadedAtMs,
        nowMs: loadedAtMs - 60_000,
      }),
    ).toEqual({ models: [], status: "stale" });

    // Invalid load anchor or nowMs fails closed to stale
    expect(
      resolveEligibleModelOptions(tenSecondsOld, workerTarget, "copilot", {
        loadedAtMs: 0,
        nowMs: loadedAtMs,
      }),
    ).toEqual({ models: [], status: "stale" });
    expect(
      resolveEligibleModelOptions(tenSecondsOld, workerTarget, "copilot", {
        loadedAtMs,
        nowMs: Number.NaN,
      }),
    ).toEqual({ models: [], status: "stale" });
  });

  it("rejects unverified, signed-out, and problem-bearing provider catalogs even if models are present", () => {
    for (const auth of [
      "credentials-present-unverified",
      "unknown",
      "signed-in",
      "login-required",
      "sign-in-required",
      "credentials-rejected",
      "",
    ]) {
      const catalog = makeCatalog({
        computers: [
          makeComputer({
            observation: {
              version: 1,
              observed_at: BASE_NOW - 5,
              providers: [
                makeProvider({
                  authentication: auth,
                  observed_at: BASE_NOW - 5,
                  models: ["should-never-appear"],
                }),
              ],
            },
          }),
        ],
      });
      const res = resolveEligibleModelOptions(catalog, workerTarget, "copilot");
      expect(res).toEqual({ models: [], status: "unauthenticated" });
    }

    const withProblemCode = makeCatalog({
      computers: [
        makeComputer({
          observation: {
            version: 1,
            observed_at: BASE_NOW - 5,
            providers: [
              makeProvider({
                problem_code: "prerequisite",
                models: ["should-never-appear"],
              }),
            ],
          },
        }),
      ],
    });
    expect(resolveEligibleModelOptions(withProblemCode, workerTarget, "copilot")).toEqual({
      models: [],
      status: "provider-problem",
    });

    const withModelProblem = makeCatalog({
      computers: [
        makeComputer({
          observation: {
            version: 1,
            observed_at: BASE_NOW - 5,
            providers: [
              makeProvider({
                model_problem: "unavailable",
                models: ["should-never-appear"],
              }),
            ],
          },
        }),
      ],
    });
    expect(resolveEligibleModelOptions(withModelProblem, workerTarget, "copilot")).toEqual({
      models: [],
      status: "model-problem",
    });
  });

  it("rejects different-computer catalogs by agent_id, binding_id, and generation, and isolates multi-device Founder computers", () => {
    // Wrong top-level agent_id
    const wrongAgent = makeCatalog({ agent_id: "agent_other" });
    expect(resolveEligibleModelOptions(wrongAgent, workerTarget, "copilot")).toEqual({
      models: [],
      status: "different-computer",
    });

    // Wrong binding_id
    const wrongBinding = makeCatalog({
      computers: [makeComputer({ binding_id: "agent_other" })],
    });
    expect(resolveEligibleModelOptions(wrongBinding, workerTarget, "copilot")).toEqual({
      models: [],
      status: "different-computer",
    });

    // Wrong generation when connected computer generation is known
    const wrongGeneration = makeCatalog({
      computers: [makeComputer({ generation: 1 })],
    });
    expect(resolveEligibleModelOptions(wrongGeneration, workerTarget, "copilot")).toEqual({
      models: [],
      status: "different-computer",
    });

    // Multi-device Founder: select only the exact connected device
    const founderDeviceTarget: ModelCatalogTarget = {
      agentId: "agent_founder",
      bindingId: "device_laptop_2",
      generation: 3,
    };
    const multiDeviceCatalog = makeCatalog({
      agent_id: "agent_founder",
      computers: [
        makeComputer({
          binding_id: "agent_founder",
          device_name: "Primary Desktop",
          generation: 1,
          observation: {
            version: 1,
            observed_at: BASE_NOW - 5,
            providers: [makeProvider({ models: ["desktop-only-model"] })],
          },
        }),
        makeComputer({
          binding_id: "device_laptop_2",
          device_name: "Laptop",
          generation: 3,
          observation: {
            version: 1,
            observed_at: BASE_NOW - 5,
            providers: [makeProvider({ models: ["laptop-model"] })],
          },
        }),
      ],
    });
    expect(resolveEligibleModelOptions(multiDeviceCatalog, founderDeviceTarget, "copilot")).toMatchObject({
      status: "eligible",
      models: ["laptop-model"],
      matchedComputer: { bindingId: "device_laptop_2", generation: 3 },
    });

    // If the intended device is stale, never fall back to another fresh device
    const intendedDeviceStale = makeCatalog({
      agent_id: "agent_founder",
      computers: [
        makeComputer({
          binding_id: "agent_founder",
          generation: 1,
          stale: false,
          observation: {
            version: 1,
            observed_at: BASE_NOW - 5,
            providers: [makeProvider({ models: ["desktop-only-model"] })],
          },
        }),
        makeComputer({
          binding_id: "device_laptop_2",
          generation: 3,
          stale: true,
          observation: {
            version: 1,
            observed_at: BASE_NOW - 5,
            providers: [makeProvider({ models: ["laptop-model"] })],
          },
        }),
      ],
    });
    expect(resolveEligibleModelOptions(intendedDeviceStale, founderDeviceTarget, "copilot")).toEqual({
      models: [],
      status: "stale",
    });
  });

  it("ignores legacy wrong-level top-level computer.providers arrays", () => {
    const legacyShape = {
      agent_id: "agent_worker_1",
      server_observed_at: BASE_NOW,
      computers: [
        {
          binding_id: "agent_worker_1",
          generation: 2,
          received_at: BASE_NOW - 5,
          stale: false,
          providers: [
            { id: "copilot", authenticated: true, fresh: true, models: ["legacy-model"] },
          ],
        },
      ],
    };
    expect(resolveEligibleModelOptions(legacyShape, workerTarget, "copilot")).toEqual({
      models: [],
      status: "missing-catalog",
    });
  });

  it("resolves editor catalog targets for localPreferences, agentPreferences, taskCreate, and taskProvider", () => {
    const snapshot: Pick<ConnectionSnapshot, "actor" | "binding"> = {
      actor: {
        raw: {},
        id: "agent_founder",
        name: "Founder",
        mode: "manual",
        revision: 1,
        founder: true,
        active: true,
      },
      binding: {
        instance_id: "inst_1",
        agent_id: "agent_founder",
        device_id: "device_founder_mac",
        generation: 4,
      },
    };

    expect(
      resolveEditorModelCatalogTarget({
        kind: "localPreferences",
        snapshot,
      }),
    ).toEqual({
      agentId: "agent_founder",
      bindingId: "device_founder_mac",
      generation: 4,
    });

    expect(
      resolveEditorModelCatalogTarget({
        kind: "agentPreferences",
        requestTarget: "agent_worker_1",
        snapshot,
      }),
    ).toEqual({
      agentId: "agent_worker_1",
      bindingId: "agent_worker_1",
    });

    expect(
      resolveEditorModelCatalogTarget({
        kind: "agentPreferences",
        requestTarget: "agent_founder",
        snapshot,
      }),
    ).toEqual({
      agentId: "agent_founder",
      bindingId: "device_founder_mac",
      generation: 4,
    });

    expect(
      resolveEditorModelCatalogTarget({
        kind: "taskCreate",
        assigneeId: "agent_worker_2",
        snapshot,
      }),
    ).toEqual({
      agentId: "agent_worker_2",
      bindingId: "agent_worker_2",
    });

    expect(
      resolveEditorModelCatalogTarget({
        kind: "taskCreate",
        assigneeId: "",
        snapshot,
      }),
    ).toBeNull();

    expect(
      resolveEditorModelCatalogTarget({
        kind: "taskProvider",
        initialAssigneeId: "agent_worker_3",
        snapshot,
      }),
    ).toEqual({
      agentId: "agent_worker_3",
      bindingId: "agent_worker_3",
    });

    // Unassigned task must not fall back to Founder's computer catalog
    expect(
      resolveEditorModelCatalogTarget({
        kind: "taskProvider",
        initialAssigneeId: undefined,
        snapshot,
      }),
    ).toBeNull();

    expect(
      resolveEditorModelCatalogTarget({
        kind: "signInRequest",
        requestTarget: "agent_worker_1",
        snapshot,
      }),
    ).toBeNull();
  });

  it("reconciles selected model cleanly on refresh and provides concise hints", () => {
    expect(reconcileSelectedModel("gpt-5.4", ["claude-sonnet-4.5", "gpt-5.4"])).toBe("gpt-5.4");
    expect(reconcileSelectedModel("gpt-5.4", ["claude-sonnet-4.5"])).toBe("");
    expect(reconcileSelectedModel("", ["claude-sonnet-4.5"])).toBe("");

    expect(modelCatalogHint({ loading: false, status: "eligible" })).toBeNull();
    expect(modelCatalogHint({ loading: true, status: "missing-catalog" })).toContain("Checking");
    expect(modelCatalogHint({ loading: false, status: "stale" })).toContain("stale");
    expect(modelCatalogHint({ loading: false, status: "unauthenticated" })).toContain("authenticated");
    expect(modelCatalogHint({ loading: false, status: "different-computer" })).toContain("computer");
  });
});
