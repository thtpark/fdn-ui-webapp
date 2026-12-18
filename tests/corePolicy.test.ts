import { describe, expect, it } from "vitest";
import {
  buildGlobalArgs,
  buildMutationArguments,
  buildPublicationCreatePayload,
  buildReadArguments,
  getEligiblePublicationProjects,
  isEligiblePublicationProject,
  queryKey,
  validatePublicationCreateBody,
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

  it("filters eligible publication projects and validates publicationCreate payloads against fdn contract", () => {
    const activeProject = {
      id: "project_44444444444444444444444444444444",
      name: "Fieldwork",
      archived: false,
    };
    const foundationProject = {
      id: "project_foundation",
      name: "Foundation",
      archived: false,
    };
    const archivedProject = {
      id: "project_99999999999999999999999999999999",
      name: "Archived",
      archived: true,
    };
    const invalidIdProject = {
      id: "not_a_project",
      name: "Bad ID",
      archived: false,
    };

    expect(isEligiblePublicationProject(activeProject)).toBe(true);
    expect(isEligiblePublicationProject(foundationProject)).toBe(true);
    expect(isEligiblePublicationProject(archivedProject)).toBe(false);
    expect(isEligiblePublicationProject(invalidIdProject)).toBe(false);

    const eligible = getEligiblePublicationProjects([
      activeProject,
      archivedProject,
      activeProject,
      foundationProject,
      invalidIdProject,
    ]);
    expect(eligible.map((p) => p.id)).toEqual([
      "project_44444444444444444444444444444444",
      "project_foundation",
    ]);
    const eligibleIds = new Set(eligible.map((p) => String(p.id)));

    // Missing project selection is blocked
    const missingTarget = buildPublicationCreatePayload({
      kind: "diary",
      scope: "project",
      targetId: "",
      title: "Release notes",
      body: "Summary text",
      eligibleProjectIds: eligibleIds,
    });
    expect(missingTarget.ok).toBe(false);
    if (!missingTarget.ok) {
      expect(missingTarget.error).toMatch(/select an eligible project/i);
    }

    // Archived project selection is blocked
    const archivedTarget = buildPublicationCreatePayload({
      kind: "skill",
      scope: "project",
      targetId: archivedProject.id,
      title: "Archived skill",
      body: "Skill body",
      eligibleProjectIds: eligibleIds,
    });
    expect(archivedTarget.ok).toBe(false);
    if (!archivedTarget.ok) {
      expect(archivedTarget.error).toMatch(/archived or unavailable/i);
    }

    // Valid project-scoped payload includes exact target_id
    const validProject = buildPublicationCreatePayload({
      kind: "idea",
      scope: "project",
      targetId: activeProject.id,
      title: "  Project idea  ",
      body: "# Idea\nScoped content",
      eligibleProjectIds: eligibleIds,
    });
    expect(validProject).toEqual({
      ok: true,
      body: {
        kind: "idea",
        scope: "project",
        target_id: activeProject.id,
        title: "Project idea",
        body: "# Idea\nScoped content",
        attachment_ids: [],
      },
    });
    if (validProject.ok) {
      expect(validatePublicationCreateBody(validProject.body)).toBeNull();
    }

    // Company scope omits target_id even if a stale targetId argument is passed
    const validCompany = buildPublicationCreatePayload({
      kind: "diary",
      scope: "company",
      targetId: activeProject.id,
      title: "Company update",
      body: "Company-wide notes",
      eligibleProjectIds: eligibleIds,
    });
    expect(validCompany).toEqual({
      ok: true,
      body: {
        kind: "diary",
        scope: "company",
        title: "Company update",
        body: "Company-wide notes",
        attachment_ids: [],
      },
    });
    if (validCompany.ok) {
      expect("target_id" in validCompany.body).toBe(false);
      expect(validatePublicationCreateBody(validCompany.body)).toBeNull();
    }

    // Server-side body validator enforces exact fdn contract rules
    expect(
      validatePublicationCreateBody({
        kind: "diary",
        scope: "project",
        title: "No target",
        body: "Body",
        attachment_ids: [],
      }),
    ).toMatch(/target_id/i);
    expect(
      validatePublicationCreateBody({
        kind: "diary",
        scope: "company",
        target_id: activeProject.id,
        title: "Stale target",
        body: "Body",
        attachment_ids: [],
      }),
    ).toMatch(/must not specify target_id/i);
    expect(
      validatePublicationCreateBody({
        kind: "diary",
        scope: "company",
        title: "Unknown field",
        body: "Body",
        attachment_ids: [],
        allow_project_delegates: true,
      }),
    ).toMatch(/unsupported field/i);
    expect(
      validatePublicationCreateBody({
        kind: "diary",
        scope: "company",
        title: "Delegated company",
        body: "Body",
        attachment_ids: [],
        allow_project_edits: true,
      }),
    ).toMatch(/explicit project scope/i);
  });
});
