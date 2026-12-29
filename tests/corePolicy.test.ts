import { describe, expect, it } from "vitest";
import {
  buildGlobalArgs,
  buildMutationArguments,
  buildReadArguments,
  queryKey,
  requiresProtectedTerminal,
} from "../shared/commands";
import { classifyChatAction, classifyShellCommand } from "../shared/chatCommandPolicy";
import { parseEntityId, parseEntityUrl, tokenizeEntityReferences } from "../shared/entityReference";
import {
  checkTerminalLaunchPolicy,
  checkWritePolicy,
  getManualWriteEligibility,
} from "../shared/writePolicy";
import type { AgentSnapshot } from "../shared/types";

describe("CLI commands, policies, and entity references", () => {
  it("builds exact read and mutation CLI arguments", () => {
    expect(
      buildReadArguments({
        kind: "tasks",
        project: "project_44444444444444444444444444444444",
        status: "completed",
        limit: 50,
      }),
    ).toEqual([
      "task",
      "list",
      "--project",
      "project_44444444444444444444444444444444",
      "--status",
      "completed",
      "--limit",
      "50",
    ]);

    expect(
      buildMutationArguments({
        kind: "agentAdd",
        body: { host: "10.0.0.10", user: "ubuntu", name: "Vega", port: 22, via_foundation: true },
      }),
    ).toEqual({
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
        "22",
        "--via-foundation",
      ],
      usesStdin: false,
    });

    expect(
      buildMutationArguments({
        kind: "roomSend",
        target: "room_11111111111111111111111111111111",
        body: { body: "Hello", origin: "human", response_requested: true },
      }),
    ).toEqual({
      args: ["room", "send", "room_11111111111111111111111111111111", "--input", "-"],
      usesStdin: true,
    });
    expect(
      buildMutationArguments({
        kind: "roomMessageRead",
        target: "rmsg_11111111111111111111111111111111",
      }),
    ).toEqual({
      args: ["room", "message-read", "rmsg_11111111111111111111111111111111"],
      usesStdin: false,
    });
    expect(buildMutationArguments({ kind: "status", body: { text: "Ready" } })).toEqual({
      args: ["agent", "status", "--input", "-"],
      usesStdin: true,
    });
    expect(
      buildMutationArguments({
        kind: "mentionAcknowledge",
        target: "mention_11111111111111111111111111111111",
        body: { state: "handled" },
      }),
    ).toEqual({
      args: ["mention", "acknowledge", "mention_11111111111111111111111111111111", "--input", "-"],
      usesStdin: true,
    });
    expect(
      buildMutationArguments({
        kind: "workspaceBind",
        body: { path: "/tmp/project", allow_tools: true },
      }),
    ).toEqual({
      args: ["workspace", "bind", "--path", "/tmp/project", "--allow-tools"],
      usesStdin: false,
    });

    expect(
      buildMutationArguments({
        kind: "commentAdd",
        target: "task_55555555555555555555555555555555",
        body: { body: "Top-level comment", attachment_ids: [] },
      }),
    ).toEqual({
      args: ["comment", "add", "task_55555555555555555555555555555555", "--input", "-"],
      usesStdin: true,
    });
    expect(
      buildMutationArguments({
        kind: "commentAdd",
        target: "task_55555555555555555555555555555555",
        body: {
          body: "Reply to comment",
          attachment_ids: [],
          parent_id: "comment_aaaa1111222233334444555566667777",
        },
      }),
    ).toEqual({
      args: ["comment", "add", "task_55555555555555555555555555555555", "--input", "-"],
      usesStdin: true,
    });
    expect(() =>
      buildMutationArguments({
        kind: "commentAdd",
        target: "task_55555555555555555555555555555555",
        body: {
          body: "Invalid worklog reply",
          attachment_ids: [],
          parent_id: "worklog_dddd1111222233334444555566667777",
        },
      }),
    ).toThrow(/comment/i);
    expect(() =>
      buildMutationArguments({
        kind: "commentAdd",
        target: "task_55555555555555555555555555555555",
        body: {
          body: "Invalid run reply",
          attachment_ids: [],
          parent_id: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
      }),
    ).toThrow(/comment/i);
    expect(() =>
      buildMutationArguments({
        kind: "worklog",
        target: "task_55555555555555555555555555555555",
        body: {
          body: "Worklog with invalid parent",
          parent_id: "comment_aaaa1111222233334444555566667777",
        },
      }),
    ).toThrow(/parent/i);

    expect(queryKey({ kind: "files", archived: false })).toBe(queryKey({ kind: "files" }));
    expect(queryKey({ kind: "roomMessages", id: "room_1", limit: 0 })).toBe(
      queryKey({ kind: "roomMessages", id: "room_1" }),
    );
    expect(
      buildGlobalArgs(
        { executable: "/usr/local/bin/agent-cli", configuration: "/etc/fdn/config.json" },
        ["task", "create", "--input", "-"],
        { operationId: "ui_test_123", revision: 4 },
      ),
    ).toEqual([
      "--json",
      "--non-interactive",
      "--timeout",
      "30",
      "--config",
      "/etc/fdn/config.json",
      "--operation-id",
      "ui_test_123",
      "--expected-rev",
      "4",
      "task",
      "create",
      "--input",
      "-",
    ]);
  });

  it("classifies shell & Foundation chat actions correctly", () => {
    expect(classifyShellCommand("npm test")).toEqual({ decision: "auto" });
    expect(classifyShellCommand("git commit -m 'update'")).toEqual({ decision: "auto" });
    expect(classifyShellCommand("rm -rf /tmp/foo").decision).toBe("confirm");
    expect(classifyShellCommand("git reset --hard HEAD~1").decision).toBe("confirm");
    expect(classifyShellCommand("gh pr merge 42").decision).toBe("confirm");
    expect(classifyShellCommand("sudo apt update").decision).toBe("forbidden");
    expect(classifyShellCommand("vim README.md").decision).toBe("forbidden");
    expect(classifyShellCommand("agent-cli agent add --host 10.0.0.1").decision).toBe(
      "protected_human_flow",
    );

    expect(
      classifyChatAction({
        type: "mutate",
        mutation: { kind: "taskCreate", body: { title: "Reversible task" } },
      }),
    ).toEqual({ decision: "auto" });

    expect(
      classifyChatAction({
        type: "mutate",
        mutation: { kind: "fileDelete", target: "file_10101010101010101010101010101010" },
      }).decision,
    ).toBe("confirm");
  });

  it("enforces manual mode, founder authority, and self-message rejection", () => {
    const aiFounder: AgentSnapshot = {
      raw: {},
      id: "agent_11111111111111111111111111111111",
      name: "Mira",
      mode: "ai",
      revision: 1,
      founder: true,
      active: true,
    };
    expect(checkWritePolicy(aiFounder, { kind: "taskCreate", body: {} }).allowed).toBe(false);
    expect(
      checkWritePolicy(aiFounder, { kind: "mode", target: aiFounder.id, body: { mode: "manual" } })
        .allowed,
    ).toBe(true);

    const manualWorker: AgentSnapshot = { ...aiFounder, mode: "manual", founder: false };
    expect(
      checkWritePolicy(manualWorker, {
        kind: "runtimeReset",
        target: "agent_22222222222222222222222222222222",
      }).allowed,
    ).toBe(false);
    expect(
      checkWritePolicy(manualWorker, {
        kind: "messageSend",
        body: { recipient_id: manualWorker.id, body: "hi" },
      }).allowed,
    ).toBe(false);

    // cliCommand enforces identical actor role, mode, identity, and protected-terminal rules
    expect(
      checkWritePolicy(manualWorker, {
        kind: "cliCommand",
        body: {
          arguments: ["agent", "mode", "agent_22222222222222222222222222222222"],
          input: { mode: "manual" },
        },
      }),
    ).toMatchObject({ allowed: false, code: "permission-denied", status: 403 });
    expect(
      checkWritePolicy(
        { ...aiFounder, mode: "manual" },
        {
          kind: "cliCommand",
          body: {
            arguments: ["--config", "/tmp/other.json", "task", "create"],
            input: { title: "Escalated" },
          },
        },
      ),
    ).toMatchObject({ allowed: false, code: "permission-denied", status: 403 });
    expect(
      requiresProtectedTerminal({
        kind: "cliCommand",
        body: { arguments: ["provider", "login", "--provider", "copilot"] },
      }),
    ).toBe(true);
    expect(
      checkWritePolicy(
        { ...aiFounder, mode: "manual" },
        {
          kind: "cliCommand",
          body: { arguments: ["provider", "login", "--provider", "copilot"] },
        },
      ),
    ).toMatchObject({
      allowed: false,
      code: "invalid",
      status: 400,
      requiresProtectedTerminal: true,
    });
    expect(() =>
      buildGlobalArgs(
        { executable: "/usr/local/bin/agent-cli", configuration: "/etc/fdn/config.json" },
        ["--config", "/tmp/other.json", "status"],
      ),
    ).toThrow(/--config/i);

    // Terminal launch policy enforces actor role, mode, and protected-flow allowlist
    expect(
      checkTerminalLaunchPolicy(manualWorker, {
        title: "Login",
        args: ["provider", "login", "--provider", "copilot"],
      }),
    ).toMatchObject({ allowed: false, code: "permission-denied", status: 403 });
    expect(
      checkTerminalLaunchPolicy(
        { ...aiFounder, mode: "manual" },
        {
          title: "Login",
          args: ["provider", "login", "--provider", "copilot"],
        },
      ),
    ).toMatchObject({
      allowed: true,
      commandKind: "providerLogin",
      args: ["provider", "login", "--provider", "copilot"],
    });
    expect(
      checkTerminalLaunchPolicy(
        { ...aiFounder, mode: "manual" },
        {
          title: "Install Copilot",
          args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
        },
      ),
    ).toMatchObject({
      allowed: true,
      commandKind: "providerInstall",
      args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
    });
    expect(
      checkTerminalLaunchPolicy(
        { ...aiFounder, mode: "manual" },
        {
          title: "Install Copilot inline version",
          args: ["provider", "install", "--provider", "copilot", "--version=1.2.3"],
        },
      ),
    ).toMatchObject({
      allowed: true,
      commandKind: "providerInstall",
      args: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
    });
    expect(
      checkTerminalLaunchPolicy(
        { ...aiFounder, mode: "manual" },
        {
          title: "Global version denied",
          args: ["--version"],
        },
      ),
    ).toMatchObject({ allowed: false, code: "invalid", status: 400 });
    expect(
      checkTerminalLaunchPolicy(
        { ...aiFounder, mode: "manual" },
        {
          title: "Unrelated update version denied",
          args: ["provider", "update", "--provider", "copilot", "--version", "1.2.3"],
        },
      ),
    ).toMatchObject({ allowed: false, code: "invalid", status: 400 });
    expect(
      checkWritePolicy(
        { ...aiFounder, mode: "manual" },
        {
          kind: "cliCommand",
          body: { arguments: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"] },
        },
      ),
    ).toMatchObject({
      allowed: false,
      code: "invalid",
      status: 400,
      requiresProtectedTerminal: true,
    });
    expect(
      classifyChatAction({
        type: "cli",
        arguments: ["provider", "install", "--provider", "copilot", "--version", "1.2.3"],
      }).decision,
    ).toBe("protected_human_flow");

    // Chat command classification handles generic cliCommand and cli actions consistently
    expect(
      classifyChatAction({
        type: "mutate",
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["--config", "/tmp/other.json", "task", "create"] },
        },
      }).decision,
    ).toBe("forbidden");
    expect(
      classifyChatAction({
        type: "mutate",
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["provider", "login", "--provider", "copilot"] },
        },
      }).decision,
    ).toBe("protected_human_flow");
    expect(
      classifyChatAction({
        type: "mutate",
        mutation: {
          kind: "cliCommand",
          body: { arguments: ["agent", "reset", "agent_22222222222222222222222222222222"] },
        },
      }).decision,
    ).toBe("confirm");
    expect(
      classifyChatAction({
        type: "cli",
        arguments: ["--config", "/tmp/other.json", "agent", "mode", aiFounder.id],
      }).decision,
    ).toBe("forbidden");
  });

  it("evaluates manual write eligibility independently of in-flight busy state", () => {
    const manualFounder: AgentSnapshot = {
      raw: {},
      id: "agent_11111111111111111111111111111111",
      name: "Mira",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    };
    const aiFounder: AgentSnapshot = { ...manualFounder, mode: "ai" };
    const aiWorker: AgentSnapshot = { ...manualFounder, mode: "ai", founder: false };
    const inactiveManual: AgentSnapshot = { ...manualFounder, active: false };

    expect(
      getManualWriteEligibility({ connected: true, actor: manualFounder }, { actionLabel: "Publishing" }),
    ).toEqual({ eligible: true });

    const disconnected = getManualWriteEligibility(
      { connected: false, actor: undefined },
      { actionLabel: "Publishing" },
    );
    expect(disconnected.eligible).toBe(false);
    expect(disconnected.reason).toMatch(/connected Foundation session/i);

    const disconnectedModeEdit = getManualWriteEligibility(
      { connected: false, actor: manualFounder },
      { actionLabel: "Publishing", allowInAiMode: true, requireFounder: true },
    );
    expect(disconnectedModeEdit.eligible).toBe(false);
    expect(disconnectedModeEdit.reason).toMatch(/connected Foundation session/i);

    const inactive = getManualWriteEligibility(
      { connected: true, actor: inactiveManual },
      { actionLabel: "Sending announcements" },
    );
    expect(inactive.eligible).toBe(false);
    expect(inactive.reason).toMatch(/not active/i);

    const aiBlocked = getManualWriteEligibility(
      { connected: true, actor: aiFounder },
      { actionLabel: "Sending announcements" },
    );
    expect(aiBlocked.eligible).toBe(false);
    expect(aiBlocked.reason).toMatch(/connected Manual mode/i);

    expect(
      getManualWriteEligibility(
        { connected: true, actor: aiFounder },
        { actionLabel: "Publishing", allowInAiMode: true, requireFounder: true },
      ),
    ).toEqual({ eligible: true });

    const nonFounderMode = getManualWriteEligibility(
      { connected: true, actor: aiWorker },
      { actionLabel: "Publishing", allowInAiMode: true, requireFounder: true },
    );
    expect(nonFounderMode.eligible).toBe(false);
    expect(nonFounderMode.reason).toMatch(/authenticated Founder/i);
  });

  it("parses named entity references and foundation://entity URLs", () => {
    expect(parseEntityId("task_55555555555555555555555555555555")).toEqual({
      kind: "task",
      id: "task_55555555555555555555555555555555",
    });
    expect(parseEntityUrl("foundation://entity/project_foundation")).toEqual({
      kind: "project",
      id: "project_foundation",
    });
    expect(parseEntityUrl("javascript:alert(1)")).toBeNull();

    const segments = tokenizeEntityReferences(
      "Check @{Atlas} on @task_55555555555555555555555555555555!",
      (name) =>
        name === "Atlas"
          ? { kind: "agent", id: "agent_22222222222222222222222222222222" }
          : null,
    );
    const entities = segments.filter((s) => s.type === "entity");
    expect(entities).toHaveLength(2);
    expect(entities[0].ref.kind).toBe("agent");
    expect(entities[1].ref.kind).toBe("task");
  });
});
