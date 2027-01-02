// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import type { AgentCLIAdapter } from "../server/cliClient";
import { PrivateStore } from "../server/privateStore";
import type {
  CLIResponse,
  ConnectionSettings,
  DiagnosticsSnapshotRecord,
  IdentityBinding,
  JSONObject,
  Mutation,
  ObservationEvent,
  ReadQuery,
} from "../shared/types";

const FOUNDER_ID = "agent_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OBSERVER_ID = "agent_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DELEGATE_ID = "agent_cccccccccccccccccccccccccccccccc";
const WORKER_A_ID = "agent_dddddddddddddddddddddddddddddddd";
const WORKER_B_ID = "agent_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

interface SyntheticIdentityProfile {
  configPath: string;
  binding: IdentityBinding;
  actor: {
    id: string;
    name: string;
    mode: "ai" | "manual";
    revision: number;
    founder: boolean;
    active: boolean;
  };
  diagnosticsByAgent: Record<string, JSONObject>;
  onDiagnosticsQuery?: (agentId: string) => Promise<void> | void;
}

class SyntheticDiagnosticsAdapter implements AgentCLIAdapter {
  private listeners = new Set<(event: ObservationEvent) => void>();

  constructor(private readonly profile: SyntheticIdentityProfile) {}

  public async query(q: ReadQuery): Promise<CLIResponse> {
    switch (q.kind) {
      case "version":
        return { data: { api_version: 2, schema_version: 2, version: "0.4.32" }, warnings: [] };
      case "help":
        return { data: { commands: ["agent", "status", "task"] }, warnings: [] };
      case "identity":
        return { data: this.profile.binding as unknown as JSONObject, warnings: [] };
      case "status":
        return {
          data: {
            agent: {
              ...this.profile.actor,
              banned: false,
            },
          },
          warnings: [],
        };
      case "diagnostics": {
        const targetId = q.id ?? "";
        if (this.profile.onDiagnosticsQuery) {
          await this.profile.onDiagnosticsQuery(targetId);
        }
        const snap = this.profile.diagnosticsByAgent[targetId];
        if (!snap) {
          throw {
            code: "permission-denied",
            message: `Diagnostics unavailable for ${targetId}.`,
            retryable: false,
          };
        }
        return { data: snap, warnings: [] };
      }
      default:
        return { data: { items: [] }, warnings: [] };
    }
  }

  public async mutate(_mutation: Mutation, _operationId: string): Promise<CLIResponse> {
    throw { code: "permission-denied", message: "Mutations unused in test.", retryable: false };
  }

  public async setSubscriptions(_queries: ReadQuery[]): Promise<void> {}

