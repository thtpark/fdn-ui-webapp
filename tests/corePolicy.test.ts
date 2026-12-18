import { describe, expect, it } from "vitest";
import {
  buildAgentPreferencesPayload,
  buildGlobalArgs,
  buildMutationArguments,
  buildReadArguments,
  extractAgentPreferences,
  isSubscribableQuery,
  queryKey,
  validateAgentPreferencesMutation,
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
    expect(
      checkWritePolicy(manualWorker, {
        kind: "agentPreferences",
        target: "agent_22222222222222222222222222222222",
        revision: 1,
        body: { provider: "codex", model: "", reason: "Unauthorized edit" },
      }).allowed,
    ).toBe(false);
    expect(
      checkWritePolicy(manualWorker, {
        kind: "agentPreferences",
        target: manualWorker.id,
        revision: 1,
        body: { provider: "codex", model: "", reason: "Self preference update" },
      }).allowed,
    ).toBe(true);
    const manualFounder: AgentSnapshot = { ...aiFounder, mode: "manual", founder: true };
    expect(
      checkWritePolicy(manualFounder, {
        kind: "agentPreferences",
        target: "agent_22222222222222222222222222222222",
        revision: 1,
        body: { provider: "codex", model: "", reason: "Founder preference update" },
      }).allowed,
    ).toBe(true);
  });

  it("validates agentPreferences queries, extraction, payloads, and revisions", () => {
    const targetId = "agent_22222222222222222222222222222222";
    expect(buildReadArguments({ kind: "agentPreferences", id: targetId })).toEqual([
      "agent",
      "preferences",
      targetId,
    ]);
    expect(isSubscribableQuery("agentPreferences")).toBe(false);
    expect(
      buildMutationArguments({
        kind: "agentPreferences",
        target: targetId,
        revision: 1,
        body: buildAgentPreferencesPayload({
          provider: "antigravity",
          model: "",
          reason: "  Switch default provider  ",
        }),
      }),
    ).toEqual({
      args: ["agent", "preferences", targetId, "--input", "-"],
      usesStdin: true,
    });
    expect(
      buildAgentPreferencesPayload({
        provider: "",
        model: "stale-model",
        reason: "  Restore worker defaults  ",
      }),
    ).toEqual({
      provider: "",
      model: "",
      reason: "Restore worker defaults",
    });

    // Never uses agent.revision (4) when agent.preferences is absent or unset
    expect(extractAgentPreferences({ id: targetId, revision: 4 })).toEqual({
      provider: "",
      model: "",
      revision: 1,
      loadedFromPreferences: false,
    });
    // Picks fresher revision between agent.preferences and dedicated query
    expect(
      extractAgentPreferences(
        {
          id: targetId,
          revision: 4,
          preferences: { provider: "codex", model: "gpt-5.3-codex", revision: 3, reason: "Newer" },
        },
        { provider: "antigravity", model: "", revision: 2, reason: "Older" },
      ),
    ).toMatchObject({
      provider: "codex",
      model: "gpt-5.3-codex",
      revision: 3,
      reason: "Newer",
      loadedFromPreferences: true,
    });

    // Strict contract validations
    expect(
      validateAgentPreferencesMutation({
        target: targetId,
        revision: 1,
        body: { provider: "antigravity", model: "", reason: "Valid reason" },
      }),
    ).toBeNull();
    expect(
      validateAgentPreferencesMutation({
        target: targetId,
        revision: 1,
        body: { provider: "", model: "", reason: "Clear to worker default" },
      }),
    ).toBeNull();
    expect(
      validateAgentPreferencesMutation({
        target: targetId,
        revision: 1,
        body: { provider: "antigravity", model: "", reason: "   " },
      }),
    ).toMatch(/reason/i);
    expect(
      validateAgentPreferencesMutation({
        target: targetId,
        revision: 0,
        body: { provider: "antigravity", model: "", reason: "Zero rev" },
      }),
    ).toMatch(/revision/i);
    expect(
      validateAgentPreferencesMutation({
        target: targetId,
        revision: 1,
        body: { provider: "", model: "orphan-model", reason: "Model without provider" },
      }),
    ).toMatch(/explicit provider/i);
    expect(
      validateAgentPreferencesMutation({
        target: targetId,
        revision: 1,
        body: { provider: "antigravity", model: "", reason: "Forged", updated_by: "agent_x" },
      }),
    ).toMatch(/Unsupported/i);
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
