// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FoundationLocalServer } from "../server/appServer";
import type { AgentCLIAdapter } from "../server/cliClient";
import type {
  TerminalSessionInfo,
  TerminalSessionManager,
  TerminalSessionOptions,
  TerminalStreamMessage,
} from "../server/terminalManager";
import { checkTerminalLaunchPolicy } from "../shared/commandPolicy";
import {
  buildProviderSetupLaunch,
  isValidProviderVersion,
  type InstallableProviderId,
} from "../shared/providerSetup";
import type {
  AgentSnapshot,
  CLIResponse,
  IdentityBinding,
  JSONObject,
  Mutation,
  ObservationEvent,
  ReadQuery,
} from "../shared/types";

const FOUNDER_ID = "agent_11111111111111111111111111111111";

const MANUAL_FOUNDER_ACTOR: AgentSnapshot = {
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
};

class StubCLIAdapter implements AgentCLIAdapter {
  private binding: IdentityBinding = {
    instance_id: "inst_provider_setup_test",
    agent_id: FOUNDER_ID,
    device_id: "dev_founder",
    generation: 1,
  };
  private listeners = new Set<(event: ObservationEvent) => void>();

  public async query(q: ReadQuery): Promise<CLIResponse> {
    switch (q.kind) {
      case "version":
        return { data: { api_version: 2, schema_version: 2, version: "0.3.87" }, warnings: [] };
      case "help":
        return { data: { commands: ["provider", "local-model", "status"] }, warnings: [] };
      case "identity":
        return { data: this.binding as unknown as JSONObject, warnings: [] };
      case "status":
        return {
          data: {
            agent: {
              id: MANUAL_FOUNDER_ACTOR.id,
              name: MANUAL_FOUNDER_ACTOR.name,
              mode: MANUAL_FOUNDER_ACTOR.mode,
              revision: MANUAL_FOUNDER_ACTOR.revision,
              founder: MANUAL_FOUNDER_ACTOR.founder,
              active: MANUAL_FOUNDER_ACTOR.active,
              banned: false,
            },
          },
          warnings: [],
        };
      default:
        return { data: { items: [] }, warnings: [] };
    }
  }

  public async mutate(_mutation: Mutation, operationId: string): Promise<CLIResponse> {
    return { data: { ok: true }, operation_id: operationId, warnings: [] };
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
  private seq = 0;

  public createSession(options: TerminalSessionOptions): TerminalSessionInfo {
    this.seq += 1;
    const id = `stub_prov_term_${this.seq}`;
    this.launches.push({ id, options: { ...options, args: [...options.args] } });
    return { id, title: options.title, active: true };
  }

  public attach(_id: string, _listener: (msg: TerminalStreamMessage) => void): () => void {
    return () => {};
  }

  public writeInput(_id: string, _data: string): void {}
  public closeSession(_id: string): void {}
  public closeAll(): void {}
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startStubServer() {
  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "fdn-provider-setup-"));
  const stubCli = new StubCLIAdapter();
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

  await server.connect({
    preview: false,
    settings: {
      executable: "/usr/local/bin/agent-cli",
      configuration: "",
    },
  });

