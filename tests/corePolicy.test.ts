import { describe, expect, it } from "vitest";
import { buildGlobalArgs, buildMutationArguments, buildReadArguments, queryKey } from "../shared/commands";
import { classifyChatAction, classifyShellCommand } from "../shared/chatCommandPolicy";
import { parseEntityId, parseEntityUrl, tokenizeEntityReferences } from "../shared/entityReference";
import { checkWritePolicy } from "../shared/writePolicy";
import {
  buildTaskApproveBody,
  evaluateTaskReadinessApproval,
  isStaleSpecConflict,
  validateTaskApproveReason,
} from "../shared/taskApproval";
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

  it("builds typed readiness approval payloads and enforces reviewer eligibility", () => {
    const body = buildTaskApproveBody(2, "  Clear scope and verifiable criteria.  ");
    expect(body).toEqual({
      kind: "approve",
      spec_generation: 2,
      reason: "Clear scope and verifiable criteria.",
    });
    expect("status" in body).toBe(false);
    expect("approved" in body).toBe(false);

    expect(() => buildTaskApproveBody(0, "valid")).toThrow();
    expect(() => buildTaskApproveBody(1, "   ")).toThrow();
    expect(validateTaskApproveReason("has\0nul").ok).toBe(false);
    expect(validateTaskApproveReason("x".repeat(8193)).ok).toBe(false);
    expect(isStaleSpecConflict("conflict", "specification changed")).toBe(true);
    expect(isStaleSpecConflict(undefined, "revision changed; read current state")).toBe(true);
    expect(isStaleSpecConflict("permission-denied", "denied")).toBe(false);

    expect(
      buildMutationArguments({
        kind: "taskChange",
        target: "task_55555555555555555555555555555555",
        revision: 4,
        body,
      }),
    ).toEqual({
      args: ["task", "change", "task_55555555555555555555555555555555", "--input", "-"],
      usesStdin: true,
    });

    const founder: AgentSnapshot = {
      raw: { id: "agent_founder", active: true, founder: true },
      id: "agent_founder",
      name: "Founder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
    };
    const delegate: AgentSnapshot = {
      raw: { id: "agent_delegate", active: true, founder: false },
      id: "agent_delegate",
      name: "Delegate",
      mode: "manual",
      revision: 1,
      founder: false,
      active: true,
    };
    const worker: AgentSnapshot = {
      raw: { id: "agent_worker", active: true, founder: false },
      id: "agent_worker",
      name: "Worker",
      mode: "manual",
      revision: 1,
      founder: false,
      active: true,
    };
    const project: JSONObject = {
      id: "project_demo",
      name: "Demo",
      delegates: ["agent_delegate"],
      epoch: 2,
      archived: false,
    };
    const baseTask: JSONObject = {
      id: "task_1",
      project_id: "project_demo",
      title: "Ready spec",
      description: "Implement readiness approval.",
      acceptance_criteria: "Verify reload and stale rejection.",
      status: "todo",
      assignee_id: "agent_worker",
      created_by: "agent_delegate",
      revision: 3,
      spec_generation: 2,
      policy: {
        required_actors: [],
        independent_readiness: false,
        independent_verification: false,
      },
    };

    expect(evaluateTaskReadinessApproval(founder, project, baseTask)).toMatchObject({
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: true,
      alreadyApproved: false,
    });
    expect(evaluateTaskReadinessApproval(delegate, project, baseTask)).toMatchObject({
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: true,
    });
    expect(evaluateTaskReadinessApproval(worker, project, baseTask)).toMatchObject({
      authorized: false,
      eligibleToDisplay: false,
      canApproveNow: false,
    });

    // Independent readiness blocks assignee even if they are Founder/delegate
    const independentTask: JSONObject = {
      ...baseTask,
      assignee_id: "agent_delegate",
      policy: { required_actors: [], independent_readiness: true, independent_verification: true },
    };
    expect(evaluateTaskReadinessApproval(delegate, project, independentTask)).toMatchObject({
      authorized: false,
      eligibleToDisplay: false,
    });
    expect(evaluateTaskReadinessApproval(founder, project, independentTask)).toMatchObject({
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: true,
    });

    // Required actors narrows eligibility
    const namedPolicyTask: JSONObject = {
      ...baseTask,
      policy: {
        required_actors: ["agent_founder"],
        independent_readiness: false,
        independent_verification: false,
      },
    };
    expect(evaluateTaskReadinessApproval(delegate, project, namedPolicyTask).authorized).toBe(false);
    expect(evaluateTaskReadinessApproval(founder, project, namedPolicyTask).authorized).toBe(true);

    // Own Adhoc task can be approved by creator/assignee
    const adhocProject: JSONObject = { id: "project_adhoc", delegates: [], epoch: 1, archived: false };
    const ownAdhocTask: JSONObject = {
      ...baseTask,
      project_id: "project_adhoc",
      created_by: "agent_worker",
      assignee_id: "agent_worker",
    };
    expect(evaluateTaskReadinessApproval(worker, adhocProject, ownAdhocTask).canApproveNow).toBe(true);

    // Missing prerequisites keep Approve visible to authorized reviewer but disabled
    const unassignedTask: JSONObject = { ...baseTask, assignee_id: "" };
    expect(evaluateTaskReadinessApproval(delegate, project, unassignedTask)).toMatchObject({
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: false,
    });

    // Current readiness marks alreadyApproved and hides redundant Approve; epoch mismatch marks stale
    const approvedTask: JSONObject = {
      ...baseTask,
      readiness: { actor_id: "agent_delegate", spec_generation: 2, project_epoch: 2, at: 1700000000 },
    };
    expect(evaluateTaskReadinessApproval(founder, project, approvedTask)).toMatchObject({
      authorized: true,
      eligibleToDisplay: false,
      alreadyApproved: true,
      readiness: { status: "approved", specGeneration: 2 },
    });
    const staleEpochProject: JSONObject = { ...project, epoch: 3 };
    expect(evaluateTaskReadinessApproval(founder, staleEpochProject, approvedTask)).toMatchObject({
      authorized: true,
      eligibleToDisplay: true,
      canApproveNow: true,
      alreadyApproved: false,
      readiness: { status: "stale" },
    });

    // Completed and done tasks do not expose readiness Approve
    expect(evaluateTaskReadinessApproval(founder, project, { ...baseTask, status: "completed" }).eligibleToDisplay).toBe(false);
    expect(evaluateTaskReadinessApproval(founder, project, { ...baseTask, status: "done" }).eligibleToDisplay).toBe(false);
  });
});
