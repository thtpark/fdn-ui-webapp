// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import { LocalCLIAdapter, PreviewCLIAdapter, type AgentCLIAdapter } from "../server/cliClient";
import type {
  TerminalSessionInfo,
  TerminalSessionManager,
  TerminalSessionOptions,
  TerminalStreamMessage,
} from "../server/terminalManager";
import { buildGlobalArgs, buildReadArguments } from "../shared/commands";
import type {
  CLIResponse,
  IdentityBinding,
  JSONObject,
  Mutation,
  ObservationEvent,
  ProposalRecord,
  ReadQuery,
} from "../shared/types";

const FOUNDER_ID = "agent_11111111111111111111111111111111";
const DELEGATE_ID = "agent_22222222222222222222222222222222";
const WORKER_ID = "agent_33333333333333333333333333333333";
const TASK_ID = "task_44444444444444444444444444444444";
const PROJECT_ID = "project_55555555555555555555555555555555";
const GRANT_ID = "grant_66666666666666666666666666666666";
const MSG_ID = "msg_77777777777777777777777777777777";
const RMSG_ID = "rmsg_88888888888888888888888888888888";
const FILE_ID = "file_99999999999999999999999999999999";

interface SyntheticActorState {
  id: string;
  name: string;
  mode: "ai" | "manual";
  revision: number;
  founder: boolean;
  active: boolean;
  banned?: boolean;
}

class StubCLIAdapter implements AgentCLIAdapter {
  public actor: SyntheticActorState;
  public binding: IdentityBinding;
  public queries: ReadQuery[] = [];
  public mutations: Array<{ mutation: Mutation; operationId: string }> = [];
  public onStatusQuery?: () => Promise<void> | void;
  public onMutate?: (
    mutation: Mutation,
    operationId: string,
  ) => Promise<CLIResponse> | CLIResponse;
  private listeners = new Set<(event: ObservationEvent) => void>();

  constructor(actor: SyntheticActorState, instanceId = "inst_cmd_term_auth_test") {
    this.actor = { ...actor };
    this.binding = {
      instance_id: instanceId,
      agent_id: actor.id,
      device_id: `dev_${actor.id.slice(-8)}`,
      generation: 1,
    };
  }

  public async query(q: ReadQuery): Promise<CLIResponse> {
    this.queries.push(q);
    switch (q.kind) {
      case "version":
        return { data: { api_version: 2, schema_version: 2, version: "0.4.32" }, warnings: [] };
      case "help":
        return { data: { commands: ["task", "agent", "status", "share", "assistance"] }, warnings: [] };
      case "identity":
        return { data: this.binding as unknown as JSONObject, warnings: [] };
      case "status": {
        if (this.onStatusQuery) {
          await this.onStatusQuery();
        }
        return {
          data: {
            agent: {
              id: this.actor.id,
              name: this.actor.name,
              mode: this.actor.mode,
              revision: this.actor.revision,
              founder: this.actor.founder,
              active: this.actor.active,
              banned: this.actor.banned ?? false,
            },
          },
          warnings: [],
        };
      }
      case "tasks":
        return { data: { items: [{ id: TASK_ID, title: "Synthetic task" }] }, warnings: [] };
      case "agents":
        return {
          data: {
            items: [
              { id: this.actor.id, name: this.actor.name, founder: this.actor.founder },
              { id: WORKER_ID, name: "SimWorker", founder: false },
            ],
          },
          warnings: [],
        };
      default:
        return { data: { items: [] }, warnings: [] };
    }
  }

  public async mutate(mutation: Mutation, operationId: string): Promise<CLIResponse> {
    this.mutations.push({ mutation, operationId });
    if (this.onMutate) {
      return await this.onMutate(mutation, operationId);
    }
    if (mutation.kind === "mode" && mutation.target === this.actor.id) {
      this.actor.mode = mutation.body?.mode === "ai" ? "ai" : "manual";
      this.actor.revision += 1;
    }
    return {
      data: { id: `res_${operationId}`, kind: mutation.kind },
      operation_id: operationId,
      warnings: [],
    };
  }

  public async setSubscriptions(): Promise<void> {}

  public onObservation(listener: (event: ObservationEvent) => void): () => void {
    this.listeners.add(listener);
    listener({ type: "connection", live: true });
    return () => this.listeners.delete(listener);
  }

  public async close(): Promise<void> {
    this.listeners.clear();
  }
}

class StubTerminalManager implements TerminalSessionManager {
  public launches: Array<{ id: string; options: TerminalSessionOptions }> = [];
  public closedSessions: string[] = [];
  public closeAllCount = 0;
  private seq = 0;

  public createSession(options: TerminalSessionOptions): TerminalSessionInfo {
    this.seq += 1;
    const id = `stub_term_${this.seq}`;
    this.launches.push({ id, options: { ...options, args: [...options.args] } });
    return { id, title: options.title, active: true };
  }

  public attach(
    _id: string,
    _listener: (msg: TerminalStreamMessage) => void,
  ): () => void {
    return () => {};
  }

  public writeInput(_id: string, _data: string): void {}

  public closeSession(id: string): void {
    this.closedSessions.push(id);
  }

  public closeAll(): void {
    this.closeAllCount += 1;
  }
}

function listProposalFilesOnDisk(storeRoot: string): string[] {
  const dir = path.join(storeRoot, "proposals");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
}

