import { describe, expect, it } from "vitest";
import {
  allowedTaskStatusTransitions,
  applyTaskEditDraft,
  buildGlobalArgs,
  buildMutationArguments,
  buildReadArguments,
  buildTaskArchivePayload,
  buildTaskEditDraft,
  buildTaskEditPayload,
  buildTaskProviderPayload,
  buildTaskStatusPayload,
  buildTaskStopPayload,
  extractAuthenticatedModels,
  queryKey,
  validateTypedTaskChangeBody,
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

  it("builds and validates typed task changes for edit, status, provider, stop, and archive", () => {
    const baseTask = {
      id: "task_55555555555555555555555555555555",
      title: "Original title",
      description: "Original description",
      acceptance_criteria: "Original criteria",
      priority: 2,
      importance: 2,
      status: "draft",
      provider: "",
      model: "",
    };

    // Spec-only edit omits priority/importance so non-authority edits keep permissions intact
    expect(
      buildTaskEditPayload(
        baseTask,
        {
          title: "Updated title",
          description: "Original description",
          acceptance_criteria: "Original criteria",
          priority: 2,
          importance: 2,
        },
        "  Clarify task title  ",
      ),
    ).toEqual({
      kind: "edit",
      title: "Updated title",
      reason: "Clarify task title",
    });

    // Priority/importance-only edit omits spec text so readiness stays valid
    expect(
      buildTaskEditPayload(
        baseTask,
        {
          title: "Original title",
          description: "Original description",
          acceptance_criteria: "Original criteria",
          priority: 1,
          importance: 1,
        },
        "Escalate priority",
      ),
    ).toEqual({
      kind: "edit",
      priority: 1,
      importance: 1,
      reason: "Escalate priority",
    });

    expect(() =>
      buildTaskEditPayload(
        baseTask,
        {
          title: "Original title",
          description: "Original description",
          acceptance_criteria: "Original criteria",
          priority: 2,
          importance: 2,
        },
        "No-op change",
      ),
    ).toThrow(/Make at least one change/i);
    expect(() =>
      buildTaskEditPayload(
        baseTask,
        {
          title: "Updated title",
          description: "Original description",
          acceptance_criteria: "Original criteria",
          priority: 5,
          importance: 2,
        },
        "Invalid priority",
      ),
    ).toThrow(/between 1 and 4/i);
    expect(() =>
      buildTaskEditPayload(
        baseTask,
        {
          title: "Updated title",
          description: "Original description",
          acceptance_criteria: "Original criteria",
          priority: 2,
          importance: 2,
        },
        "   ",
      ),
    ).toThrow(/reason is required/i);

    // Status transitions mirror fdn store.transition exactly
    expect(allowedTaskStatusTransitions("draft", false)).toEqual([
      "todo",
      "backlogged",
      "wont-do",
      "cancelled",
    ]);
    expect(allowedTaskStatusTransitions("in-progress", true)).toEqual(["paused", "cancelled"]);
    expect(allowedTaskStatusTransitions("completed", false)).toEqual([]);
    expect(allowedTaskStatusTransitions("done", false)).toEqual([]);
    expect(
      buildTaskStatusPayload("backlogged", "Defer until next milestone", {
        currentStatus: "draft",
        hasActiveRun: false,
      }),
    ).toEqual({
      kind: "status",
      status: "backlogged",
      reason: "Defer until next milestone",
    });
    expect(() => buildTaskStatusPayload("backlog", "Legacy status name")).toThrow(/backlogged/i);
    expect(() =>
      buildTaskStatusPayload("done", "Skip verification", { currentStatus: "draft", hasActiveRun: false }),
    ).toThrow(/not allowed directly/i);
    expect(() => buildTaskStatusPayload("todo", "   ")).toThrow(/reason is required/i);

    // Provider/Model supports explicit provider, provider default, and inherit
    expect(buildTaskProviderPayload("codex", "gpt-5.3-codex", "Pin model")).toEqual({
      kind: "provider",
      provider: "codex",
      model: "gpt-5.3-codex",
      reason: "Pin model",
    });
    expect(buildTaskProviderPayload("codex", "", "Use provider default")).toEqual({
      kind: "provider",
      provider: "codex",
      reason: "Use provider default",
    });
    expect(buildTaskProviderPayload("", "", "Reset to worker default")).toEqual({
      kind: "provider",
      reason: "Reset to worker default",
    });
    expect(() => buildTaskProviderPayload("", "gpt-5.3-codex", "Model without provider")).toThrow(
      /explicit provider/i,
    );
    expect(() => buildTaskProviderPayload("codex", "", "")).toThrow(/reason is required/i);

    // Stop and Archive send only kind + reason
    expect(buildTaskStopPayload("Pause active work")).toEqual({
      kind: "stop",
      reason: "Pause active work",
    });
    expect(buildTaskArchivePayload("Archive completed task")).toEqual({
      kind: "archive",
      reason: "Archive completed task",
    });
    expect(() => buildTaskStopPayload("   ")).toThrow(/reason is required/i);
    expect(() => buildTaskArchivePayload("")).toThrow(/reason is required/i);

    // Validation blocks unsupported fields and legacy archived:true
    expect(() => validateTypedTaskChangeBody({ archived: true, reason: "Archive" })).toThrow(
      /kind 'archive'/i,
    );
    expect(() =>
      validateTypedTaskChangeBody({ kind: "stop", status: "paused", reason: "Stop run" }),
    ).toThrow(/not valid for stop/i);
    expect(() =>
      validateTypedTaskChangeBody({ kind: "archive", archived: true, reason: "Archive" }),
    ).toThrow(/kind 'archive'/i);
    expect(() =>
      validateTypedTaskChangeBody({ kind: "edit", title: "New", reason: "  " }),
    ).toThrow(/reason is required/i);

    // buildMutationArguments preserves taskCreate and taskAssign while guarding typed taskChange
    expect(
      buildMutationArguments({
        kind: "taskCreate",
        body: { title: "Create flow", project_id: "project_44444444444444444444444444444444" },
      }),
    ).toEqual({
      args: ["task", "create", "--input", "-"],
      usesStdin: true,
    });
    expect(
      buildMutationArguments({
        kind: "taskChange",
        target: "task_55555555555555555555555555555555",
        revision: 2,
        body: { assignee_id: "agent_22222222222222222222222222222222" },
      }),
    ).toEqual({
      args: ["task", "change", "task_55555555555555555555555555555555", "--input", "-"],
      usesStdin: true,
    });
    expect(() =>
      buildMutationArguments({
        kind: "taskChange",
        target: "task_55555555555555555555555555555555",
        revision: 2,
        body: { archived: true, reason: "Legacy archive" },
      }),
    ).toThrow(/kind 'archive'/i);

    // Model extraction supports both live fdn and preview formats
    expect(
      extractAuthenticatedModels(
        {
          providers: [
            { provider: "antigravity", authentication: "authenticated", models: ["gemini-4-neon"] },
            { provider: "codex", authentication: "login-required", models: ["gpt-5.3-codex"] },
          ],
        },
        "antigravity",
      ),
    ).toEqual(["gemini-4-neon"]);
    expect(
      extractAuthenticatedModels(
        {
          providers: [
            { provider: "codex", authentication: "login-required", models: ["gpt-5.3-codex"] },
          ],
        },
        "codex",
      ),
    ).toEqual([]);
    expect(
      extractAuthenticatedModels(
        {
          computers: [
            {
              providers: [
                { id: "copilot", authenticated: true, fresh: true, models: ["claude-sonnet-4.5"] },
              ],
            },
          ],
        },
        "copilot",
      ),
    ).toEqual(["claude-sonnet-4.5"]);
  });

  it("preserves only user-edited fields when saving and restoring taskEdit drafts across revisions", () => {
    const rev2Task = {
      id: "task_55555555555555555555555555555555",
      title: "Draft web task",
      description: "Initial description",
      acceptance_criteria: "Initial criteria",
      priority: 2,
      importance: 2,
      revision: 2,
    };

    // Unchanged form with blank reason produces null (no stale draft saved)
    expect(
      buildTaskEditDraft(
        rev2Task,
        {
          title: "Draft web task",
          body: "Initial description",
          criteria: "Initial criteria",
          priority: "2",
          importance: "2",
          reason: "",
        },
        2,
      ),
    ).toBeNull();

    // Editing only title and priority omits untouched description/criteria/importance from saved draft
    const saved = buildTaskEditDraft(
      rev2Task,
      {
        title: "My edited title",
        body: "Initial description",
        criteria: "Initial criteria",
        priority: "1",
        importance: "2",
        reason: "Clarify scope and raise priority",
      },
      2,
    );
    expect(saved).toEqual({
      version: 2,
      base_revision: 2,
      edited_fields: ["title", "priority"],
      title: "My edited title",
      priority: "1",
      reason: "Clarify scope and raise priority",
    });

    // Restoring onto rev 3 preserves concurrent changes to description, acceptance_criteria, and importance
    const rev3Task = {
      ...rev2Task,
      description: "Concurrent rev 3 description",
      acceptance_criteria: "Concurrent rev 3 criteria",
      importance: 1,
      revision: 3,
    };
    const restored = applyTaskEditDraft(rev3Task, saved!, 3);
    expect(restored).toEqual({
      values: {
        title: "My edited title",
        body: "Concurrent rev 3 description",
        criteria: "Concurrent rev 3 criteria",
        priority: "1",
        importance: "1",
        reason: "Clarify scope and raise priority",
      },
      restoredFields: ["title", "priority"],
      restoredReason: true,
      baseRevision: 2,
      hasChanges: true,
    });

    // Publishing restored draft against rev 3 emits ONLY edited fields (no stale description/criteria/importance)
    expect(
      buildTaskEditPayload(
        rev3Task,
        {
          title: restored.values.title,
          description: restored.values.body,
          acceptance_criteria: restored.values.criteria,
          priority: Number(restored.values.priority),
          importance: Number(restored.values.importance),
        },
        restored.values.reason,
      ),
    ).toEqual({
      kind: "edit",
      title: "My edited title",
      priority: 1,
      reason: "Clarify scope and raise priority",
    });

    // Re-saving at rev 3 before a second concurrent edit (rev 4) still carries only edited fields
    const resavedAtRev3 = buildTaskEditDraft(rev3Task, restored.values, 3);
    expect(resavedAtRev3).toEqual({
      version: 2,
      base_revision: 3,
      edited_fields: ["title", "priority"],
      title: "My edited title",
      priority: "1",
      reason: "Clarify scope and raise priority",
    });
    const rev4Task = {
      ...rev3Task,
      description: "Concurrent rev 4 description",
      revision: 4,
    };
    const restoredAtRev4 = applyTaskEditDraft(rev4Task, resavedAtRev3!, 4);
    expect(restoredAtRev4.values.body).toBe("Concurrent rev 4 description");
    expect(restoredAtRev4.values.title).toBe("My edited title");
    expect(restoredAtRev4.values.priority).toBe("1");

    // Intentionally clearing description to empty string is tracked and preserved on restore
    const clearedDescDraft = buildTaskEditDraft(
      rev2Task,
      {
        title: "Draft web task",
        body: "",
        criteria: "Initial criteria",
        priority: "2",
        importance: "2",
        reason: "Clear obsolete description",
      },
      2,
    );
    expect(clearedDescDraft).toEqual({
      version: 2,
      base_revision: 2,
      edited_fields: ["body"],
      body: "",
      reason: "Clear obsolete description",
    });
    const restoredClear = applyTaskEditDraft(rev3Task, clearedDescDraft!, 3);
    expect(restoredClear.values.body).toBe("");
    expect(restoredClear.values.criteria).toBe("Concurrent rev 3 criteria");
    expect(restoredClear.values.importance).toBe("1");

    // Legacy unmarked draft from a different base_revision does not blindly overwrite task fields
    const legacyStale = applyTaskEditDraft(
      rev3Task,
      {
        base_revision: 2,
        title: "Stale title",
        body: "Initial description",
        reason: "Carry reason only",
      },
      3,
    );
    expect(legacyStale.values.title).toBe("Draft web task");
    expect(legacyStale.values.body).toBe("Concurrent rev 3 description");
    expect(legacyStale.values.reason).toBe("Carry reason only");
    expect(legacyStale.restoredFields).toEqual([]);
  });
});