  public onObservation(listener: (event: ObservationEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public async close(): Promise<void> {
    this.listeners.clear();
  }
}

describe("PrivateStore & /api/diagnostics-cache binding isolation", () => {
  const tempRoots: string[] = [];
  const servers: FoundationLocalServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop()!;
      await srv.stop();
    }
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempStoreRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-diag-privacy-"));
    tempRoots.push(dir);
    return dir;
  }

  it("scopes PrivateStore diagnostic cache reads strictly to matching valid bindings and rejects legacy unscoped files", () => {
    const root = makeTempStoreRoot();
    const store = new PrivateStore({ root, preview: false });

    const bindingA: IdentityBinding = {
      instance_id: "inst_alpha",
      agent_id: FOUNDER_ID,
      device_id: "dev_alpha_1",
      generation: 1,
    };
    const bindingDifferentInstance: IdentityBinding = {
      ...bindingA,
      instance_id: "inst_beta",
    };
    const bindingDifferentAgent: IdentityBinding = {
      ...bindingA,
      agent_id: OBSERVER_ID,
    };
    const bindingDifferentDevice: IdentityBinding = {
      ...bindingA,
      device_id: "dev_alpha_2",
    };
    const bindingDifferentGeneration: IdentityBinding = {
      ...bindingA,
      generation: 2,
    };

    store.saveDiagnosticsSnapshot(bindingA, WORKER_A_ID, {
      agent_name: "SimWorkerA",
      state: "degraded",
      reason: "SYNTHETIC_ALPHA_SNAPSHOT_ONLY",
    });

    // Plant legacy unscoped, partial, and malformed files directly on disk
    const diagDir = path.join(root, "diagnostics");
    fs.writeFileSync(
      path.join(diagDir, "diag_legacy_unscoped.json"),
      JSON.stringify({
        agent_id: WORKER_B_ID,
        saved_at: 1798000100,
        snapshot: { reason: "LEGACY_UNSCOPED_SHOULD_NOT_LEAK" },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(diagDir, "diag_partial_binding.json"),
      JSON.stringify({
        agent_id: WORKER_B_ID,
        saved_at: 1798000101,
        binding: {
          instance_id: "inst_alpha",
          agent_id: FOUNDER_ID,
          device_id: "",
          generation: 1,
        },
        snapshot: { reason: "PARTIAL_BINDING_SHOULD_NOT_LEAK" },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(diagDir, "diag_bad_gen.json"),
      JSON.stringify({
        agent_id: WORKER_B_ID,
        saved_at: 1798000102,
        binding: {
          instance_id: "inst_alpha",
          agent_id: FOUNDER_ID,
          device_id: "dev_alpha_1",
          generation: 0,
        },
        snapshot: { reason: "BAD_GEN_SHOULD_NOT_LEAK" },
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(diagDir, "diag_corrupt.json"), "{not-valid-json", "utf8");

    // Fail closed when binding is missing or invalid
    expect(store.listDiagnosticsSnapshots()).toEqual([]);
    expect(store.listDiagnosticsSnapshots(undefined)).toEqual([]);
    expect(
      store.listDiagnosticsSnapshots({
        instance_id: " ",
        agent_id: FOUNDER_ID,
        device_id: "dev_alpha_1",
        generation: 1,
      }),
    ).toEqual([]);
    expect(
      store.listDiagnosticsSnapshots({
        instance_id: "inst_alpha",
        agent_id: FOUNDER_ID,
        device_id: "dev_alpha_1",
        generation: 1.5,
      }),
    ).toEqual([]);

    // Foreign instance, agent, device, or generation receive nothing
    expect(store.listDiagnosticsSnapshots(bindingDifferentInstance)).toEqual([]);
    expect(store.listDiagnosticsSnapshots(bindingDifferentAgent)).toEqual([]);
    expect(store.listDiagnosticsSnapshots(bindingDifferentDevice)).toEqual([]);
    expect(store.listDiagnosticsSnapshots(bindingDifferentGeneration)).toEqual([]);

    // Matching binding sees only its own valid snapshot and none of the legacy/malformed entries
    const matching = store.listDiagnosticsSnapshots(bindingA);
    expect(matching).toHaveLength(1);
    expect(matching[0].agent_id).toBe(WORKER_A_ID);
    expect(matching[0].binding).toEqual(bindingA);
    expect(matching[0].snapshot).toEqual({
      agent_name: "SimWorkerA",
      state: "degraded",
      reason: "SYNTHETIC_ALPHA_SNAPSHOT_ONLY",
    });
  });

  it("redacts new snapshots on disk and projects legacy snapshots without trusting a mismatched target", () => {
    const root = makeTempStoreRoot();
    const store = new PrivateStore({ root, preview: false });
    const binding = { instance_id: "inst", agent_id: FOUNDER_ID, device_id: "dev", generation: 1 };
    const snapshot = {
      agent_id: WORKER_A_ID, health: { blocker: "controller-error", journal_id: "SECRET" },
      incident: { since: 100, journal: "SECRET" }, raw_reply: "SECRET",
    };
    store.saveDiagnosticsSnapshot(binding, WORKER_A_ID, snapshot);
    const dir = path.join(root, "diagnostics");
    const filename = path.join(dir, fs.readdirSync(dir)[0]);
    expect(fs.readFileSync(filename, "utf8")).not.toContain("SECRET");
    const legacy = { binding, agent_id: WORKER_A_ID, saved_at: 123, snapshot };
    fs.writeFileSync(filename, JSON.stringify(legacy));
    const visible = store.listDiagnosticsSnapshots(binding);
    expect(visible[0].snapshot).toMatchObject({ health: { blocker: "controller-error" }, incident: { since: 100 } });
    expect(JSON.stringify(visible)).not.toContain("SECRET");
    fs.writeFileSync(filename, JSON.stringify({ ...legacy, agent_id: WORKER_B_ID }));
    expect(store.listDiagnosticsSnapshots(binding)).toEqual([]);
  });

  it("hides cached diagnostics when disconnected or switched across instance, agent, device, generation, or preview, while preserving authorized reconnect history", async () => {
    const storeRoot = makeTempStoreRoot();

    const profiles: Record<string, SyntheticIdentityProfile> = {
      "/synthetic/founder-alpha-dev1-g1.json": {
        configPath: "/synthetic/founder-alpha-dev1-g1.json",
        binding: {
          instance_id: "inst_alpha",
          agent_id: FOUNDER_ID,
          device_id: "dev_founder_laptop_1",
          generation: 1,
        },
        actor: {
          id: FOUNDER_ID,
          name: "SimFounderAlpha",
          mode: "manual",
          revision: 1,
          founder: true,
          active: true,
        },
        diagnosticsByAgent: {
          [WORKER_A_ID]: {
            agent_id: WORKER_A_ID,
            agent_name: "SimWorkerAlpha",
            state: "degraded",
            reason: "SYNTHETIC_FOUNDER_ALPHA_PRIVATE_DIAG",
            health: { phase: "applying", journal_id: "SECRET_JOURNAL", reply: "SECRET_REPLY" },
            extra: { future: "SECRET_NEW_FIELD" },
          },
        },
      },
      "/synthetic/observer-alpha-dev1-g1.json": {
        configPath: "/synthetic/observer-alpha-dev1-g1.json",
        binding: {
          instance_id: "inst_alpha",
          agent_id: OBSERVER_ID,
          device_id: "dev_founder_laptop_1",
          generation: 1,
        },
        actor: {
          id: OBSERVER_ID,
          name: "SimObserverAlpha",
          mode: "manual",
          revision: 1,
          founder: false,
          active: true,
        },
        diagnosticsByAgent: {},
      },
      "/synthetic/founder-beta-dev1-g1.json": {
        configPath: "/synthetic/founder-beta-dev1-g1.json",
        binding: {
          instance_id: "inst_beta",
          agent_id: FOUNDER_ID,
          device_id: "dev_founder_laptop_1",
          generation: 1,
        },
        actor: {
          id: FOUNDER_ID,
          name: "SimFounderBeta",
          mode: "manual",
          revision: 1,
          founder: true,
          active: true,
        },
        diagnosticsByAgent: {},
      },
      "/synthetic/founder-alpha-dev2-g1.json": {
        configPath: "/synthetic/founder-alpha-dev2-g1.json",
        binding: {
          instance_id: "inst_alpha",
          agent_id: FOUNDER_ID,
          device_id: "dev_founder_desktop_2",
          generation: 1,
        },
        actor: {
          id: FOUNDER_ID,
          name: "SimFounderAlpha",
          mode: "manual",
          revision: 1,
          founder: true,
          active: true,
        },
        diagnosticsByAgent: {},
      },
      "/synthetic/founder-alpha-dev1-g2.json": {
        configPath: "/synthetic/founder-alpha-dev1-g2.json",
        binding: {
          instance_id: "inst_alpha",
          agent_id: FOUNDER_ID,
          device_id: "dev_founder_laptop_1",
          generation: 2,
        },
        actor: {
          id: FOUNDER_ID,
          name: "SimFounderAlpha",
          mode: "manual",
          revision: 1,
          founder: true,
          active: true,
        },
        diagnosticsByAgent: {},
      },
      "/synthetic/delegate-alpha-dev3-g1.json": {
        configPath: "/synthetic/delegate-alpha-dev3-g1.json",
        binding: {
          instance_id: "inst_alpha",
          agent_id: DELEGATE_ID,
          device_id: "dev_delegate_3",
          generation: 1,
        },
        actor: {
          id: DELEGATE_ID,
          name: "SimDelegateAlpha",
          mode: "manual",
          revision: 1,
          founder: false,
          active: true,
        },
        diagnosticsByAgent: {
          [WORKER_B_ID]: {
            agent_id: WORKER_B_ID,
            agent_name: "SimWorkerBeta",
            state: "healthy",
            reason: "SYNTHETIC_DELEGATE_OWN_DIAG",
          },
        },
      },
    };

    const server = new FoundationLocalServer({
      port: 0,
      storeRoot,
      createCliAdapter: (settings: ConnectionSettings) => {
        const profile = profiles[settings.configuration];
        if (!profile) {
          throw new Error(`Unknown synthetic profile: ${settings.configuration}`);
        }
        return new SyntheticDiagnosticsAdapter(profile);
      },
    });
    servers.push(server);
    const { url: baseUrl } = await server.start();

    const getCache = async () => {
      const res = await fetch(`${baseUrl}/api/diagnostics-cache`);
      const text = await res.text();
      return {
        status: res.status,
        text,
        json: JSON.parse(text) as { ok: boolean; items: DiagnosticsSnapshotRecord[] },
      };
    };

    const post = async <T>(route: string, body?: unknown): Promise<{ status: number; json: T }> => {
      const res = await fetch(`${baseUrl}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: (await res.json()) as T };
    };

    const connectProfile = async (configKey: string) => {
      const res = await post<{ ok: boolean }>("/api/connect", {
        preview: false,
        settings: { executable: "/usr/local/bin/agent-cli", configuration: configKey },
      });
      expect(res.status).toBe(200);
      expect(res.json.ok).toBe(true);
    };

    // 1. Disconnected initially -> empty
    const initialCache = await getCache();
    expect(initialCache.status).toBe(200);
    expect(initialCache.json).toEqual({ ok: true, items: [] });

    // 2. Connect as Founder Alpha (dev1, gen 1) and fetch synthetic diagnostics for Worker A
    await connectProfile("/synthetic/founder-alpha-dev1-g1.json");
    const diagRead = await post<{ ok: boolean }>("/api/query", {
      kind: "diagnostics",
      id: WORKER_A_ID,
    });
    expect(diagRead.status).toBe(200);
    expect(diagRead.json.ok).toBe(true);
    expect(JSON.stringify(diagRead.json)).not.toContain("SECRET_");

    const founderCache = await getCache();
    expect(founderCache.status).toBe(200);
    expect(founderCache.json.items).toHaveLength(1);
    expect(founderCache.json.items[0].agent_id).toBe(WORKER_A_ID);
    expect(founderCache.json.items[0].snapshot).toMatchObject({ health: { phase: "applying" } });
    expect(JSON.stringify(founderCache.json)).not.toContain("SECRET_");
    expect(founderCache.json.items[0].binding).toEqual({
      instance_id: "inst_alpha",
      agent_id: FOUNDER_ID,
      device_id: "dev_founder_laptop_1",
      generation: 1,
    });

    // 3. Disconnect -> zero snapshots and zero identity metadata leaked
    const disc = await post<{ ok: boolean }>("/api/disconnect");
    expect(disc.status).toBe(200);
    const disconnectedCache = await getCache();
    expect(disconnectedCache.status).toBe(200);
    expect(disconnectedCache.json).toEqual({ ok: true, items: [] });
    expect(disconnectedCache.text).not.toContain("SYNTHETIC_FOUNDER_ALPHA_PRIVATE_DIAG");
    expect(disconnectedCache.text).not.toContain("inst_alpha");
    expect(disconnectedCache.text).not.toContain(FOUNDER_ID);
    expect(disconnectedCache.text).not.toContain("dev_founder_laptop_1");
    expect(disconnectedCache.text).not.toContain(WORKER_A_ID);

    // 4. Different agent binding -> empty, no foreign snapshot or metadata
    await connectProfile("/synthetic/observer-alpha-dev1-g1.json");
    const observerCache = await getCache();
    expect(observerCache.status).toBe(200);
    expect(observerCache.json).toEqual({ ok: true, items: [] });
    expect(observerCache.text).not.toContain("SYNTHETIC_FOUNDER_ALPHA_PRIVATE_DIAG");
    expect(observerCache.text).not.toContain(FOUNDER_ID);

    // 5. Different instance binding -> empty, no foreign snapshot or metadata
    await connectProfile("/synthetic/founder-beta-dev1-g1.json");
    const betaCache = await getCache();
    expect(betaCache.status).toBe(200);
    expect(betaCache.json).toEqual({ ok: true, items: [] });
    expect(betaCache.text).not.toContain("inst_alpha");
    expect(betaCache.text).not.toContain("SYNTHETIC_FOUNDER_ALPHA_PRIVATE_DIAG");

    // 6. Different device binding -> empty, no foreign snapshot or metadata
    await connectProfile("/synthetic/founder-alpha-dev2-g1.json");
    const dev2Cache = await getCache();
    expect(dev2Cache.status).toBe(200);
    expect(dev2Cache.json).toEqual({ ok: true, items: [] });
    expect(dev2Cache.text).not.toContain("dev_founder_laptop_1");
    expect(dev2Cache.text).not.toContain("SYNTHETIC_FOUNDER_ALPHA_PRIVATE_DIAG");

    // 7. Different generation binding -> empty, no foreign snapshot or metadata
    await connectProfile("/synthetic/founder-alpha-dev1-g2.json");
    const gen2Cache = await getCache();
    expect(gen2Cache.status).toBe(200);
    expect(gen2Cache.json).toEqual({ ok: true, items: [] });
    expect(gen2Cache.text).not.toContain("SYNTHETIC_FOUNDER_ALPHA_PRIVATE_DIAG");

    // 8. Preview mode -> isolated from live diagnostic snapshots
    const prevRes = await post<{ ok: boolean }>("/api/connect", { preview: true });
    expect(prevRes.status).toBe(200);
    const previewCache = await getCache();
    expect(previewCache.status).toBe(200);
    expect(previewCache.json).toEqual({ ok: true, items: [] });
    expect(previewCache.text).not.toContain("SYNTHETIC_FOUNDER_ALPHA_PRIVATE_DIAG");

    // 9. Another actor saves its own snapshot -> sees ONLY its own snapshot
    await connectProfile("/synthetic/delegate-alpha-dev3-g1.json");
    const delDiag = await post<{ ok: boolean }>("/api/query", {
      kind: "diagnostics",
      id: WORKER_B_ID,
    });
    expect(delDiag.status).toBe(200);
    const delegateCache = await getCache();
    expect(delegateCache.status).toBe(200);
    expect(delegateCache.json.items).toHaveLength(1);
    expect(delegateCache.json.items[0].agent_id).toBe(WORKER_B_ID);
    expect(delegateCache.json.items[0].binding.agent_id).toBe(DELEGATE_ID);
    expect(delegateCache.text).not.toContain("SYNTHETIC_FOUNDER_ALPHA_PRIVATE_DIAG");
    expect(delegateCache.text).not.toContain(FOUNDER_ID);
    expect(delegateCache.text).not.toContain("dev_founder_laptop_1");

    // 10. Matching authorized reconnect back to Founder Alpha -> preserves own history and excludes Delegate's data
    await connectProfile("/synthetic/founder-alpha-dev1-g1.json");
    const reconnectedCache = await getCache();
    expect(reconnectedCache.status).toBe(200);
    expect(reconnectedCache.json.items).toHaveLength(1);
    expect(reconnectedCache.json.items[0].agent_id).toBe(WORKER_A_ID);
    expect(reconnectedCache.json.items[0].binding).toEqual({
      instance_id: "inst_alpha",
      agent_id: FOUNDER_ID,
      device_id: "dev_founder_laptop_1",
      generation: 1,
    });
    expect(reconnectedCache.text).toContain("SYNTHETIC_FOUNDER_ALPHA_PRIVATE_DIAG");
    expect(reconnectedCache.text).not.toContain("SYNTHETIC_DELEGATE_OWN_DIAG");
    expect(reconnectedCache.text).not.toContain(DELEGATE_ID);
    expect(reconnectedCache.text).not.toContain("dev_delegate_3");
  });

  it("drops in-flight diagnostics query results and skips caching if the connection switches mid-flight", async () => {
    const storeRoot = makeTempStoreRoot();
    let releaseDiag!: () => void;
    const diagHeld = new Promise<void>((resolve) => {
      releaseDiag = resolve;
    });
    let diagStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      diagStarted = resolve;
    });

    const profiles: Record<string, SyntheticIdentityProfile> = {
      "/synthetic/founder-slow.json": {
        configPath: "/synthetic/founder-slow.json",
        binding: {
          instance_id: "inst_alpha",
          agent_id: FOUNDER_ID,
          device_id: "dev_slow_1",
          generation: 1,
        },
        actor: {
          id: FOUNDER_ID,
          name: "SimFounderSlow",
          mode: "manual",
          revision: 1,
          founder: true,
          active: true,
        },
        diagnosticsByAgent: {
          [WORKER_A_ID]: {
            agent_id: WORKER_A_ID,
            agent_name: "SimWorkerSlow",
            reason: "LATE_DIAG_SHOULD_NOT_BE_DELIVERED_OR_CACHED",
          },
        },
        onDiagnosticsQuery: async () => {
          diagStarted();
          await diagHeld;
        },
      },
      "/synthetic/observer-fast.json": {
        configPath: "/synthetic/observer-fast.json",
        binding: {
          instance_id: "inst_alpha",
          agent_id: OBSERVER_ID,
          device_id: "dev_fast_2",
          generation: 1,
        },
        actor: {
          id: OBSERVER_ID,
          name: "SimObserverFast",
          mode: "manual",
          revision: 1,
          founder: false,
          active: true,
        },
        diagnosticsByAgent: {},
      },
    };

    const server = new FoundationLocalServer({
      port: 0,
      storeRoot,
      createCliAdapter: (settings) => new SyntheticDiagnosticsAdapter(profiles[settings.configuration]),
    });
    servers.push(server);
    const { url: baseUrl } = await server.start();

    await fetch(`${baseUrl}/api/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        preview: false,
        settings: { executable: "/usr/local/bin/agent-cli", configuration: "/synthetic/founder-slow.json" },
      }),
    });

    // Start slow diagnostics query while connected as Founder
    const inflightPromise = fetch(`${baseUrl}/api/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "diagnostics", id: WORKER_A_ID }),
    });
    await startedPromise;

    // Switch identity to Observer BEFORE the slow query finishes
    const switchRes = await fetch(`${baseUrl}/api/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        preview: false,
        settings: { executable: "/usr/local/bin/agent-cli", configuration: "/synthetic/observer-fast.json" },
      }),
    });
    expect(switchRes.status).toBe(200);

    // Release slow query
    releaseDiag();
    const lateRes = await inflightPromise;
    const lateJson = (await lateRes.json()) as { ok: boolean; error?: { code: string; message: string } };
    expect(lateRes.status).toBe(403);
    expect(lateJson.ok).toBe(false);
    expect(lateJson.error?.code).toBe("permission-denied");

    // Neither Observer nor a reconnect to Founder should have a late-cached snapshot from the aborted query
    const obsCache = (await (await fetch(`${baseUrl}/api/diagnostics-cache`)).json()) as {
      ok: boolean;
      items: DiagnosticsSnapshotRecord[];
    };
    expect(obsCache.items).toEqual([]);

    const directStore = new PrivateStore({ root: storeRoot, preview: false });
    expect(directStore.listDiagnosticsSnapshots(profiles["/synthetic/founder-slow.json"].binding)).toEqual([]);
  });
});