interface TestHarness {
  server: FoundationLocalServer;
  url: string;
  storeRoot: string;
  stubCli: StubCLIAdapter;
  terminalManager: StubTerminalManager;
  post: <T = Record<string, unknown>>(
    route: string,
    body: unknown,
  ) => Promise<{ status: number; data: T }>;
  get: <T = Record<string, unknown>>(
    route: string,
  ) => Promise<{ status: number; data: T }>;
  listProposals: () => Promise<ProposalRecord[]>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createHarness(
  actor: SyntheticActorState,
  options?: { autoConnect?: boolean; preview?: boolean },
): Promise<TestHarness> {
  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-cmd-term-auth-"));
  const stubCli = new StubCLIAdapter(actor);
  const terminalManager = new StubTerminalManager();
  const server = new FoundationLocalServer({
    port: 0,
    storeRoot,
    createCliAdapter: () => stubCli,
    terminalManager,
  });
  const bound = await server.start();
  cleanups.push(async () => {
    await server.stop();
    fs.rmSync(storeRoot, { recursive: true, force: true });
  });

  if (options?.autoConnect !== false) {
    if (options?.preview) {
      await server.connect({ preview: true });
    } else {
      await server.connect({
        preview: false,
        settings: {
          executable: "/usr/local/bin/agent-cli",
          configuration: "/tmp/synthetic-fdn-config.json",
        },
      });
    }
  }

  const post = async <T = Record<string, unknown>>(
    route: string,
    body: unknown,
  ): Promise<{ status: number; data: T }> => {
    const res = await fetch(`${bound.url}${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: (await res.json()) as T };
  };

  const get = async <T = Record<string, unknown>>(
    route: string,
  ): Promise<{ status: number; data: T }> => {
    const res = await fetch(`${bound.url}${route}`);
    return { status: res.status, data: (await res.json()) as T };
  };

  const listProposals = async (): Promise<ProposalRecord[]> => {
    const res = await get<{ ok: boolean; items: ProposalRecord[] }>("/api/proposals");
    return res.data.items ?? [];
  };

  return {
    server,
    url: bound.url,
    storeRoot,
    stubCli,
    terminalManager,
    post,
    get,
    listProposals,
  };
}

const MANUAL_FOUNDER: SyntheticActorState = {
  id: FOUNDER_ID,
  name: "SimFounder",
  mode: "manual",
  revision: 3,
  founder: true,
  active: true,
};

const AI_FOUNDER: SyntheticActorState = {
  ...MANUAL_FOUNDER,
  mode: "ai",
};

const MANUAL_DELEGATE: SyntheticActorState = {
  id: DELEGATE_ID,
  name: "SimDelegate",
  mode: "manual",
  revision: 2,
  founder: false,
  active: true,
};

const AI_DELEGATE: SyntheticActorState = {
  ...MANUAL_DELEGATE,
  mode: "ai",
};

const INACTIVE_FOUNDER: SyntheticActorState = {
  ...MANUAL_FOUNDER,
  active: false,
};

describe("Unified actor authorization for web commands and protected terminal launches", () => {
  it("denies disconnected mutations and terminal launches while preserving offline reads", async () => {
    const h = await createHarness(MANUAL_FOUNDER, { autoConnect: false });

    // Offline reads remain available
    const guides = await h.post<{ ok: boolean; response: { data: unknown } }>("/api/query", {
      kind: "guides",
    });
    expect(guides.status).toBe(200);
    expect(guides.data.ok).toBe(true);

    const doctor = await h.post<{ ok: boolean; response: { data: unknown } }>("/api/query", {
      kind: "doctor",
    });
    expect(doctor.status).toBe(200);
    expect(doctor.data.ok).toBe(true);

    // Live queries are denied when disconnected
    const liveStatus = await h.post<{ ok: boolean; error: { code: string } }>("/api/query", {
      kind: "status",
    });
    expect(liveStatus.status).toBe(400);
    expect(liveStatus.data.error.code).toBe("prerequisite");

    // Typed and generic cliCommand mutations denied before any write or proposal
    const typedMut = await h.post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: { kind: "taskCreate", body: { title: "Offline task" } },
    });
    expect(typedMut.status).toBe(400);
    expect(typedMut.data.error.code).toBe("prerequisite");

    const cliMut = await h.post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "cliCommand",
        body: { arguments: ["task", "create"], input: { title: "Offline cli task" } },
      },
    });
    expect(cliMut.status).toBe(400);
    expect(cliMut.data.error.code).toBe("prerequisite");

    // Disconnected protected terminal launches must be denied (never silently spawned or previewed)
    for (const args of [
      ["share", "open", WORKER_ID, "--mode", "tmux"],
      ["provider", "login", "--provider", "copilot"],
      ["agent", "add", "--host", "10.0.0.10", "--user", "ubuntu", "--name", "Vega"],
      ["status"],
    ]) {
      const launch = await h.post<{ ok: boolean; error: { code: string } }>(
        "/api/terminal/open",
        { title: "Disconnected launch", args },
      );
      expect(launch.status).toBe(400);
      expect(launch.data.ok).toBe(false);
      expect(launch.data.error.code).toBe("prerequisite");
    }

    expect(h.stubCli.mutations).toHaveLength(0);
    expect(h.terminalManager.launches).toHaveLength(0);
    expect(listProposalFilesOnDisk(h.storeRoot)).toHaveLength(0);
  });

  it("denies wrong-role cliCommand writes and Founder-only terminal launches for a Manual delegate", async () => {
    const h = await createHarness(MANUAL_DELEGATE);

    const forbiddenMutations: Mutation[] = [
      { kind: "mode", target: WORKER_ID, body: { mode: "manual" } },
      {
        kind: "cliCommand",
        body: { arguments: ["agent", "mode", WORKER_ID], input: { mode: "manual" } },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["agent", "reset", WORKER_ID], input: { reason: "test" } },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["agent", "restart", WORKER_ID], input: { reason: "test" } },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["agent", "repair", WORKER_ID], input: { reason: "test" } },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["agent", "diagnose", WORKER_ID, "--refresh"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["agent", "usage-reset", WORKER_ID], input: {} },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["agent", "request-sign-in", WORKER_ID], input: { provider: "copilot" } },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["assistance", "grant"], input: { target_id: WORKER_ID } },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["assistance", "revoke", GRANT_ID], input: {} },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["share", "approve"], input: { target_id: WORKER_ID } },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["share", "revoke", GRANT_ID], input: {} },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["local-model", "init", WORKER_ID], input: {} },
      },
      {
        kind: "cliCommand",
        body: {
          arguments: ["note", "set"],
          input: { scope: "company", content: "Delegate cannot write company notes" },
        },
      },
      {
        kind: "cliCommand",
        body: {
          arguments: ["message", "send"],
          input: { to: DELEGATE_ID, body: "Self DM" },
        },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["provider", "login", "--provider", "copilot"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["provider", "install", "--provider", "copilot"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["provider", "update", "--provider", "copilot"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["local-model", "init"] },
      },
      {
        kind: "cliCommand",
        body: {
          arguments: [
            "agent",
            "add",
            "--host",
            "10.0.0.10",
            "--user",
            "ubuntu",
            "--name",
            "Vega",
          ],
        },
      },
    ];

    for (const mutation of forbiddenMutations) {
      const res = await h.post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation,
      });
      expect(res.status).toBe(403);
      expect(res.data.ok).toBe(false);
      expect(res.data.error.code).toBe("permission-denied");
    }

    const forbiddenTerminals: string[][] = [
      ["agent", "add", "--host", "10.0.0.10", "--user", "ubuntu", "--name", "Vega"],
      ["provider", "login", "--provider", "copilot"],
      ["provider", "install", "--provider", "copilot"],
      ["provider", "update", "--provider", "copilot"],
      ["local-model", "init"],
      ["local-model", "init", "--model", "qwen"],
    ];

    for (const args of forbiddenTerminals) {
      const res = await h.post<{ ok: boolean; error: { code: string } }>("/api/terminal/open", {
        title: "Unauthorized Founder terminal",
        args,
      });
      expect(res.status).toBe(403);
      expect(res.data.ok).toBe(false);
      expect(res.data.error.code).toBe("permission-denied");
    }

    expect(h.stubCli.mutations).toHaveLength(0);
    expect(h.terminalManager.launches).toHaveLength(0);
    expect(await h.listProposals()).toHaveLength(0);
    expect(listProposalFilesOnDisk(h.storeRoot)).toHaveLength(0);
  });

  it("denies inactive or banned actors on both /api/mutate and /api/terminal/open", async () => {
    const h = await createHarness(INACTIVE_FOUNDER);

    const mut = await h.post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "cliCommand",
        body: { arguments: ["message", "read", MSG_ID] },
      },
    });
    expect(mut.status).toBe(403);
    expect(mut.data.error.code).toBe("permission-denied");

    const term = await h.post<{ ok: boolean; error: { code: string } }>("/api/terminal/open", {
      title: "Share",
      args: ["share", "open", WORKER_ID, "--mode", "tmux"],
    });
    expect(term.status).toBe(403);
    expect(term.data.error.code).toBe("permission-denied");

    expect(h.stubCli.mutations).toHaveLength(0);
    expect(h.terminalManager.launches).toHaveLength(0);
    expect(listProposalFilesOnDisk(h.storeRoot)).toHaveLength(0);
  });

  it("denies disallowed-mode cliCommand writes and Manual-only terminal launches in AI mode", async () => {
    const founder = await createHarness(AI_FOUNDER);

    for (const mutation of [
      {
        kind: "cliCommand" as const,
        body: { arguments: ["task", "create"], input: { title: "AI mode task" } },
      },
      {
        kind: "cliCommand" as const,
        body: { arguments: ["comment", "add", TASK_ID], input: { body: "AI mode comment" } },
      },
      {
        kind: "cliCommand" as const,
        body: { arguments: ["worklog", "add", TASK_ID], input: { body: "AI mode worklog" } },
      },
      {
        kind: "cliCommand" as const,
        body: { arguments: ["agent", "usage-reset", WORKER_ID], input: {} },
      },
      {
        kind: "cliCommand" as const,
        body: { arguments: ["provider", "login", "--provider", "copilot"] },
      },
      {
        kind: "cliCommand" as const,
        body: { arguments: ["assistance", "open", GRANT_ID, "--ttl", "300"] },
      },
    ]) {
      const res = await founder.post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation,
      });
      expect(res.status).toBe(403);
      expect(res.data.error.code).toBe("permission-denied");
    }

    for (const args of [
      ["agent", "add", "--host", "10.0.0.10", "--user", "ubuntu", "--name", "Vega"],
      ["assistance", "open", GRANT_ID, "--ttl", "300"],
      ["provider", "login", "--provider", "copilot"],
      ["provider", "install", "--provider", "copilot"],
      ["provider", "update", "--provider", "copilot"],
    ]) {
      const res = await founder.post<{ ok: boolean; error: { code: string } }>(
        "/api/terminal/open",
        { title: "Manual-only terminal", args },
      );
      expect(res.status).toBe(403);
      expect(res.data.error.code).toBe("permission-denied");
    }

    expect(founder.stubCli.mutations).toHaveLength(0);
    expect(founder.terminalManager.launches).toHaveLength(0);
    expect(listProposalFilesOnDisk(founder.storeRoot)).toHaveLength(0);

    // AI-mode Delegate is also denied Manual-only operations and Founder-only mode changes
    const delegate = await createHarness(AI_DELEGATE);
    const delegateMode = await delegate.post<{ ok: boolean; error: { code: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["agent", "mode", DELEGATE_ID], input: { mode: "manual" } },
        },
      },
    );
    expect(delegateMode.status).toBe(403);
    expect(delegateMode.data.error.code).toBe("permission-denied");

    const delegateAssist = await delegate.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Assistance in AI mode",
        args: ["assistance", "open", GRANT_ID, "--ttl", "300"],
      },
    );
    expect(delegateAssist.status).toBe(403);
    expect(delegateAssist.data.error.code).toBe("permission-denied");

    expect(delegate.stubCli.mutations).toHaveLength(0);
    expect(delegate.terminalManager.launches).toHaveLength(0);
    expect(listProposalFilesOnDisk(delegate.storeRoot)).toHaveLength(0);
  });

  it("denies identity-changing flags, subcommands, and body overrides for both Founder and Delegate", async () => {
    for (const actor of [MANUAL_FOUNDER, MANUAL_DELEGATE]) {
      const h = await createHarness(actor);

      const identityMutations: unknown[] = [
        {
          mutation: {
            kind: "cliCommand",
            body: {
              arguments: ["--config", "/tmp/other-founder/config.json", "agent", "mode", WORKER_ID],
              input: { mode: "manual" },
            },
          },
        },
        {
          mutation: {
            kind: "cliCommand",
            body: {
              arguments: ["-config=/tmp/other-founder/config.json", "task", "create"],
              input: { title: "Escalated" },
            },
          },
        },
        {
          mutation: {
            kind: "cliCommand",
            body: {
              arguments: ["task", "create", "--config", "/tmp/other-founder/config.json"],
              input: { title: "Trailing config override" },
            },
          },
        },
        {
          mutation: {
            kind: "cliCommand",
            body: {
              arguments: ["task", "create", "--config=/tmp/other-founder/config.json"],
              input: { title: "Inline config override" },
            },
          },
        },
        {
          mutation: { kind: "cliCommand", body: { arguments: ["connect"] } },
        },
        {
          mutation: { kind: "cliCommand", body: { arguments: ["config", "init"] } },
        },
        {
          mutation: { kind: "cliCommand", body: { arguments: ["config", "set"] } },
        },
        {
          mutation: { kind: "cliCommand", body: { arguments: ["agent", "register"] } },
        },
        {
          mutation: { kind: "cliCommand", body: { arguments: ["agent", "recover"] } },
        },
        {
          mutation: { kind: "cliCommand", body: { arguments: ["agent", "revoke", WORKER_ID] } },
        },
        {
          mutation: { kind: "cliCommand", body: { arguments: ["agent", "add-relay"] } },
        },
        {
          mutation: { kind: "cliCommand", body: { arguments: ["device", "register"] } },
        },
        {
          mutation: { kind: "cliCommand", body: { arguments: ["device", "revoke", "dev_1"] } },
        },
        {
          mutation: {
            kind: "cliCommand",
            body: {
              arguments: ["task", "create"],
              input: { title: "Body config override" },
              config: "/tmp/other-founder/config.json",
            },
          },
        },
        {
          config: "/tmp/other-founder/config.json",
          mutation: { kind: "taskCreate", body: { title: "Top-level config override" } },
        },
        {
          executable: "/bin/sh",
          mutation: { kind: "taskCreate", body: { title: "Top-level executable override" } },
        },
      ];

      for (const payload of identityMutations) {
        const res = await h.post<{ ok: boolean; error: { code: string } }>("/api/mutate", payload);
        expect(res.status).toBe(403);
        expect(res.data.ok).toBe(false);
        expect(res.data.error.code).toBe("permission-denied");
      }

      const identityTerminalPayloads: unknown[] = [
        {
          title: "Config override before subcommand",
          args: ["--config", "/tmp/other-founder/config.json", "share", "open", WORKER_ID],
        },
        {
          title: "Config override after subcommand",
          args: ["share", "open", WORKER_ID, "--mode", "tmux", "--config=/tmp/other/config.json"],
        },
        {
          title: "Single-dash config override",
          args: ["-config", "/tmp/other/config.json", "provider", "login", "--provider", "copilot"],
        },
        { title: "Identity command", args: ["config", "set"] },
        { title: "Identity command", args: ["config", "init"] },
        { title: "Identity command", args: ["connect"] },
        { title: "Identity command", args: ["agent", "recover"] },
        { title: "Identity command", args: ["device", "revoke", "dev_1"] },
        {
          title: "Executable override",
          executable: "/bin/sh",
          args: ["share", "open", WORKER_ID, "--mode", "tmux"],
        },
        {
          title: "Configuration override",
          configuration: "/tmp/other/config.json",
          args: ["share", "open", WORKER_ID, "--mode", "tmux"],
        },
        {
          title: "Env override",
          env: { FDN_WORKER_CONFIG: "/tmp/other/config.json" },
          args: ["share", "open", WORKER_ID, "--mode", "tmux"],
        },
        {
          title: "Conflicting preview override",
          preview: true,
          args: ["share", "open", WORKER_ID, "--mode", "tmux"],
        },
      ];

      for (const payload of identityTerminalPayloads) {
        const res = await h.post<{ ok: boolean; error: { code: string } }>(
          "/api/terminal/open",
          payload,
        );
        expect(res.status).toBe(403);
        expect(res.data.ok).toBe(false);
        expect(res.data.error.code).toBe("permission-denied");
      }

      expect(h.stubCli.mutations).toHaveLength(0);
      expect(h.terminalManager.launches).toHaveLength(0);
      expect(await h.listProposals()).toHaveLength(0);
      expect(listProposalFilesOnDisk(h.storeRoot)).toHaveLength(0);
    }

    // Defense-in-depth at argument-builder layer
    const settings = {
      executable: "/usr/local/bin/agent-cli",
      configuration: "/tmp/connected.json",
    };
    expect(() => buildGlobalArgs(settings, ["--config", "/tmp/other.json", "status"])).toThrow(
      /--config/i,
    );
    expect(() => buildGlobalArgs(settings, ["task", "create", "-config=/tmp/other.json"])).toThrow(
      /--config/i,
    );
    expect(() => buildGlobalArgs(settings, ["--json", "status"])).toThrow(/subcommand/i);
    expect(() => buildReadArguments({ kind: "bogus" as unknown as ReadQuery["kind"] })).toThrow(
      /unsupported read query kind/i,
    );
  });

  it("keeps protected operations out of /api/mutate and denies unsupported commands across server and adapters", async () => {
    const h = await createHarness(MANUAL_FOUNDER);

    // Even an authorized Manual Founder cannot execute protected flows through /api/mutate
    const protectedOnMutate: Mutation[] = [
      {
        kind: "agentAdd",
        body: { host: "10.0.0.10", user: "ubuntu", name: "Vega", port: 22 },
      },
      {
        kind: "assistanceOpen",
        target: GRANT_ID,
        body: { mode: "tmux" },
      },
      {
        kind: "sharingOpen",
        target: WORKER_ID,
        body: { mode: "tmux" },
      },
      {
        kind: "cliCommand",
        body: {
          arguments: ["agent", "add", "--host", "10.0.0.10", "--user", "ubuntu", "--name", "Vega"],
        },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["share", "open", WORKER_ID, "--mode", "tmux"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["assistance", "open", GRANT_ID, "--ttl", "300"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["provider", "login", "--provider", "copilot"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["provider", "install", "--provider", "copilot"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["provider", "update", "--provider", "copilot"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["local-model", "init"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["local-model", "init", "--model", "qwen"] },
      },
      {
        kind: "cliCommand",
        body: { arguments: ["session", "open", "sess_1"] },
      },
    ];

    for (const mutation of protectedOnMutate) {
      const res = await h.post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation,
      });
      expect(res.status).toBe(400);
      expect(res.data.ok).toBe(false);
      expect(res.data.error.code).toBe("invalid");
    }

    // Unsupported mutation kinds, read-only commands, forbidden flags, and malformed arguments
    const unsupportedMutations: unknown[] = [
      { mutation: { kind: "totallyUnknownKind", body: {} } },
      { mutation: "not-an-object" },
      { mutation: { kind: "taskCreate", body: {} }, operationId: "bad id with spaces!" },
      { mutation: { kind: "cliCommand", body: { arguments: [] } } },
      { mutation: { kind: "cliCommand", body: { arguments: ["work", "run"] } } },
      {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["provider", "exec", "--provider", "copilot"] },
        },
      },
      { mutation: { kind: "cliCommand", body: { arguments: ["upgrade", "apply"] } } },
      { mutation: { kind: "cliCommand", body: { arguments: ["status"] } } },
      { mutation: { kind: "cliCommand", body: { arguments: ["agent", "diagnose", WORKER_ID] } } },
      {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["task", "create", "--input", "/etc/passwd"] },
        },
      },
      { mutation: { kind: "cliCommand", body: { arguments: ["task", "create", "--help"] } } },
      { mutation: { kind: "cliCommand", body: { arguments: ["task", "create", "--"] } } },
      {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["message", "read", MSG_ID], input: { unexpected: true } },
        },
      },
      {
        mutation: {
          kind: "cliCommand",
          body: {
            arguments: ["comment", "add", TASK_ID],
            input: { body: "bad parent", parent_id: "worklog_11111111111111111111111111111111" },
          },
        },
      },
      {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["workspace", "bind", "--path", "relative/path"] },
        },
      },
    ];

    for (const payload of unsupportedMutations) {
      const res = await h.post<{ ok: boolean; error: { code: string } }>("/api/mutate", payload);
      expect(res.status).toBe(400);
      expect(res.data.ok).toBe(false);
      expect(res.data.error.code).toBe("invalid");
    }

    // Unsupported terminal commands and invalid flag values
    const unsupportedTerminals: unknown[] = [
      { title: "Empty args", args: [] },
      { title: "Status read", args: ["status"] },
      { title: "Mode write", args: ["agent", "mode", WORKER_ID] },
      { title: "Task write", args: ["task", "create"] },
      { title: "Work run", args: ["work", "run"] },
      { title: "Provider exec", args: ["provider", "exec", "--provider", "copilot"] },
      { title: "Session open", args: ["session", "open", "sess_1"] },
      { title: "Remote local-model init", args: ["local-model", "init", WORKER_ID] },
      {
        title: "Root SSH disallowed",
        args: ["agent", "add", "--host", "10.0.0.10", "--user", "root", "--name", "Bad"],
      },
      {
        title: "Non-loopback VNC listen",
        args: ["share", "open", WORKER_ID, "--mode", "vnc", "--listen", "0.0.0.0:6080"],
      },
      {
        title: "Out-of-range assistance TTL",
        args: ["assistance", "open", GRANT_ID, "--ttl", "9999"],
      },
      {
        title: "Internal provider flag",
        args: ["provider", "login", "--provider", "copilot", "--session-admitted"],
      },
      {
        title: "Unsupported install provider",
        args: ["provider", "install", "--provider", "local"],
      },
      {
        title: "Unknown extra flag",
        args: ["share", "open", WORKER_ID, "--mode", "tmux", "--unknown-flag", "1"],
      },
      {
        title: "File redirection flag",
        args: ["provider", "login", "--provider", "copilot", "--output", "/tmp/out"],
      },
    ];

    for (const payload of unsupportedTerminals) {
      const res = await h.post<{ ok: boolean; error: { code: string } }>(
        "/api/terminal/open",
        payload,
      );
      expect(res.status).toBe(400);
      expect(res.data.ok).toBe(false);
      expect(res.data.error.code).toBe("invalid");
    }

    expect(h.stubCli.mutations).toHaveLength(0);
    expect(h.terminalManager.launches).toHaveLength(0);
    expect(await h.listProposals()).toHaveLength(0);
    expect(listProposalFilesOnDisk(h.storeRoot)).toHaveLength(0);

    // Direct adapter-layer enforcement (both LocalCLIAdapter and PreviewCLIAdapter reject before spawn/exec)
    const localAdapter = new LocalCLIAdapter({
      executable: "/nonexistent/agent-cli-must-not-spawn",
      configuration: "/tmp/synthetic.json",
    });
    const previewAdapter = new PreviewCLIAdapter();
    for (const adapter of [localAdapter, previewAdapter]) {
      await expect(
        adapter.mutate(
          {
            kind: "cliCommand",
            body: { arguments: ["provider", "login", "--provider", "copilot"] },
          },
          "ui_direct_protected_01",
        ),
      ).rejects.toMatchObject({ code: "invalid" });

      await expect(
        adapter.mutate(
          {
            kind: "cliCommand",
            body: { arguments: ["--config", "/tmp/other.json", "task", "create"] },
          },
          "ui_direct_config_01",
        ),
      ).rejects.toMatchObject({ code: "permission-denied" });

      await expect(
        adapter.mutate(
          { kind: "unknownKind" as unknown as Mutation["kind"], body: {} },
          "ui_direct_unknown_01",
        ),
      ).rejects.toMatchObject({ code: "invalid" });
    }
    await localAdapter.close();
    await previewAdapter.close();
  });

  it("rechecks authoritative actor mode, role, activity, binding, and epoch at dispatch", async () => {
    // 1. Mode flips from manual -> ai before dispatch for both /api/mutate and /api/terminal/open
    const hMode = await createHarness(MANUAL_FOUNDER);
    hMode.stubCli.actor.mode = "ai";
    hMode.stubCli.actor.revision += 1;

    const mutAfterFlip = await hMode.post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
      mutation: {
        kind: "cliCommand",
        body: { arguments: ["task", "create"], input: { title: "Stale manual write" } },
      },
    });
    expect(mutAfterFlip.status).toBe(403);
    expect(mutAfterFlip.data.error.code).toBe("permission-denied");

    const loginAfterFlip = await hMode.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Stale manual login",
        args: ["provider", "login", "--provider", "copilot"],
      },
    );
    expect(loginAfterFlip.status).toBe(403);
    expect(loginAfterFlip.data.error.code).toBe("permission-denied");

    const addAfterFlip = await hMode.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Stale manual agent add",
        args: ["agent", "add", "--host", "10.0.0.10", "--user", "ubuntu", "--name", "Vega"],
      },
    );
    expect(addAfterFlip.status).toBe(403);
    expect(addAfterFlip.data.error.code).toBe("permission-denied");

    expect(hMode.stubCli.mutations).toHaveLength(0);
    expect(hMode.terminalManager.launches).toHaveLength(0);
    expect(listProposalFilesOnDisk(hMode.storeRoot)).toHaveLength(0);

    // 2. Role drops (founder: true -> false) before dispatch
    const hRole = await createHarness(MANUAL_FOUNDER);
    hRole.stubCli.actor.founder = false;
    hRole.stubCli.actor.revision += 1;

    const modeAfterDrop = await hRole.post<{ ok: boolean; error: { code: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["agent", "mode", WORKER_ID], input: { mode: "manual" } },
        },
      },
    );
    expect(modeAfterDrop.status).toBe(403);
    expect(modeAfterDrop.data.error.code).toBe("permission-denied");

    const localModelAfterDrop = await hRole.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Stale Founder local-model init",
        args: ["local-model", "init"],
      },
    );
    expect(localModelAfterDrop.status).toBe(403);
    expect(localModelAfterDrop.data.error.code).toBe("permission-denied");

    // 3. Account deactivated before dispatch
    hRole.stubCli.actor.active = false;
    hRole.stubCli.actor.revision += 1;
    const shareAfterDeactivate = await hRole.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Deactivated share",
        args: ["share", "open", WORKER_ID, "--mode", "tmux"],
      },
    );
    expect(shareAfterDeactivate.status).toBe(403);
    expect(shareAfterDeactivate.data.error.code).toBe("permission-denied");

    expect(hRole.stubCli.mutations).toHaveLength(0);
    expect(hRole.terminalManager.launches).toHaveLength(0);
    expect(listProposalFilesOnDisk(hRole.storeRoot)).toHaveLength(0);

    // 4. Identity binding mismatch detected at dispatch
    const hBinding = await createHarness(MANUAL_FOUNDER);
    hBinding.stubCli.actor.id = WORKER_ID;

    const mutMismatch = await hBinding.post<{ ok: boolean; error: { code: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["task", "create"], input: { title: "Mismatched identity" } },
        },
      },
    );
    expect(mutMismatch.status).toBe(403);
    expect(mutMismatch.data.error.code).toBe("permission-denied");

    const termMismatch = await hBinding.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Mismatched identity terminal",
        args: ["share", "open", WORKER_ID, "--mode", "tmux"],
      },
    );
    expect(termMismatch.status).toBe(403);
    expect(termMismatch.data.error.code).toBe("permission-denied");

    expect(hBinding.stubCli.mutations).toHaveLength(0);
    expect(hBinding.terminalManager.launches).toHaveLength(0);

    // 5. Serialized mutationGate recheck: in-flight mode write flips Manual -> AI before queued terminal launch runs
    const hGate = await createHarness(MANUAL_FOUNDER);
    let releaseFirstWrite!: () => void;
    let firstWriteEntered!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => {
      firstWriteEntered = resolve;
    });
    const firstWriteBlocked = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });

    hGate.stubCli.onMutate = async (mutation, opId) => {
      firstWriteEntered();
      await firstWriteBlocked;
      hGate.stubCli.actor.mode = "ai";
      hGate.stubCli.actor.revision += 1;
      return { data: { id: opId, kind: mutation.kind }, operation_id: opId, warnings: [] };
    };

    const modeWritePromise = hGate.post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "mode",
        target: FOUNDER_ID,
        body: { mode: "ai", reason: "Resume AI mode during gate check" },
      },
    });
    await firstWriteStarted;

    const queuedTerminalPromise = hGate.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Queued provider login",
        args: ["provider", "login", "--provider", "copilot"],
      },
    );
    await new Promise((r) => setTimeout(r, 50));

    releaseFirstWrite();
    const [modeRes, queuedTermRes] = await Promise.all([modeWritePromise, queuedTerminalPromise]);
    expect(modeRes.status).toBe(200);
    expect(queuedTermRes.status).toBe(403);
    expect(queuedTermRes.data.error.code).toBe("permission-denied");
    expect(hGate.terminalManager.launches).toHaveLength(0);

    // 6. Disconnect closes open terminals and invalidates queued terminal launches
    const hDisconnect = await createHarness(MANUAL_FOUNDER);
    const opened = await hDisconnect.post<{ ok: boolean; session: TerminalSessionInfo }>(
      "/api/terminal/open",
      {
        title: "Open before disconnect",
        args: ["share", "open", WORKER_ID, "--mode", "tmux"],
      },
    );
    expect(opened.status).toBe(200);
    expect(hDisconnect.terminalManager.launches).toHaveLength(1);

    let entered2!: () => void;
    let release2!: () => void;
    const started2 = new Promise<void>((resolve) => {
      entered2 = resolve;
    });
    const blocked2 = new Promise<void>((resolve) => {
      release2 = resolve;
    });
    hDisconnect.stubCli.onMutate = async (mutation, opId) => {
      entered2();
      await blocked2;
      return { data: { id: opId, kind: mutation.kind }, operation_id: opId, warnings: [] };
    };

    const write2 = hDisconnect.post("/api/mutate", {
      mutation: { kind: "taskCreate", body: { title: "In flight before disconnect" } },
    });
    await started2;

    const queuedAfterDisconnect = hDisconnect.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Queued across disconnect",
        args: ["share", "open", WORKER_ID, "--mode", "tmux"],
      },
    );
    await new Promise((r) => setTimeout(r, 50));

    const closeAllBefore = hDisconnect.terminalManager.closeAllCount;
    await hDisconnect.server.disconnect();
    expect(hDisconnect.terminalManager.closeAllCount).toBeGreaterThan(closeAllBefore);

    release2();
    const [, termAfterDisconnect] = await Promise.all([write2, queuedAfterDisconnect]);
    expect(termAfterDisconnect.status).toBe(403);
    expect(termAfterDisconnect.data.error.code).toBe("permission-denied");
    expect(hDisconnect.terminalManager.launches).toHaveLength(1);

    // 7. Disconnect mid-status-refresh denies terminal launch before spawn
    const hMidRefresh = await createHarness(MANUAL_FOUNDER);
    hMidRefresh.stubCli.onStatusQuery = async () => {
      await hMidRefresh.server.disconnect();
    };
    const midRefreshLaunch = await hMidRefresh.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Mid-refresh disconnect",
        args: ["share", "open", WORKER_ID, "--mode", "tmux"],
      },
    );
    expect(midRefreshLaunch.status).toBe(403);
    expect(midRefreshLaunch.data.error.code).toBe("permission-denied");
    expect(hMidRefresh.terminalManager.launches).toHaveLength(0);
  });

  it("preserves allowed reads, canonical cliCommand writes, authorized protected flows, and preview mode", async () => {
    // 1. Manual Founder: allowed reads, allowed cliCommand writes, and all protected flows
    const manualFounder = await createHarness(MANUAL_FOUNDER);
    for (const q of [{ kind: "status" }, { kind: "tasks" }, { kind: "agents" }] as ReadQuery[]) {
      const res = await manualFounder.post<{ ok: boolean }>("/api/query", q);
      expect(res.status).toBe(200);
      expect(res.data.ok).toBe(true);
    }

    const cliTask = await manualFounder.post<{ ok: boolean; proposal: ProposalRecord }>(
      "/api/mutate",
      {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["task", "create"], input: { title: "Canonical CLI task" } },
        },
      },
    );
    expect(cliTask.status).toBe(200);
    expect(cliTask.data.proposal.mutation.kind).toBe("taskCreate");
    expect(manualFounder.stubCli.mutations[0].mutation).toMatchObject({
      kind: "taskCreate",
      body: { title: "Canonical CLI task" },
    });

    const cliWsBind = await manualFounder.post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "cliCommand",
        body: { arguments: ["workspace", "bind", "--path", "/tmp/ws", "--allow-tools"] },
      },
    });
    expect(cliWsBind.status).toBe(200);
    expect(manualFounder.stubCli.mutations[1].mutation).toMatchObject({
      kind: "workspaceBind",
      body: { path: "/tmp/ws", allow_tools: true },
    });

    const cliDiag = await manualFounder.post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "cliCommand",
        body: { arguments: ["agent", "diagnose", WORKER_ID, "--refresh"] },
      },
    });
    expect(cliDiag.status).toBe(200);
    expect(manualFounder.stubCli.mutations[2].mutation).toMatchObject({
      kind: "diagnosticRefresh",
      target: WORKER_ID,
    });

    const cliRemoteLocalModel = await manualFounder.post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "cliCommand",
        body: { arguments: ["local-model", "init", WORKER_ID], input: { quantized: true } },
      },
    });
    expect(cliRemoteLocalModel.status).toBe(200);
    expect(manualFounder.stubCli.mutations[3].mutation).toMatchObject({
      kind: "localModelInit",
      target: WORKER_ID,
    });

    const founderTerminals: Array<{ args: string[]; expectedArgs: string[] }> = [
      {
        args: [
          "agent",
          "add",
          "--host",
          "10.0.0.10",
          "--user",
          "ubuntu",
          "--name",
          "Vega",
          "--port",
          "2222",
          "--via-foundation",
        ],
        expectedArgs: [
          "agent",
          "add",
          "--host",
          "10.0.0.10",
          "--user",
          "ubuntu",
          "--name",
          "Vega",
          "--port",
          "2222",
          "--via-foundation",
        ],
      },
      {
        args: ["share", "open", WORKER_ID, "--mode", "tmux"],
        expectedArgs: ["share", "open", WORKER_ID, "--mode", "tmux"],
      },
      {
        args: [
          "share",
          "open",
          WORKER_ID,
          "--mode",
          "vnc",
          "--viewer",
          "browser",
          "--listen",
          "127.0.0.1:0",
          "--assets-dir",
          "/opt/novnc",
        ],
        expectedArgs: [
          "share",
          "open",
          WORKER_ID,
          "--mode",
          "vnc",
          "--viewer",
          "browser",
          "--listen",
          "127.0.0.1:0",
          "--assets-dir",
          "/opt/novnc",
        ],
      },
      {
        args: ["assistance", "open", GRANT_ID, "--ttl", "300"],
        expectedArgs: ["assistance", "open", GRANT_ID, "--ttl", "300"],
      },
      {
        args: ["provider", "login", "--provider", "antigravity", "--flow", "oauth"],
        expectedArgs: ["provider", "login", "--provider", "antigravity", "--flow", "oauth"],
      },
      {
        args: ["provider", "login", "--provider", "antigravity", "--oauth"],
        expectedArgs: ["provider", "login", "--provider", "antigravity", "--oauth"],
      },
      {
        args: ["provider", "install", "--provider", "copilot"],
        expectedArgs: ["provider", "install", "--provider", "copilot"],
      },
      {
        args: ["provider", "update", "--provider", "codex"],
        expectedArgs: ["provider", "update", "--provider", "codex"],
      },
      {
        args: ["local-model", "init"],
        expectedArgs: ["local-model", "init"],
      },
    ];

    for (const tc of founderTerminals) {
      const res = await manualFounder.post<{ ok: boolean; session: TerminalSessionInfo }>(
        "/api/terminal/open",
        { title: "Founder protected flow", args: tc.args },
      );
      expect(res.status).toBe(200);
      expect(res.data.ok).toBe(true);
      const last = manualFounder.terminalManager.launches.at(-1)!;
      expect(last.options.args).toEqual(tc.expectedArgs);
      expect(last.options.preview).toBe(false);
    }

    // 2. AI-mode Founder: reads, allowed AI-mode cliCommands (mode switch + refresh), share open, local-model init
    const aiFounder = await createHarness(AI_FOUNDER);
    const aiRead = await aiFounder.post<{ ok: boolean }>("/api/query", { kind: "tasks" });
    expect(aiRead.status).toBe(200);

    const aiShare = await aiFounder.post<{ ok: boolean }>("/api/terminal/open", {
      title: "AI Founder share",
      args: ["share", "open", WORKER_ID, "--mode", "tmux"],
    });
    expect(aiShare.status).toBe(200);

    const aiLocalModel = await aiFounder.post<{ ok: boolean }>("/api/terminal/open", {
      title: "AI Founder local-model init",
      args: ["local-model", "init"],
    });
    expect(aiLocalModel.status).toBe(200);

    const aiPauseToManual = await aiFounder.post<{
      ok: boolean;
      snapshot: { actor?: { mode: string } };
    }>("/api/mutate", {
      mutation: {
        kind: "cliCommand",
        body: {
          arguments: ["agent", "mode", FOUNDER_ID],
          input: { mode: "manual", reason: "Pause self to manual mode" },
        },
      },
    });
    expect(aiPauseToManual.status).toBe(200);
    expect(aiPauseToManual.data.snapshot.actor?.mode).toBe("manual");

    // 3. Manual Delegate & AI Delegate: reads, allowed writes, and authorized sharing/assistance flows
    const manualDelegate = await createHarness(MANUAL_DELEGATE);
    const delRead = await manualDelegate.post<{ ok: boolean }>("/api/query", { kind: "tasks" });
    expect(delRead.status).toBe(200);

    const delNote = await manualDelegate.post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "cliCommand",
        body: {
          arguments: ["note", "set"],
          input: {
            scope: "project",
            project_id: PROJECT_ID,
            content: "Delegate project note",
            reason: "Update project note",
          },
        },
      },
    });
    expect(delNote.status).toBe(200);

    const delShare = await manualDelegate.post<{ ok: boolean }>("/api/terminal/open", {
      title: "Manual Delegate share",
      args: ["share", "open", WORKER_ID, "--mode", "tmux"],
    });
    expect(delShare.status).toBe(200);

    const delAssist = await manualDelegate.post<{ ok: boolean }>("/api/terminal/open", {
      title: "Manual Delegate assistance",
      args: ["assistance", "open", GRANT_ID, "--ttl", "300"],
    });
    expect(delAssist.status).toBe(200);

    const aiDelegate = await createHarness(AI_DELEGATE);
    const aiDelRead = await aiDelegate.post<{ ok: boolean }>("/api/query", { kind: "agents" });
    expect(aiDelRead.status).toBe(200);

    const aiDelMsgRead = await aiDelegate.post<{ ok: boolean }>("/api/mutate", {
      mutation: { kind: "cliCommand", body: { arguments: ["message", "read", MSG_ID] } },
    });
    expect(aiDelMsgRead.status).toBe(200);

    const aiDelRoomRead = await aiDelegate.post<{ ok: boolean }>("/api/mutate", {
      mutation: { kind: "cliCommand", body: { arguments: ["room", "message-read", RMSG_ID] } },
    });
    expect(aiDelRoomRead.status).toBe(200);

    const aiDelFileDownloaded = await aiDelegate.post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "cliCommand",
        body: { arguments: ["file", "downloaded", FILE_ID, "--path", "/tmp/report.txt"] },
      },
    });
    expect(aiDelFileDownloaded.status).toBe(200);

    const aiDelShare = await aiDelegate.post<{ ok: boolean }>("/api/terminal/open", {
      title: "AI Delegate share",
      args: ["share", "open", WORKER_ID, "--mode", "tmux"],
    });
    expect(aiDelShare.status).toBe(200);

    // 4. Connected Preview Mode preserves authorized protected terminal flows while denying unauthorized ones
    const preview = await createHarness(MANUAL_FOUNDER, { preview: true });
    const previewOk = await preview.post<{ ok: boolean; session: TerminalSessionInfo }>(
      "/api/terminal/open",
      {
        title: "Preview provider login",
        args: ["provider", "login", "--provider", "copilot"],
      },
    );
    expect(previewOk.status).toBe(200);
    expect(preview.terminalManager.launches[0].options).toMatchObject({
      executable: "agent-cli",
      preview: true,
      args: ["provider", "login", "--provider", "copilot"],
    });

    const previewBad = await preview.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Preview arbitrary command",
        args: ["status"],
      },
    );
    expect(previewBad.status).toBe(400);
    expect(previewBad.data.error.code).toBe("invalid");

    const previewProtectedMut = await preview.post<{ ok: boolean; error: { code: string } }>(
      "/api/mutate",
      {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["provider", "login", "--provider", "copilot"] },
        },
      },
    );
    expect(previewProtectedMut.status).toBe(400);
    expect(previewProtectedMut.data.error.code).toBe("invalid");
  });

  it("allows exact --version only on authorized provider install terminal launches while denying global, unrelated, and generic-mutation uses", async () => {
    const manualFounder = await createHarness(MANUAL_FOUNDER);

    // 1. Authorized Manual Founder version-pinned provider installs reach stub terminal dispatch with exact canonical args
    const allowedInstalls: Array<{ args: string[]; expectedArgs: string[] }> = [
      {
        args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
        expectedArgs: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
      },
      {
        args: ["provider", "install", "--provider", "antigravity", "--version=1.6.4"],
        expectedArgs: ["provider", "install", "--provider", "antigravity", "--version", "1.6.4"],
      },
      {
        args: ["provider", "install", "--version", "0.180.0", "--provider", "codex"],
        expectedArgs: ["provider", "install", "--provider", "codex", "--version", "0.180.0"],
      },
      {
        args: ["provider", "install", "--version", "1.2.3"],
        expectedArgs: ["provider", "install", "--version", "1.2.3"],
      },
    ];

    for (const tc of allowedInstalls) {
      const res = await manualFounder.post<{ ok: boolean; session: TerminalSessionInfo }>(
        "/api/terminal/open",
        { title: "Install pinned provider", args: tc.args },
      );
      expect(res.status).toBe(200);
      expect(res.data.ok).toBe(true);
      const last = manualFounder.terminalManager.launches.at(-1)!;
      expect(last.options.args).toEqual(tc.expectedArgs);
      expect(last.options.preview).toBe(false);
    }
    const allowedLaunchCount = manualFounder.terminalManager.launches.length;
    expect(allowedLaunchCount).toBe(allowedInstalls.length);

    // 2. Global --version, unrelated commands using --version, and malformed provider install --version stay denied on /api/terminal/open
    const deniedTerminalCases: Array<{ args: string[]; status: number; code: string }> = [
      { args: ["--version"], status: 400, code: "invalid" },
      { args: ["-version"], status: 400, code: "invalid" },
      {
        args: ["--version", "provider", "install", "--provider", "copilot"],
        status: 400,
        code: "invalid",
      },
      {
        args: ["provider", "--version", "install", "--provider", "copilot"],
        status: 400,
        code: "invalid",
      },
      {
        args: ["provider", "update", "--provider", "copilot", "--version", "1.2.3"],
        status: 400,
        code: "invalid",
      },
      {
        args: ["provider", "login", "--provider", "copilot", "--version", "1.2.3"],
        status: 400,
        code: "invalid",
      },
      {
        args: ["share", "open", WORKER_ID, "--mode", "tmux", "--version", "1.2.3"],
        status: 400,
        code: "invalid",
      },
      {
        args: ["assistance", "open", GRANT_ID, "--ttl", "300", "--version", "1.2.3"],
        status: 400,
        code: "invalid",
      },
      {
        args: [
          "agent",
          "add",
          "--host",
          "10.0.0.10",
          "--user",
          "ubuntu",
          "--name",
          "Vega",
          "--version",
          "1.2.3",
        ],
        status: 400,
        code: "invalid",
      },
      {
        args: ["local-model", "init", "--version", "1.2.3"],
        status: 400,
        code: "invalid",
      },
      {
        args: ["provider", "install", "--provider", "copilot", "--version"],
        status: 400,
        code: "invalid",
      },
      {
        args: ["provider", "install", "--provider", "copilot", "--version="],
        status: 400,
        code: "invalid",
      },
      {
        args: ["provider", "install", "--provider", "copilot", "--version", "-1.2.3"],
        status: 400,
        code: "invalid",
      },
      {
        args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3 --extra"],
        status: 400,
        code: "invalid",
      },
      {
        args: [
          "provider",
          "install",
          "--provider",
          "copilot",
          "--version",
          "1.2.3",
          "--version",
          "1.2.4",
        ],
        status: 400,
        code: "invalid",
      },
      {
        args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3", "--help"],
        status: 400,
        code: "invalid",
      },
      {
        args: [
          "provider",
          "install",
          "--provider",
          "copilot",
          "--version",
          "1.2.3",
          "--config",
          "/tmp/other.json",
        ],
        status: 403,
        code: "permission-denied",
      },
    ];

    for (const tc of deniedTerminalCases) {
      const res = await manualFounder.post<{ ok: boolean; error: { code: string } }>(
        "/api/terminal/open",
        { title: "Denied version flow", args: tc.args },
      );
      expect(res.status).toBe(tc.status);
      expect(res.data.ok).toBe(false);
      expect(res.data.error.code).toBe(tc.code);
    }
    expect(manualFounder.terminalManager.launches).toHaveLength(allowedLaunchCount);

    // 3. Generic install mutations (including version-pinned), global --version, and unrelated commands using --version stay denied on /api/mutate
    const deniedMutateArgs: string[][] = [
      ["provider", "install", "--provider", "copilot"],
      ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
      ["provider", "install", "--provider", "copilot", "--version=1.2.3"],
      ["--version"],
      ["--version", "provider", "install", "--provider", "copilot"],
      ["task", "create", "--version"],
      ["task", "create", "--version", "1.2.3"],
      ["workspace", "bind", "--path", "/tmp/ws", "--version", "1.2.3"],
      ["file", "downloaded", FILE_ID, "--version", "1.2.3"],
    ];

    for (const args of deniedMutateArgs) {
      const res = await manualFounder.post<{ ok: boolean; error: { code: string } }>(
        "/api/mutate",
        {
          mutation: {
            kind: "cliCommand",
            body: { arguments: args },
          },
        },
      );
      expect(res.status).toBe(400);
      expect(res.data.ok).toBe(false);
      expect(res.data.error.code).toBe("invalid");
    }
    expect(manualFounder.stubCli.mutations).toHaveLength(0);
    expect(await manualFounder.listProposals()).toHaveLength(0);
    expect(listProposalFilesOnDisk(manualFounder.storeRoot)).toHaveLength(0);

    // 4. Version-pinned provider install still enforces Founder role, Manual mode, and connection prerequisites
    for (const [actor, expectedStatus, expectedCode] of [
      [AI_FOUNDER, 403, "permission-denied"],
      [MANUAL_DELEGATE, 403, "permission-denied"],
    ] as const) {
      const h = await createHarness(actor);
      const termRes = await h.post<{ ok: boolean; error: { code: string } }>("/api/terminal/open", {
        title: "Unauthorized pinned install",
        args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
      });
      expect(termRes.status).toBe(expectedStatus);
      expect(termRes.data.ok).toBe(false);
      expect(termRes.data.error.code).toBe(expectedCode);

      const mutRes = await h.post<{ ok: boolean; error: { code: string } }>("/api/mutate", {
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"] },
        },
      });
      expect(mutRes.status).toBe(expectedStatus);
      expect(mutRes.data.ok).toBe(false);
      expect(mutRes.data.error.code).toBe(expectedCode);
      expect(h.terminalManager.launches).toHaveLength(0);
      expect(h.stubCli.mutations).toHaveLength(0);
    }

    const disconnected = await createHarness(MANUAL_FOUNDER, { autoConnect: false });
    const discRes = await disconnected.post<{ ok: boolean; error: { code: string } }>(
      "/api/terminal/open",
      {
        title: "Disconnected pinned install",
        args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
      },
    );
    expect(discRes.status).toBe(400);
    expect(discRes.data.error.code).toBe("prerequisite");
    expect(disconnected.terminalManager.launches).toHaveLength(0);
  });

  it("rejects empty, whitespace, overlong, NUL, and invalid-mode requests before CLI dispatch or proposal creation", async () => {
    const founder = await createHarness(MANUAL_FOUNDER);

    const invalidCases: Array<{ label: string; mutation: Mutation; expectedMessage: RegExp }> = [
      {
        label: "typed pause missing reason",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "manual" } },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed pause empty reason",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "manual", reason: "" } },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed pause whitespace reason",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "manual", reason: "  \t\n  " } },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed pause U+0085-only reason",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "manual", reason: "\u0085" } },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed pause mixed server whitespace reason",
        mutation: {
          kind: "mode",
          target: WORKER_ID,
          body: { mode: "manual", reason: " \t\u0085\u00A0\u2003\u2028\u2029\u3000\n " },
        },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed resume empty reason",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "ai", reason: "" } },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed resume whitespace reason",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "ai", reason: "   " } },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed resume U+0085-only reason",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "ai", reason: "\u0085" } },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed resume mixed server whitespace reason",
        mutation: {
          kind: "mode",
          target: WORKER_ID,
          body: { mode: "ai", reason: "\u0085 \t\r\n\u00A0\u2003\u3000" },
        },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed NUL byte reason",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "manual", reason: "bad\0reason" } },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed >8192 byte reason",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "ai", reason: "a".repeat(8193) } },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "typed invalid mode value",
        mutation: { kind: "mode", target: WORKER_ID, body: { mode: "paused", reason: "Valid reason" } },
        expectedMessage: /mode must be ai or manual/i,
      },
      {
        label: "cliCommand pause blank reason",
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["agent", "mode", WORKER_ID], input: { mode: "manual", reason: "   " } },
        },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "cliCommand pause U+0085-only reason",
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["agent", "mode", WORKER_ID], input: { mode: "manual", reason: "\u0085" } },
        },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "cliCommand pause mixed server whitespace reason",
        mutation: {
          kind: "cliCommand",
          body: {
            arguments: ["agent", "mode", WORKER_ID],
            input: { mode: "manual", reason: " \t\u0085\u00A0\u3000\n " },
          },
        },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "cliCommand resume blank reason",
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["agent", "mode", WORKER_ID], input: { mode: "ai", reason: "" } },
        },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "cliCommand resume U+0085-only reason",
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["agent", "mode", WORKER_ID], input: { mode: "ai", reason: "\u0085" } },
        },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
      {
        label: "cliCommand resume mixed server whitespace reason",
        mutation: {
          kind: "cliCommand",
          body: {
            arguments: ["agent", "mode", WORKER_ID],
            input: { mode: "ai", reason: "\u0085\u2003 \t\n" },
          },
        },
        expectedMessage: /mode request reason is empty, too long, or contains a NUL byte/i,
      },
    ];

    for (const tc of invalidCases) {
      const res = await founder.post<{ ok: boolean; error: { code: string; message: string } }>(
        "/api/mutate",
        { mutation: tc.mutation },
      );
      expect(res.status, tc.label).toBe(400);
      expect(res.data.ok, tc.label).toBe(false);
      expect(res.data.error.code, tc.label).toBe("invalid");
      expect(res.data.error.message, tc.label).toMatch(tc.expectedMessage);
    }

    expect(founder.stubCli.mutations).toHaveLength(0);
    expect(await founder.listProposals()).toHaveLength(0);
    expect(listProposalFilesOnDisk(founder.storeRoot)).toHaveLength(0);

    // Valid pause and resume dispatch once each
    const pauseRes = await founder.post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "mode",
        target: WORKER_ID,
        revision: 3,
        body: { mode: "manual", reason: "Pause worker for release verification" },
      },
    });
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.data.ok).toBe(true);

    const resumeRes = await founder.post<{ ok: boolean }>("/api/mutate", {
      mutation: {
        kind: "mode",
        target: WORKER_ID,
        revision: 4,
        body: { mode: "ai", reason: "Resume worker after verification" },
      },
    });
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.data.ok).toBe(true);

    expect(founder.stubCli.mutations).toHaveLength(2);
    expect(founder.stubCli.mutations[0].mutation.body).toEqual({
      mode: "manual",
      reason: "Pause worker for release verification",
    });
    expect(founder.stubCli.mutations[1].mutation.body).toEqual({
      mode: "ai",
      reason: "Resume worker after verification",
    });
  });
});
