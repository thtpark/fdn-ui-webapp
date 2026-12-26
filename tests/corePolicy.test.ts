import { describe, expect, it } from "vitest";
import {
  buildGlobalArgs,
  buildMutationArguments,
  buildReadArguments,
  buildTerminalArguments,
  queryKey,
  validateSettings,
} from "../shared/commands";
import { classifyChatAction, classifyShellCommand } from "../shared/chatCommandPolicy";
import { parseEntityId, parseEntityUrl, tokenizeEntityReferences } from "../shared/entityReference";
import { checkWritePolicy } from "../shared/writePolicy";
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

  it("binds protected terminal arguments to the active CLI configuration and rejects conflicts", () => {
    const explicitSettings = {
      executable: "/usr/local/bin/agent-cli",
      configuration: "/tmp/foundation/connected.json",
    };
    const defaultSettings = {
      executable: "/usr/local/bin/agent-cli",
      configuration: "",
    };

    expect(buildTerminalArguments(explicitSettings, ["status"])).toEqual([
      "--config",
      "/tmp/foundation/connected.json",
      "status",
    ]);
    expect(
      buildTerminalArguments(explicitSettings, ["--timeout", "45", "share", "open", "agent_1", "--mode", "tmux"]),
    ).toEqual([
      "--config",
      "/tmp/foundation/connected.json",
      "--timeout",
      "45",
      "share",
      "open",
      "agent_1",
      "--mode",
      "tmux",
    ]);
    // Matching explicit --config before the command is normalized once without duplication
    expect(
      buildTerminalArguments(explicitSettings, ["--config", "/tmp/foundation/../foundation/connected.json", "status"]),
    ).toEqual(["--config", "/tmp/foundation/connected.json", "status"]);
    expect(
      buildTerminalArguments(explicitSettings, ["--config=/tmp/foundation/connected.json", "status"]),
    ).toEqual(["--config", "/tmp/foundation/connected.json", "status"]);
    // Default and preview/disconnected modes omit --config
    expect(buildTerminalArguments(defaultSettings, ["status"])).toEqual(["status"]);
    expect(buildTerminalArguments(null, ["status"])).toEqual(["status"]);
    // Literal --config after `--` is preserved while binding global --config first
    expect(
      buildTerminalArguments(explicitSettings, ["provider", "exec", "--", "--config", "/other.json"]),
    ).toEqual([
      "--config",
      "/tmp/foundation/connected.json",
      "provider",
      "exec",
      "--",
      "--config",
      "/other.json",
    ]);

    // Conflicting overrides fail closed
    expect(() =>
      buildTerminalArguments(explicitSettings, ["--config", "/tmp/foundation/other.json", "status"]),
    ).toThrow(/conflicts/i);
    expect(() =>
      buildTerminalArguments(explicitSettings, ["--config=/tmp/foundation/other.json", "status"]),
    ).toThrow(/conflicts/i);
    expect(() =>
      buildTerminalArguments(explicitSettings, ["-config", "/tmp/foundation/other.json", "status"]),
    ).toThrow(/conflicts/i);
    expect(() =>
      buildTerminalArguments(explicitSettings, ["-config=/tmp/foundation/other.json", "status"]),
    ).toThrow(/conflicts/i);
    expect(() =>
      buildTerminalArguments(explicitSettings, [
        "--config",
        "/tmp/foundation/connected.json",
        "--config",
        "/tmp/foundation/other.json",
        "status",
      ]),
    ).toThrow(/conflicts/i);
    expect(() =>
      buildTerminalArguments(explicitSettings, ["status", "--config", "/tmp/foundation/connected.json"]),
    ).toThrow(/precede the command/i);
    expect(() =>
      buildTerminalArguments(defaultSettings, ["--config", "/tmp/foundation/other.json", "status"]),
    ).toThrow(/default configuration/i);
    expect(() =>
      buildTerminalArguments(null, ["--config", "/tmp/foundation/other.json", "status"]),
    ).toThrow(/preview or disconnected/i);

    // Malformed or invalid explicit configurations fail closed
    expect(() => buildTerminalArguments(explicitSettings, ["--config"])).toThrow(/requires/i);
    expect(() => buildTerminalArguments(explicitSettings, ["--config=", "status"])).toThrow(/valid absolute path/i);
    expect(() =>
      buildTerminalArguments(explicitSettings, ["--config", "relative/config.json", "status"]),
    ).toThrow(/valid absolute path/i);
    expect(() =>
      validateSettings({ executable: "/usr/local/bin/agent-cli", configuration: "relative/agent.json" }),
    ).toThrow(/absolute path/i);
    expect(() =>
      validateSettings({ executable: "/usr/local/bin/agent-cli", configuration: "   " }),
    ).toThrow(/absolute path/i);
    expect(() =>
      buildTerminalArguments(
        { executable: "/usr/local/bin/agent-cli", configuration: "relative/agent.json" },
        ["status"],
      ),
    ).toThrow(/absolute path/i);
  });
});