  const postTerminal = async (body: unknown) => {
    const res = await fetch(`${bound.url}/api/terminal/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as {
      ok: boolean;
      session?: TerminalSessionInfo;
      error?: { code: string; message: string };
    };
    return { status: res.status, data };
  };

  return { server, terminalManager, postTerminal };
}

describe("provider setup CLI option alignment with fdn 0.3.87", () => {
  it("validates exact semantic versions matching fdn provider install rules", () => {
    expect(isValidProviderVersion("1.2.3")).toBe(true);
    expect(isValidProviderVersion("0.180.0")).toBe(true);
    expect(isValidProviderVersion("1.6.4-beta.1")).toBe(true);
    expect(isValidProviderVersion("1.6.4+build.2")).toBe(true);

    for (const invalid of [
      undefined,
      "",
      "   ",
      "latest",
      "v1.2.3",
      "1.2",
      "-1.2.3",
      "1.2.3-",
      "1.2.3+",
      "1.2.3 --extra",
      " 1.2.3 ",
      "1.2.3/foo",
    ]) {
      expect(isValidProviderVersion(invalid)).toBe(false);
    }
  });

  it("builds exact supported commands for update, versioned install, Antigravity OAuth, ordinary login, and local init", () => {
    const installables: InstallableProviderId[] = ["copilot", "codex", "antigravity"];

    for (const provider of installables) {
      const updateBuilt = buildProviderSetupLaunch({ provider, action: "update" });
      expect(updateBuilt.ok).toBe(true);
      if (updateBuilt.ok) {
        expect(updateBuilt.launch.command).toEqual(["provider", "update", "--provider", provider]);
      }

      const installBuilt = buildProviderSetupLaunch({
        provider,
        action: "install",
        version: " 1.2.3 ",
      });
      expect(installBuilt.ok).toBe(true);
      if (installBuilt.ok) {
        expect(installBuilt.launch.command).toEqual([
          "provider",
          "install",
          "--provider",
          provider,
          "--version",
          "1.2.3",
        ]);
      }

      const missingVersion = buildProviderSetupLaunch({
        provider,
        action: "install",
        version: "   ",
      });
      expect(missingVersion.ok).toBe(false);

      const latestVersion = buildProviderSetupLaunch({
        provider,
        action: "install",
        version: "latest",
      });
      expect(latestVersion.ok).toBe(false);

      const loginBuilt = buildProviderSetupLaunch({ provider, action: "login" });
      expect(loginBuilt.ok).toBe(true);
      if (loginBuilt.ok) {
        expect(loginBuilt.launch.command).toEqual(["provider", "login", "--provider", provider]);
      }
    }

    const oauthBuilt = buildProviderSetupLaunch({
      provider: "antigravity",
      action: "login",
      oauth: true,
    });
    expect(oauthBuilt.ok).toBe(true);
    if (oauthBuilt.ok) {
      expect(oauthBuilt.launch.command).toEqual([
        "provider",
        "login",
        "--provider",
        "antigravity",
        "--oauth",
      ]);
      expect(oauthBuilt.launch.command).not.toContain("--flow");
    }

    const nonAntigravityOAuth = buildProviderSetupLaunch({
      provider: "copilot",
      action: "login",
      oauth: true,
    });
    expect(nonAntigravityOAuth.ok).toBe(false);

    const localInit = buildProviderSetupLaunch({ provider: "local", action: "init" });
    expect(localInit.ok).toBe(true);
    if (localInit.ok) {
      expect(localInit.launch.command).toEqual(["local-model", "init"]);
    }
  });

  it("enforces fdn 0.3.87 option rules in checkTerminalLaunchPolicy", () => {
    expect(
      checkTerminalLaunchPolicy(MANUAL_FOUNDER_ACTOR, {
        title: "Install without version",
        args: ["provider", "install", "--provider", "copilot"],
      }),
    ).toMatchObject({ allowed: false, code: "invalid", status: 400 });

    expect(
      checkTerminalLaunchPolicy(MANUAL_FOUNDER_ACTOR, {
        title: "Install latest invalid",
        args: ["provider", "install", "--provider", "copilot", "--version", "latest"],
      }),
    ).toMatchObject({ allowed: false, code: "invalid", status: 400 });

    expect(
      checkTerminalLaunchPolicy(MANUAL_FOUNDER_ACTOR, {
        title: "Install pinned version",
        args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
      }),
    ).toMatchObject({
      allowed: true,
      commandKind: "providerInstall",
      args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
    });

    expect(
      checkTerminalLaunchPolicy(MANUAL_FOUNDER_ACTOR, {
        title: "Update latest",
        args: ["provider", "update", "--provider", "copilot"],
      }),
    ).toMatchObject({
      allowed: true,
      commandKind: "providerUpdate",
      args: ["provider", "update", "--provider", "copilot"],
    });

    expect(
      checkTerminalLaunchPolicy(MANUAL_FOUNDER_ACTOR, {
        title: "Antigravity OAuth",
        args: ["provider", "login", "--provider", "antigravity", "--oauth"],
      }),
    ).toMatchObject({
      allowed: true,
      commandKind: "providerLogin",
      args: ["provider", "login", "--provider", "antigravity", "--oauth"],
    });

    expect(
      checkTerminalLaunchPolicy(MANUAL_FOUNDER_ACTOR, {
        title: "Unsupported --flow flag",
        args: ["provider", "login", "--provider", "antigravity", "--flow", "oauth"],
      }),
    ).toMatchObject({ allowed: false, code: "invalid", status: 400 });

    for (const flag of ["--oauth", "--gemini-api-key", "--clear-api-key"]) {
      expect(
        checkTerminalLaunchPolicy(MANUAL_FOUNDER_ACTOR, {
          title: `Antigravity-only ${flag} on copilot`,
          args: ["provider", "login", "--provider", "copilot", flag],
        }),
      ).toMatchObject({ allowed: false, code: "invalid", status: 400 });
    }

    for (const provider of ["codex", "copilot", "antigravity", "local"]) {
      expect(
        checkTerminalLaunchPolicy(MANUAL_FOUNDER_ACTOR, {
          title: `Ordinary login ${provider}`,
          args: ["provider", "login", "--provider", provider],
        }),
      ).toMatchObject({
        allowed: true,
        commandKind: "providerLogin",
        args: ["provider", "login", "--provider", provider],
      });
    }
  });

  it("captures exact stub terminal launches over /api/terminal/open and rejects unsupported flags", async () => {
    const { terminalManager, postTerminal } = await startStubServer();

    const acceptedCases: Array<{ title: string; args: string[]; expectedArgs: string[] }> = [
      {
        title: "Install copilot 1.2.3",
        args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
        expectedArgs: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
      },
      {
        title: "Install codex 0.180.0",
        args: ["provider", "install", "--provider", "codex", "--version", "0.180.0"],
        expectedArgs: ["provider", "install", "--provider", "codex", "--version", "0.180.0"],
      },
      {
        title: "Install antigravity 1.6.4",
        args: ["provider", "install", "--provider", "antigravity", "--version", "1.6.4"],
        expectedArgs: ["provider", "install", "--provider", "antigravity", "--version", "1.6.4"],
      },
      {
        title: "Update copilot latest",
        args: ["provider", "update", "--provider", "copilot"],
        expectedArgs: ["provider", "update", "--provider", "copilot"],
      },
      {
        title: "Update codex latest",
        args: ["provider", "update", "--provider", "codex"],
        expectedArgs: ["provider", "update", "--provider", "codex"],
      },
      {
        title: "Update antigravity latest",
        args: ["provider", "update", "--provider", "antigravity"],
        expectedArgs: ["provider", "update", "--provider", "antigravity"],
      },
      {
        title: "Antigravity Google OAuth",
        args: ["provider", "login", "--provider", "antigravity", "--oauth"],
        expectedArgs: ["provider", "login", "--provider", "antigravity", "--oauth"],
      },
      {
        title: "Ordinary copilot login",
        args: ["provider", "login", "--provider", "copilot"],
        expectedArgs: ["provider", "login", "--provider", "copilot"],
      },
      {
        title: "Ordinary codex login",
        args: ["provider", "login", "--provider", "codex"],
        expectedArgs: ["provider", "login", "--provider", "codex"],
      },
      {
        title: "Ordinary antigravity login",
        args: ["provider", "login", "--provider", "antigravity"],
        expectedArgs: ["provider", "login", "--provider", "antigravity"],
      },
    ];

    for (const tc of acceptedCases) {
      const res = await postTerminal({ title: tc.title, args: tc.args });
      expect(res.status).toBe(200);
      expect(res.data.ok).toBe(true);
      const launched = terminalManager.launches.at(-1)!;
      expect(launched.options.args).toEqual(tc.expectedArgs);
      expect(launched.options.args).not.toContain("--config");
    }
    expect(terminalManager.launches).toHaveLength(acceptedCases.length);

    const rejectedCases: string[][] = [
      ["provider", "install", "--provider", "copilot"],
      ["provider", "install", "--provider", "codex"],
      ["provider", "install", "--provider", "antigravity"],
      ["provider", "install", "--provider", "copilot", "--version", "latest"],
      ["provider", "install", "--provider", "antigravity", "--version", "v1.6.4"],
      ["provider", "update", "--provider", "copilot", "--version", "1.2.3"],
      ["provider", "login", "--provider", "antigravity", "--flow", "oauth"],
      ["provider", "login", "--provider", "copilot", "--oauth"],
      ["provider", "login", "--provider", "codex", "--gemini-api-key"],
      ["provider", "login", "--provider", "copilot", "--clear-api-key"],
    ];

    for (const args of rejectedCases) {
      const res = await postTerminal({ title: "Rejected provider setup", args });
      expect(res.status).toBe(400);
      expect(res.data.ok).toBe(false);
      expect(res.data.error?.code).toBe("invalid");
    }
    expect(terminalManager.launches).toHaveLength(acceptedCases.length);
  });
});
