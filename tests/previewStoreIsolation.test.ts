// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import type { AgentCLIAdapter } from "../server/cliClient";
import { PREVIEW_IDS } from "../shared/previewData";
import type {
  CLIResponse,
  ConnectionSettings,
  Mutation,
  ObservationEvent,
  ReadQuery,
} from "../shared/types";
import { installIsolatedXdgEnv } from "./xdgIsolation";

function snapshotTree(root: string): Array<{ rel: string; kind: "dir" | "file"; content?: string }> {
  const entries: Array<{ rel: string; kind: "dir" | "file"; content?: string }> = [];
  const walk = (dir: string) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = path.relative(root, full);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        entries.push({ rel, kind: "dir" });
        walk(full);
      } else {
        entries.push({ rel, kind: "file", content: fs.readFileSync(full, "utf8") });
      }
    }
  };
  if (fs.existsSync(root)) {
    walk(root);
  }
  return entries;
}

describe("Preview store and XDG test isolation", () => {
  const cleanupDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanupDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const dir = cleanupDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates XDG data/state test-wide before test imports and restores both defined and unset values", () => {
    const activeDataHome = process.env.XDG_DATA_HOME;
    const activeStateHome = process.env.XDG_STATE_HOME;
    expect(activeDataHome).toBeTruthy();
    expect(activeStateHome).toBeTruthy();
    expect(path.resolve(activeDataHome!)).not.toBe(
      path.resolve(path.join(os.homedir(), ".local", "share")),
    );
    expect(path.resolve(activeStateHome!)).not.toBe(
      path.resolve(path.join(os.homedir(), ".local", "state")),
    );

    const definedEnv: NodeJS.ProcessEnv = {
      XDG_DATA_HOME: "/sentinel/original/data",
      XDG_STATE_HOME: "/sentinel/original/state",
    };
    const handleDefined = installIsolatedXdgEnv(definedEnv, "fdn-xdg-unit-");
    expect(definedEnv.XDG_DATA_HOME).toBe(handleDefined.dataHome);
    expect(definedEnv.XDG_STATE_HOME).toBe(handleDefined.stateHome);
    expect(fs.existsSync(handleDefined.dataHome)).toBe(true);
    expect(fs.existsSync(handleDefined.stateHome)).toBe(true);
    handleDefined.restore();
    expect(definedEnv.XDG_DATA_HOME).toBe("/sentinel/original/data");
    expect(definedEnv.XDG_STATE_HOME).toBe("/sentinel/original/state");
    expect(fs.existsSync(handleDefined.root)).toBe(false);

    const unsetEnv: NodeJS.ProcessEnv = {};
    const handleUnset = installIsolatedXdgEnv(unsetEnv, "fdn-xdg-unit-");
    expect(unsetEnv.XDG_DATA_HOME).toBe(handleUnset.dataHome);
    expect(unsetEnv.XDG_STATE_HOME).toBe(handleUnset.stateHome);
    handleUnset.restore();
    expect("XDG_DATA_HOME" in unsetEnv).toBe(false);
    expect("XDG_STATE_HOME" in unsetEnv).toBe(false);
    expect(fs.existsSync(handleUnset.root)).toBe(false);
  });

  it("avoids creating a non-preview PrivateStore for default preview construction and leaves synthetic sentinel XDG settings untouched", async () => {
    const emptySentinelXdg = makeTempDir("fdn-sentinel-empty-xdg-");
    const populatedSentinelXdg = makeTempDir("fdn-sentinel-xdg-");
    const sentinelSettingsDir = path.join(populatedSentinelXdg, "foundation-ui");
    const sentinelSettingsPath = path.join(sentinelSettingsDir, "settings.json");
    const sentinelPayload =
      JSON.stringify(
        {
          executable: "/synthetic/sentinel/bin/agent-cli",
          configuration: "/synthetic/sentinel/config/agent.json",
        },
        null,
        2,
      ) + "\n";
    fs.mkdirSync(sentinelSettingsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(sentinelSettingsPath, sentinelPayload, { mode: 0o600 });
    const populatedBefore = snapshotTree(populatedSentinelXdg);

    const isolatedTmp = makeTempDir("fdn-preview-tmpdir-");
    const prevXdgDataHome = process.env.XDG_DATA_HOME;
    const prevTmpDir = process.env.TMPDIR;

    try {
      // 1. Empty sentinel XDG_DATA_HOME: construction, preview connect/disconnect, and stop create no non-preview store
      process.env.XDG_DATA_HOME = emptySentinelXdg;
      process.env.TMPDIR = isolatedTmp;

      const emptyServer = new FoundationLocalServer({ port: 0, initialPreview: true });
      try {
        expect(fs.readdirSync(emptySentinelXdg)).toEqual([]);
        expect(fs.readdirSync(isolatedTmp)).toEqual([]);

        const bound = await emptyServer.start();
        expect(emptyServer.getConnectionSnapshot().connected).toBe(true);
        expect(emptyServer.getConnectionSnapshot().preview).toBe(true);
        expect(fs.readdirSync(emptySentinelXdg)).toEqual([]);
        expect(fs.readdirSync(isolatedTmp).every((name) => name.startsWith("foundation-ui-preview-"))).toBe(
          true,
        );

        const taskRes = await fetch(`${bound.url}/api/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "task", id: PREVIEW_IDS.taskOnboarding }),
        });
        expect(taskRes.status).toBe(200);

        await emptyServer.disconnect();
        expect(emptyServer.getConnectionSnapshot().connected).toBe(false);
        expect(emptyServer.getConnectionSnapshot().preview).toBe(false);

        await emptyServer.connect({ preview: true });
        expect(emptyServer.getConnectionSnapshot().connected).toBe(true);
        expect(emptyServer.getConnectionSnapshot().preview).toBe(true);
        expect(fs.readdirSync(emptySentinelXdg)).toEqual([]);
      } finally {
        await emptyServer.stop();
      }
      expect(fs.readdirSync(emptySentinelXdg)).toEqual([]);
      expect(fs.readdirSync(isolatedTmp)).toEqual([]);

      // 2. Populated synthetic sentinel settings.json remains byte-for-byte untouched
      process.env.XDG_DATA_HOME = populatedSentinelXdg;
      const sentinelServer = new FoundationLocalServer({ port: 0, initialPreview: true });
      try {
        expect(snapshotTree(populatedSentinelXdg)).toEqual(populatedBefore);
        const bound = await sentinelServer.start();
        const mutRes = await fetch(`${bound.url}/api/mutate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mutation: {
              kind: "taskCreate",
              body: { title: "Preview-only synthetic task", project_id: PREVIEW_IDS.project },
            },
            operationId: "ui_preview_isolation_sentinel_1",
          }),
        });
        expect(mutRes.status).toBe(200);
        await sentinelServer.disconnect();
        await sentinelServer.connect({ preview: true });
        await sentinelServer.disconnect();
      } finally {
        await sentinelServer.stop();
      }
      expect(fs.readFileSync(sentinelSettingsPath, "utf8")).toBe(sentinelPayload);
      expect(snapshotTree(populatedSentinelXdg)).toEqual(populatedBefore);
      expect(fs.readdirSync(isolatedTmp)).toEqual([]);
    } finally {
      if (prevXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdgDataHome;
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
    }
  });

  it("isolates explicit storeRoot preview/non-preview transitions, persists and reloads settings, and preserves binding, mode, reconnect, mutation ordering, and shutdown", async () => {
    const sentinelXdg = makeTempDir("fdn-sentinel-explicit-xdg-");
    const sentinelDir = path.join(sentinelXdg, "foundation-ui");
    const sentinelSettingsPath = path.join(sentinelDir, "settings.json");
    const sentinelPayload =
      JSON.stringify(
        {
          executable: "/synthetic/sentinel/bin/agent-cli",
          configuration: "/synthetic/sentinel/config/agent.json",
        },
        null,
        2,
      ) + "\n";
    fs.mkdirSync(sentinelDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(sentinelSettingsPath, sentinelPayload, { mode: 0o600 });
    const sentinelBefore = snapshotTree(sentinelXdg);

    const isolatedTmp = makeTempDir("fdn-explicit-tmpdir-");
    const storeRoot = makeTempDir("fdn-explicit-store-");
    const fakeBinDir = path.join(storeRoot, "fixture-bin");
    const fakeCliPath = path.join(fakeBinDir, "agent-cli");
    const fakeConfigPath = path.join(storeRoot, "fixture-agent.json");
    fs.mkdirSync(fakeBinDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(fakeCliPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(fakeConfigPath, "{}\n", { mode: 0o600 });

    const expectedSettings: ConnectionSettings = {
      executable: fakeCliPath,
      configuration: fakeConfigPath,
    };

    const actorId = "agent_22222222222222222222222222222222";
    const expectedBinding = {
      instance_id: "inst_isolation_regression",
      agent_id: actorId,
      device_id: "dev_isolation_regression",
      generation: 3,
    };

    const observedSettings: ConnectionSettings[] = [];
    const mutationEvents: string[] = [];
    const listeners = new Set<(event: ObservationEvent) => void>();
    let releaseFirstMutation!: () => void;
    const firstMutationStarted = new Promise<void>((resolve) => {
      releaseFirstMutation = resolve;
    });
    let releaseFirstGate!: () => void;
    const firstMutationGate = new Promise<void>((resolve) => {
      releaseFirstGate = resolve;
    });
    let actorMode: "manual" | "ai" = "manual";
    let actorRevision = 1;
    let closeCalls = 0;

    const createAdapter = (settings: ConnectionSettings): AgentCLIAdapter => {
      observedSettings.push({ ...settings });
      return {
        async query(q: ReadQuery): Promise<CLIResponse> {
          if (q.kind === "version") {
            return { data: { api_version: 2, schema_version: 2 }, warnings: [] };
          }
          if (q.kind === "help") {
            return { data: { commands: ["status", "task create", "agent mode"] }, warnings: [] };
          }
          if (q.kind === "identity") {
            return { data: expectedBinding, warnings: [] };
          }
          if (q.kind === "status") {
            return {
              data: {
                agent: {
                  id: actorId,
                  name: "SyntheticFounder",
                  mode: actorMode,
                  revision: actorRevision,
                  founder: true,
                  active: true,
                },
              },
              warnings: [],
            };
          }
          return { data: {}, warnings: [] };
        },
        async mutate(mutation: Mutation, operationId: string): Promise<CLIResponse> {
          const title = String(mutation.body?.title ?? operationId);
          mutationEvents.push(`start:${title}`);
          if (title === "first-ordered") {
            releaseFirstMutation();
            await firstMutationGate;
          }
          mutationEvents.push(`end:${title}`);
          return { data: { id: `task_${operationId}`, title }, warnings: [] };
        },
        async setSubscriptions(): Promise<void> {},
        onObservation(listener: (event: ObservationEvent) => void): () => void {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async close(): Promise<void> {
          closeCalls += 1;
        },
      };
    };

    const prevXdgDataHome = process.env.XDG_DATA_HOME;
    const prevTmpDir = process.env.TMPDIR;

    try {
      process.env.XDG_DATA_HOME = sentinelXdg;
      process.env.TMPDIR = isolatedTmp;

      // 1. Preview-initialized server with explicit storeRoot -> preview -> non-preview -> preview -> non-preview
      const server1 = new FoundationLocalServer({
        port: 0,
        initialPreview: true,
        storeRoot,
        createCliAdapter: createAdapter,
      });
      try {
        expect(fs.existsSync(path.join(storeRoot, "settings.json"))).toBe(false);
        expect(fs.existsSync(path.join(storeRoot, "proposals"))).toBe(false);
        expect(fs.readdirSync(isolatedTmp)).toEqual([]);

        const bound = await server1.start();
        expect(server1.getConnectionSnapshot().preview).toBe(true);
        expect(fs.existsSync(path.join(storeRoot, "settings.json"))).toBe(false);
        expect(fs.existsSync(path.join(storeRoot, ".preview"))).toBe(true);
        expect(fs.readdirSync(isolatedTmp)).toEqual([]);
        expect(snapshotTree(sentinelXdg)).toEqual(sentinelBefore);

        // Switch from preview to explicit non-preview: persists settings inside storeRoot only
        const connectedSnap = await server1.connect({
          preview: false,
          settings: expectedSettings,
        });
        expect(connectedSnap.connected).toBe(true);
        expect(connectedSnap.preview).toBe(false);
        expect(connectedSnap.binding).toEqual(expectedBinding);
        expect(connectedSnap.actor?.mode).toBe("manual");
        expect(connectedSnap.settings).toEqual(expectedSettings);
        expect(JSON.parse(fs.readFileSync(path.join(storeRoot, "settings.json"), "utf8"))).toEqual(
          expectedSettings,
        );
        expect(snapshotTree(sentinelXdg)).toEqual(sentinelBefore);
        expect(fs.readdirSync(isolatedTmp)).toEqual([]);

        // Verify strict FIFO mutation serialization in non-preview store
        const firstPromise = fetch(`${bound.url}/api/mutate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mutation: {
              kind: "taskCreate",
              body: { title: "first-ordered", project_id: PREVIEW_IDS.project },
            },
            operationId: "ui_order_isolated_1",
          }),
        });
        await firstMutationStarted;
        const secondPromise = fetch(`${bound.url}/api/mutate`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mutation: {
              kind: "taskCreate",
              body: { title: "second-ordered", project_id: PREVIEW_IDS.project },
            },
            operationId: "ui_order_isolated_2",
          }),
        });
        await new Promise((r) => setTimeout(r, 30));
        expect(mutationEvents).toEqual(["start:first-ordered"]);
        releaseFirstGate();
        const [firstRes, secondRes] = await Promise.all([firstPromise, secondPromise]);
        expect(firstRes.status).toBe(200);
        expect(secondRes.status).toBe(200);
        expect(mutationEvents).toEqual([
          "start:first-ordered",
          "end:first-ordered",
          "start:second-ordered",
          "end:second-ordered",
        ]);
        expect(fs.readdirSync(path.join(storeRoot, "proposals")).sort()).toEqual([
          "proposal_ui_order_isolated_1.json",
          "proposal_ui_order_isolated_2.json",
        ]);

        // Verify monotonic actor revision/mode preservation
        actorMode = "ai";
        actorRevision = 2;
        for (const listener of listeners) {
          listener({
            type: "snapshot",
            queryKey: "status",
            query: { kind: "status" },
            response: {
              data: {
                agent: {
                  id: actorId,
                  name: "SyntheticFounder",
                  mode: "ai",
                  revision: 2,
                  founder: true,
                  active: true,
                },
              },
              warnings: [],
            },
          });
        }
        expect(server1.getConnectionSnapshot().actor?.mode).toBe("ai");
        expect(server1.getConnectionSnapshot().actor?.revision).toBe(2);
        for (const listener of listeners) {
          listener({
            type: "snapshot",
            queryKey: "status",
            query: { kind: "status" },
            response: {
              data: {
                agent: {
                  id: actorId,
                  name: "SyntheticFounder",
                  mode: "manual",
                  revision: 1,
                  founder: true,
                  active: true,
                },
              },
              warnings: [],
            },
          });
        }
        expect(server1.getConnectionSnapshot().actor?.mode).toBe("ai");
        expect(server1.getConnectionSnapshot().actor?.revision).toBe(2);

        // Reconnect into preview: isolated from non-preview proposals and settings
        await server1.connect({ preview: true });
        const previewProposals = (await (
          await fetch(`${bound.url}/api/proposals`)
        ).json()) as { ok: boolean; items: unknown[] };
        expect(previewProposals.items).toEqual([]);

        // Reconnect back to non-preview without explicit settings: retains persisted settings and sees proposals
        const reconnectedSnap = await server1.connect({ preview: false });
        expect(reconnectedSnap.connected).toBe(true);
        expect(reconnectedSnap.preview).toBe(false);
        expect(reconnectedSnap.binding).toEqual(expectedBinding);
        expect(reconnectedSnap.settings).toEqual(expectedSettings);
        const restoredProposals = (await (
          await fetch(`${bound.url}/api/proposals`)
        ).json()) as { ok: boolean; items: Array<{ id: string }> };
        expect(restoredProposals.items.map((p) => p.id).sort()).toEqual([
          "ui_order_isolated_1",
          "ui_order_isolated_2",
        ]);
      } finally {
        await server1.stop();
      }
      expect(server1.getConnectionSnapshot().connected).toBe(false);
      expect(server1.getConnectionSnapshot().preview).toBe(false);
      expect(fs.existsSync(path.join(storeRoot, ".preview"))).toBe(false);
      expect(closeCalls).toBeGreaterThanOrEqual(2);

      // 2. Fresh non-preview server reloads persisted settings from storeRoot
      const server2 = new FoundationLocalServer({
        port: 0,
        storeRoot,
        createCliAdapter: createAdapter,
      });
      try {
        expect(server2.getConnectionSnapshot().settings).toEqual(expectedSettings);
        await server2.start();
        const snap2 = await server2.connect({ preview: false });
        expect(snap2.settings).toEqual(expectedSettings);
        expect(snap2.binding).toEqual(expectedBinding);
        expect(snap2.actor?.mode).toBe("ai");
        expect(observedSettings.at(-1)).toEqual(expectedSettings);
      } finally {
        await server2.stop();
      }

      // 3. Fresh initialPreview server lazily reloads persisted settings upon non-preview connect
      const server3 = new FoundationLocalServer({
        port: 0,
        initialPreview: true,
        storeRoot,
        createCliAdapter: createAdapter,
      });
      try {
        await server3.start();
        expect(server3.getConnectionSnapshot().preview).toBe(true);
        const snap3 = await server3.connect({ preview: false });
        expect(snap3.connected).toBe(true);
        expect(snap3.preview).toBe(false);
        expect(snap3.settings).toEqual(expectedSettings);
        expect(observedSettings.at(-1)).toEqual(expectedSettings);
      } finally {
        await server3.stop();
      }
      expect(fs.existsSync(path.join(storeRoot, ".preview"))).toBe(false);

      // Sentinel XDG directory and TMPDIR remained completely untouched throughout
      expect(fs.readFileSync(sentinelSettingsPath, "utf8")).toBe(sentinelPayload);
      expect(snapshotTree(sentinelXdg)).toEqual(sentinelBefore);
      expect(fs.readdirSync(isolatedTmp)).toEqual([]);
    } finally {
      if (prevXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdgDataHome;
      if (prevTmpDir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpDir;
    }
  });
});
