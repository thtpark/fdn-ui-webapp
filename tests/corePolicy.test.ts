import { describe, expect, it } from "vitest";
import { buildGlobalArgs, buildMutationArguments, buildReadArguments, queryKey } from "../shared/commands";
import { classifyChatAction, classifyShellCommand } from "../shared/chatCommandPolicy";
import { parseEntityId, parseEntityUrl, tokenizeEntityReferences } from "../shared/entityReference";
import {
  canChangePublicationProjectEdits,
  canEditPublication,
  normalizePublicationVersion,
  publicationCreatorId,
} from "../shared/publicationPolicy";
import { checkWritePolicy } from "../shared/writePolicy";
import type { AgentSnapshot, JSONObject } from "../shared/types";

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

  it("enforces exact fdn publication edit policy, creator fields, and immutable version parsing", () => {
    const founderId = "agent_11111111111111111111111111111111";
    const creatorId = "agent_22222222222222222222222222222222";
    const delegateId = "agent_33333333333333333333333333333333";
    const viewerId = "agent_44444444444444444444444444444444";
    const otherDelegateId = "agent_55555555555555555555555555555555";
    const activeProjectId = "project_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const archivedProjectId = "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const otherProjectId = "project_cccccccccccccccccccccccccccccccc";

    const projects: JSONObject[] = [
      { id: activeProjectId, name: "Active", archived: false, delegates: [delegateId] },
      { id: archivedProjectId, name: "Archived", archived: true, delegates: [delegateId] },
      { id: otherProjectId, name: "Other", archived: false, delegates: [otherDelegateId] },
    ];

    const projectPubAllow: JSONObject = {
      id: "publication_11111111111111111111111111111111",
      scope: "project",
      target_id: activeProjectId,
      created_by: creatorId,
      allow_project_edits: true,
    };
    const projectPubDeny: JSONObject = {
      ...projectPubAllow,
      allow_project_edits: false,
    };
    const archivedProjectPub: JSONObject = {
      ...projectPubAllow,
      target_id: archivedProjectId,
    };
    const companyPub: JSONObject = {
      id: "publication_22222222222222222222222222222222",
      scope: "company",
      target_id: "",
      created_by: creatorId,
      allow_project_edits: false,
    };
    const legacyWrongFieldsPub: JSONObject = {
      id: "publication_33333333333333333333333333333333",
      scope: "project",
      target_id: activeProjectId,
      creator_id: viewerId,
      allow_project_delegates: true,
      created_by: creatorId,
      allow_project_edits: false,
    };

    expect(publicationCreatorId(projectPubAllow)).toBe(creatorId);
    expect(publicationCreatorId(legacyWrongFieldsPub)).toBe(creatorId);

    // Creator can always edit/archive regardless of scope or allow_project_edits
    expect(canEditPublication(creatorId, projectPubAllow, projects)).toBe(true);
    expect(canEditPublication(creatorId, projectPubDeny, projects)).toBe(true);
    expect(canEditPublication(creatorId, archivedProjectPub, projects)).toBe(true);
    expect(canEditPublication(creatorId, companyPub, projects)).toBe(true);

    // Permitted active-project delegate can edit/archive only when allow_project_edits is true
    expect(canEditPublication(delegateId, projectPubAllow, projects)).toBe(true);
    expect(canEditPublication(delegateId, projectPubDeny, projects)).toBe(false);
    expect(canEditPublication(delegateId, archivedProjectPub, projects)).toBe(false);
    expect(canEditPublication(delegateId, companyPub, projects)).toBe(false);

    // Denied viewers: non-delegate viewer, delegate of another project, non-creator Founder, legacy fields
    expect(canEditPublication(viewerId, projectPubAllow, projects)).toBe(false);
    expect(canEditPublication(otherDelegateId, projectPubAllow, projects)).toBe(false);
    expect(canEditPublication(founderId, projectPubAllow, projects)).toBe(false);
    expect(canEditPublication(viewerId, legacyWrongFieldsPub, projects)).toBe(false);
    expect(canEditPublication(delegateId, legacyWrongFieldsPub, projects)).toBe(false);

    // Only the creator on a project-scoped publication may change allow_project_edits
    expect(canChangePublicationProjectEdits(creatorId, projectPubAllow)).toBe(true);
    expect(canChangePublicationProjectEdits(delegateId, projectPubAllow)).toBe(false);
    expect(canChangePublicationProjectEdits(creatorId, companyPub)).toBe(false);

    // Parse real fdn PublicationVersion envelope
    const normalized = normalizePublicationVersion({
      id: "publication_version_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      publication_id: "publication_11111111111111111111111111111111",
      publication: {
        id: "publication_11111111111111111111111111111111",
        version_id: "publication_version_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        kind: "diary",
        scope: "project",
        target_id: activeProjectId,
        title: "Release Diary v1",
        body: "Initial body",
        created_by: creatorId,
        created_at: 1797600000,
        updated_by: delegateId,
        updated_at: 1797600100,
        revision: 2,
        archived: false,
        allow_project_edits: true,
        sha256: "abc123",
      },
    });
    expect(normalized.id).toBe("publication_version_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(normalized.publicationId).toBe("publication_11111111111111111111111111111111");
    expect(normalized.revision).toBe(2);
    expect(normalized.title).toBe("Release Diary v1");
    expect(normalized.body).toBe("Initial body");
    expect(normalized.createdBy).toBe(creatorId);
    expect(normalized.updatedBy).toBe(delegateId);
    expect(normalized.allowProjectEdits).toBe(true);

    // CLI read/write args for publications
    expect(
      buildReadArguments({
        kind: "publicationVersions",
        id: "publication_11111111111111111111111111111111",
      }),
    ).toEqual([
      "publication",
      "versions",
      "publication_11111111111111111111111111111111",
      "--limit",
      "50",
    ]);
    expect(
      buildMutationArguments({
        kind: "publicationChange",
        target: "publication_11111111111111111111111111111111",
        revision: 1,
        body: { title: "v2", body: "Updated", archived: false, reason: "Clarify steps" },
      }),
    ).toEqual({
      args: [
        "publication",
        "change",
        "publication_11111111111111111111111111111111",
        "--input",
        "-",
      ],
      usesStdin: true,
    });
  });
});
