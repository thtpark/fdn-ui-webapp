import { describe, expect, it } from "vitest";
import { buildGlobalArgs, buildMutationArguments, buildReadArguments, queryKey } from "../shared/commands";
import { classifyChatAction, classifyShellCommand } from "../shared/chatCommandPolicy";
import { parseEntityId, parseEntityUrl, tokenizeEntityReferences } from "../shared/entityReference";
import { checkWritePolicy } from "../shared/writePolicy";
import type { AgentSnapshot } from "../shared/types";
import {
  formatAnnouncementPreviewError,
  parseReviewedAnnouncementAudience,
  resolveKnownProjectEpoch,
} from "../src/components/AnnouncementModal";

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
      buildReadArguments({
        kind: "announcementAudience",
        scope: "global",
      }),
    ).toEqual(["announcement", "audience", "--scope", "global"]);
    expect(
      buildReadArguments({
        kind: "announcementAudience",
        scope: "project",
        project: "project_44444444444444444444444444444444",
      }),
    ).toEqual([
      "announcement",
      "audience",
      "--scope",
      "project",
      "--project",
      "project_44444444444444444444444444444444",
    ]);
    expect(() =>
      buildReadArguments({
        kind: "announcementAudience",
        scope: "project",
      }),
    ).toThrow(/project ID/i);
    expect(() =>
      buildReadArguments({
        kind: "announcementAudience",
        scope: "global",
        project: "project_44444444444444444444444444444444",
      }),
    ).toThrow(/project ID/i);
    expect(() =>
      buildReadArguments({
        kind: "announcementAudience",
        scope: "invalid",
      }),
    ).toThrow(/scope/i);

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

  it("validates reviewed announcement audience payloads strictly", () => {
    const actorId = "agent_11111111111111111111111111111111";
    const otherActorId = "agent_33333333333333333333333333333333";
    const projectId = "project_44444444444444444444444444444444";

    expect(
      parseReviewedAnnouncementAudience(
        {
          actor_id: actorId,
          scope: "project",
          project_id: projectId,
          project_epoch: 3,
          recipients: [{ agent_id: "agent_22222222222222222222222222222222", name: "Atlas" }],
        },
        [],
        actorId,
        "project",
        projectId,
        2,
      ),
    ).toEqual({
      ok: true,
      audience: {
        actorId,
        scope: "project",
        projectId,
        projectEpoch: 3,
        recipients: [{ id: "agent_22222222222222222222222222222222", name: "Atlas" }],
        warnings: [],
      },
    });

    expect(
      parseReviewedAnnouncementAudience(
        { actor_id: actorId, scope: "global", recipients: [] },
        [],
        actorId,
        "global",
        "",
      ),
    ).toEqual({
      ok: true,
      audience: {
        actorId,
        scope: "global",
        projectId: "",
        projectEpoch: 0,
        recipients: [],
        warnings: [],
      },
    });

    // Reject missing active binding, missing response actor, or another actor
    expect(
      parseReviewedAnnouncementAudience(
        { actor_id: actorId, scope: "global", recipients: [] },
        [],
        "",
        "global",
        "",
      ).ok,
    ).toBe(false);

    expect(
      parseReviewedAnnouncementAudience(
        { scope: "global", recipients: [] },
        [],
        actorId,
        "global",
        "",
      ).ok,
    ).toBe(false);

    expect(
      parseReviewedAnnouncementAudience(
        {
          actor_id: otherActorId,
          scope: "project",
          project_id: projectId,
          project_epoch: 2,
          recipients: [{ agent_id: "agent_22222222222222222222222222222222", name: "Atlas" }],
        },
        [],
        actorId,
        "project",
        projectId,
        2,
      ),
    ).toEqual({
      ok: false,
      message: "Audience preview response was generated for a different actor.",
      errorCode: "conflict",
    });

    // Reject self listed in recipients
    expect(
      parseReviewedAnnouncementAudience(
        {
          actor_id: actorId,
          scope: "global",
          recipients: [{ agent_id: actorId, name: "Self" }],
        },
        [],
        actorId,
        "global",
        "",
      ).ok,
    ).toBe(false);

    // Reject stale project epoch older than known epoch
    expect(
      parseReviewedAnnouncementAudience(
        {
          actor_id: actorId,
          scope: "project",
          project_id: projectId,
          project_epoch: 1,
          recipients: [{ agent_id: "agent_22222222222222222222222222222222", name: "Atlas" }],
        },
        [],
        actorId,
        "project",
        projectId,
        2,
      ),
    ).toEqual({
      ok: false,
      message: "Audience preview returned stale project epoch 1 (current known epoch is 2).",
      errorCode: "conflict",
    });

    expect(
      parseReviewedAnnouncementAudience(
        {
          actor_id: actorId,
          scope: "project",
          project_id: "project_other",
          project_epoch: 2,
          recipients: [],
        },
        [],
        actorId,
        "project",
        "project_expected",
        2,
      ).ok,
    ).toBe(false);

    expect(
      parseReviewedAnnouncementAudience(
        {
          actor_id: actorId,
          scope: "project",
          project_id: "project_expected",
          project_epoch: 0,
          recipients: [],
        },
        [],
        actorId,
        "project",
        "project_expected",
        2,
      ).ok,
    ).toBe(false);

    expect(
      parseReviewedAnnouncementAudience(
        {
          actor_id: actorId,
          scope: "global",
          project_epoch: 1,
          recipients: [],
        },
        [],
        actorId,
        "global",
        "",
      ).ok,
    ).toBe(false);

    expect(
      parseReviewedAnnouncementAudience(
        {
          actor_id: actorId,
          scope: "global",
        },
        [],
        actorId,
        "global",
        "",
      ).ok,
    ).toBe(false);

    expect(
      parseReviewedAnnouncementAudience(
        {
          actor_id: actorId,
          scope: "global",
          recipients: [
            { agent_id: "agent_22222222222222222222222222222222", name: "Atlas" },
            { agent_id: "agent_22222222222222222222222222222222", name: "Atlas" },
          ],
        },
        [],
        actorId,
        "global",
        "",
      ).ok,
    ).toBe(false);

    expect(
      resolveKnownProjectEpoch(
        projectId,
        [
          { id: projectId, epoch: 2 },
          { id: "project_other", epoch: 9 },
        ],
        { id: projectId, epoch: 4 },
      ),
    ).toBe(4);
    expect(
      resolveKnownProjectEpoch(projectId, [{ id: projectId, epoch: 3 }], {
        project: { id: projectId, epoch: 2 },
      }),
    ).toBe(3);
    expect(resolveKnownProjectEpoch(projectId, [{ id: "project_other", epoch: 5 }])).toBeUndefined();

    expect(
      formatAnnouncementPreviewError({
        status: "error",
        targetKey: "a|global|",
        scope: "global",
        projectId: "",
        statusCode: 403,
        errorCode: "permission-denied",
        message: "operation is outside the local identity proxy capabilities",
      }),
    ).toBe(
      "Audience preview failed (HTTP 403): operation is outside the local identity proxy capabilities",
    );
  });
});
