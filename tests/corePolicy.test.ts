import { describe, expect, it } from "vitest";
import {
  buildGlobalArgs,
  buildMutationArguments,
  buildReadArguments,
  buildTaskVerifyPayload,
  isPagedQuery,
  queryKey,
  requiresProtectedTerminal,
  validateNoteChangeReason,
  validateTaskVerifyBody,
} from "../shared/commands";
import {
  buildMentionAcknowledgeMutation,
  extractMentionInfo,
  formatMentionAcknowledgeError,
  validateMentionAcknowledgeBody,
} from "../shared/mentions";
import { classifyChatAction, classifyShellCommand } from "../shared/chatCommandPolicy";
import {
  entityReferenceToQuery,
  parseEntityId,
  parseEntityUrl,
  parseNoteReference,
  tokenizeEntityReferences,
} from "../shared/entityReference";
import { resolveEntityTitleFromCache } from "../shared/previewData";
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
        target: "comment_11111111111111111111111111111111",
        body: { generation: 1, state: "handled" },
      }),
    ).toEqual({
      args: ["mention", "acknowledge", "comment_11111111111111111111111111111111", "--input", "-"],
      usesStdin: true,
    });
    expect(() =>
      buildMutationArguments({
        kind: "mentionAcknowledge",
        target: "comment_11111111111111111111111111111111",
        body: {},
      }),
    ).toThrow(/generation/i);
    expect(() =>
      buildMutationArguments({
        kind: "mentionAcknowledge",
        target: "comment_11111111111111111111111111111111",
        body: { generation: 0, state: "handled" },
      }),
    ).toThrow(/generation/i);
    expect(() =>
      buildMutationArguments({
        kind: "mentionAcknowledge",
        target: "comment_11111111111111111111111111111111",
        body: { generation: 1, state: "pending" },
      }),
    ).toThrow(/handled|deferred/i);
    expect(() =>
      validateMentionAcknowledgeBody({ generation: 1, state: "handled", extra: true }),
    ).toThrow(/unsupported/i);

    const mentionWithBothIds = {
      id: "mention_legacy_01",
      entry_id: "comment_22222222222222222222222222222222",
      task_id: "task_55555555555555555555555555555555",
      generation: 1,
      state: "pending",
    };
    expect(extractMentionInfo(mentionWithBothIds)).toEqual({
      entryId: "comment_22222222222222222222222222222222",
      taskId: "task_55555555555555555555555555555555",
      generation: 1,
      state: "pending",
      handled: false,
      canHandle: true,
    });
    expect(buildMentionAcknowledgeMutation(mentionWithBothIds)).toEqual({
      kind: "mentionAcknowledge",
      target: "comment_22222222222222222222222222222222",
      body: { generation: 1, state: "handled" },
    });
    expect(
      extractMentionInfo({
        entry_id: "comment_22222222222222222222222222222222",
        state: "pending",
      }).canHandle,
    ).toBe(false);
    expect(
      formatMentionAcknowledgeError({
        entryId: "comment_22222222222222222222222222222222",
        generation: 1,
        code: "conflict",
        error: "comment assignment, mention or body generation changed",
      }),
    ).toContain("Conflict handling mention comment_22222222222222222222222222222222 (Gen 1)");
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
        kind: "noteSet",
        revision: 2,
        body: {
          scope: "project",
          target_id: "project_44444444444444444444444444444444",
          content: "# Project notes\n",
          reason: "Document release steps",
        },
      }),
    ).toEqual({
      args: ["note", "set", "--input", "-"],
      usesStdin: true,
    });
    expect(validateNoteChangeReason("")).not.toBeNull();
    expect(validateNoteChangeReason("   \t\n  ")).not.toBeNull();
    expect(validateNoteChangeReason("has\0nul")).not.toBeNull();
    expect(validateNoteChangeReason("a".repeat(8193))).not.toBeNull();
    expect(validateNoteChangeReason("Document release steps")).toBeNull();
    expect(validateNoteChangeReason("a".repeat(8192))).toBeNull();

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

    // Sharing resource selection: Founder or target only (allowed in both ai and manual modes)
    const targetId = "agent_22222222222222222222222222222222";
    const delegateId = "agent_33333333333333333333333333333333";
    const aiTarget: AgentSnapshot = {
      raw: {},
      id: targetId,
      name: "Atlas",
      mode: "ai",
      revision: 1,
      founder: false,
      active: true,
    };
    const manualDelegate: AgentSnapshot = {
      raw: {},
      id: delegateId,
      name: "Ember",
      mode: "manual",
      revision: 1,
      founder: false,
      active: true,
    };
    expect(
      checkWritePolicy(aiFounder, {
        kind: "sharingSelect",
        target: targetId,
        revision: 1,
        body: { mode: "tmux", resource_id: "term_1" },
      }).allowed,
    ).toBe(true);
    expect(
      checkWritePolicy(aiTarget, {
        kind: "sharingSelect",
        target: targetId,
        revision: 1,
        body: { mode: "vnc", resource_id: "display-0" },
      }).allowed,
    ).toBe(true);
    expect(
      checkWritePolicy(manualDelegate, {
        kind: "sharingSelect",
        target: targetId,
        revision: 1,
        body: { mode: "tmux", resource_id: "term_1" },
      }).allowed,
    ).toBe(false);
    expect(
      checkWritePolicy(manualWorker, {
        kind: "sharingInput",
        target: "session_11111111111111111111111111111111",
      }).allowed,
    ).toBe(false);
    expect(
      checkWritePolicy(aiTarget, {
        kind: "sessionClose",
        target: "session_11111111111111111111111111111111",
        revision: 2,
        body: { action: "revoke" },
      }).allowed,
    ).toBe(true);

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

  it("builds and strictly validates typed task verify payloads for accept and rework", () => {
    const acceptPayload = buildTaskVerifyPayload({
      decision: "accept",
      specGeneration: 2,
      resultGeneration: 1,
      reason: "  Checks passed independently.  ",
    });
    expect(acceptPayload).toEqual({
      kind: "verify",
      spec_generation: 2,
      result_generation: 1,
      decision: "accept",
      reason: "Checks passed independently.",
    });
    expect(Object.keys(acceptPayload).sort()).toEqual([
      "decision",
      "kind",
      "reason",
      "result_generation",
      "spec_generation",
    ]);

    const reworkPayload = buildTaskVerifyPayload({
      decision: "rework",
      specGeneration: 3,
      resultGeneration: 2,
      reason: "Please cover stale conflict handling.",
    });
    expect(reworkPayload).toEqual({
      kind: "verify",
      spec_generation: 3,
      result_generation: 2,
      decision: "rework",
      reason: "Please cover stale conflict handling.",
    });

    expect(
      buildMutationArguments({
        kind: "taskChange",
        target: "task_55555555555555555555555555555555",
        revision: 5,
        body: { ...acceptPayload },
      }),
    ).toEqual({
      args: ["task", "change", "task_55555555555555555555555555555555", "--input", "-"],
      usesStdin: true,
    });
    expect(
      buildMutationArguments({
        kind: "taskChange",
        target: "task_55555555555555555555555555555555",
        revision: 5,
        body: { ...reworkPayload },
      }),
    ).toEqual({
      args: ["task", "change", "task_55555555555555555555555555555555", "--input", "-"],
      usesStdin: true,
    });

    // Rejects unsupported legacy fields and unknown keys
    expect(() =>
      buildMutationArguments({
        kind: "taskChange",
        target: "task_55555555555555555555555555555555",
        revision: 5,
        body: { status: "done", verified: true, verification_note: "looks good" },
      }),
    ).toThrow(/kind 'verify'|not supported/i);

    expect(() =>
      validateTaskVerifyBody({
        kind: "verify",
        spec_generation: 2,
        result_generation: 1,
        decision: "accept",
        reason: "ok",
        verified: true,
      }),
    ).toThrow(/not supported/i);

    // Rejects missing/zero generations, invalid decision, blank or NUL reason
    expect(() =>
      validateTaskVerifyBody({
        kind: "verify",
        spec_generation: 0,
        result_generation: 1,
        decision: "accept",
        reason: "ok",
      }),
    ).toThrow(/generation/i);
    expect(() =>
      validateTaskVerifyBody({
        kind: "verify",
        spec_generation: 2,
        result_generation: 0,
        decision: "rework",
        reason: "needs fix",
      }),
    ).toThrow(/generation/i);
    expect(() =>
      validateTaskVerifyBody({
        kind: "verify",
        spec_generation: 2,
        result_generation: 1,
        decision: "approve",
        reason: "ok",
      }),
    ).toThrow(/accept or rework/i);
    expect(() =>
      validateTaskVerifyBody({
        kind: "verify",
        spec_generation: 2,
        result_generation: 1,
        decision: "rework",
        reason: "   ",
      }),
    ).toThrow(/reason is required/i);
    expect(() =>
      validateTaskVerifyBody({
        kind: "verify",
        spec_generation: 2,
        result_generation: 1,
        decision: "accept",
        reason: "bad\0reason",
      }),
    ).toThrow(/NUL byte|too long/i);
  });

  it("builds exact read CLI arguments for supported hosted delivery queries and rejects unsupported ones", () => {
    expect(
      buildReadArguments({
        kind: "repositories",
        project: "project_44444444444444444444444444444444",
        limit: 2,
        cursor: "cur_repo_1",
      }),
    ).toEqual([
      "repository",
      "list",
      "--project",
      "project_44444444444444444444444444444444",
      "--limit",
      "2",
      "--cursor",
      "cur_repo_1",
    ]);
    expect(buildReadArguments({ kind: "repository", id: "repository_11111111111111111111111111111111" })).toEqual([
      "repository",
      "show",
      "repository_11111111111111111111111111111111",
    ]);
    expect(buildReadArguments({ kind: "products", limit: 10 })).toEqual([
      "software",
      "list",
      "--limit",
      "10",
    ]);
    expect(buildReadArguments({ kind: "product", id: "product_11111111111111111111111111111111" })).toEqual([
      "software",
      "show",
      "product_11111111111111111111111111111111",
    ]);
    expect(buildReadArguments({ kind: "build", id: "build_11111111111111111111111111111111" })).toEqual([
      "build",
      "show",
      "build_11111111111111111111111111111111",
    ]);
    expect(
      buildReadArguments({
        kind: "releases",
        product: "product_11111111111111111111111111111111",
        limit: 5,
        cursor: "cur_rel_1",
      }),
    ).toEqual([
      "release",
      "list",
      "--product",
      "product_11111111111111111111111111111111",
      "--limit",
      "5",
      "--cursor",
      "cur_rel_1",
    ]);
    expect(buildReadArguments({ kind: "release", id: "release_11111111111111111111111111111111" })).toEqual([
      "release",
      "show",
      "release_11111111111111111111111111111111",
    ]);

    expect(isPagedQuery("repositories")).toBe(true);
    expect(isPagedQuery("products")).toBe(true);
    expect(isPagedQuery("releases")).toBe(true);
    expect(isPagedQuery("build")).toBe(false);
    expect(isPagedQuery("repository")).toBe(false);
    expect(isPagedQuery("product")).toBe(false);
    expect(isPagedQuery("release")).toBe(false);

    // Unsupported plural `builds` and invalid filters must fail with code "invalid"
    const invalidCases = [
      { kind: "builds" },
      { kind: "releases" },
      { kind: "releases", product: "product_11111111111111111111111111111111", project: "project_foundation" },
      { kind: "repositories", product: "product_11111111111111111111111111111111" },
      { kind: "products", product: "product_11111111111111111111111111111111" },
      { kind: "build" },
      { kind: "build", id: "--flag" },
      { kind: "repositories", limit: 0 },
      { kind: "repositories", limit: 201 },
    ];
    for (const bad of invalidCases) {
      let caught: { code?: string } | undefined;
      try {
        buildReadArguments(bad as Parameters<typeof buildReadArguments>[0]);
      } catch (err) {
        caught = err as { code?: string };
      }
      expect(caught?.code).toBe("invalid");
    }
  });

  it("parses, maps, and tokenizes real fdn room messages, publication versions, notes, Adhoc, rooms, and projects", () => {
    const roomMessageId = "room_message_0196a1b2c3d4e5f60123456789abcdef";
    const pubVersionId = "publication_version_11223344556677889900aabbccddeeff";
    const helpMessageId = "message_help_fedcba98765432100123456789abcdef";
    const roomId = "room_abcdef0123456789abcdef0123456789";
    const projectId = "project_0123456789abcdef0123456789abcdef";
    const agentId = "agent_aabbccddeeff00112233445566778899";
    const previewDmRoom =
      "room_dm_11111111111111111111111111111111_22222222222222222222222222222222";
    const previewProjectRoom = "room_project_44444444444444444444444444444444";

    expect(parseEntityId(roomMessageId)).toEqual({ kind: "roomMessage", id: roomMessageId });
    expect(parseEntityId(roomMessageId)?.kind).not.toBe("room");
    expect(entityReferenceToQuery({ kind: "roomMessage", id: roomMessageId })).toEqual({
      kind: "roomMessage",
      id: roomMessageId,
    });

    expect(parseEntityId(pubVersionId)).toEqual({ kind: "publicationVersion", id: pubVersionId });
    expect(entityReferenceToQuery({ kind: "publicationVersion", id: pubVersionId })).toEqual({
      kind: "publicationVersion",
      id: pubVersionId,
    });

    expect(parseEntityId(helpMessageId)).toEqual({ kind: "message", id: helpMessageId });
    expect(parseEntityId("project_adhoc")).toEqual({ kind: "project", id: "project_adhoc" });
    expect(parseEntityId("project_foundation")).toEqual({
      kind: "project",
      id: "project_foundation",
    });
    expect(parseEntityId(projectId)).toEqual({ kind: "project", id: projectId });
    expect(parseEntityId(roomId)).toEqual({ kind: "room", id: roomId });
    expect(parseEntityId(previewDmRoom)).toEqual({ kind: "room", id: previewDmRoom });
    expect(parseEntityId(previewProjectRoom)).toEqual({ kind: "room", id: previewProjectRoom });

    const noteCases: Array<{
      id: string;
      parsed: ReturnType<typeof parseNoteReference>;
      query: ReturnType<typeof entityReferenceToQuery>;
    }> = [
      {
        id: "note_company",
        parsed: { scope: "company" },
        query: { kind: "note", scope: "company" },
      },
      {
        id: "note:company",
        parsed: { scope: "company" },
        query: { kind: "note", scope: "company" },
      },
      {
        id: `note_${projectId}`,
        parsed: { scope: "project", targetId: projectId },
        query: { kind: "note", scope: "project", id: projectId },
      },
      {
        id: "note_project_foundation",
        parsed: { scope: "project", targetId: "project_foundation" },
        query: { kind: "note", scope: "project", id: "project_foundation" },
      },
      {
        id: "note_project_adhoc",
        parsed: { scope: "project", targetId: "project_adhoc" },
        query: { kind: "note", scope: "project", id: "project_adhoc" },
      },
      {
        id: `note:project:${projectId}`,
        parsed: { scope: "project", targetId: projectId },
        query: { kind: "note", scope: "project", id: projectId },
      },
      {
        id: "note:project:project_adhoc",
        parsed: { scope: "project", targetId: "project_adhoc" },
        query: { kind: "note", scope: "project", id: "project_adhoc" },
      },
      {
        id: `note_${agentId}`,
        parsed: { scope: "agent", targetId: agentId },
        query: { kind: "note", scope: "agent", id: agentId },
      },
      {
        id: `note:agent:${agentId}`,
        parsed: { scope: "agent", targetId: agentId },
        query: { kind: "note", scope: "agent", id: agentId },
      },
    ];
    for (const tc of noteCases) {
      const ref = parseEntityId(tc.id);
      expect(ref).toEqual({ kind: "note", id: tc.id });
      expect(parseNoteReference(tc.id)).toEqual(tc.parsed);
      expect(entityReferenceToQuery(ref!)).toEqual(tc.query);
      expect(parseEntityUrl(`foundation://entity/${encodeURIComponent(tc.id)}`)).toEqual(ref);
    }

    const text = [
      `Msg @${roomMessageId}, bare ${roomMessageId}.`,
      `Version @{${pubVersionId}} and ${pubVersionId}:`,
      `Notes @note_company, note_${projectId}, @note_project_adhoc, and @{note_${agentId}}!`,
      `Projects (@project_adhoc) and @${projectId}; room @${roomId}.`,
    ].join(" ");
    const tokens = tokenizeEntityReferences(text).filter((s) => s.type === "entity");
    expect(tokens.map((t) => t.ref)).toEqual([
      { kind: "roomMessage", id: roomMessageId },
      { kind: "roomMessage", id: roomMessageId },
      { kind: "publicationVersion", id: pubVersionId },
      { kind: "publicationVersion", id: pubVersionId },
      { kind: "note", id: "note_company" },
      { kind: "note", id: `note_${projectId}` },
      { kind: "note", id: "note_project_adhoc" },
      { kind: "note", id: `note_${agentId}` },
      { kind: "project", id: "project_adhoc" },
      { kind: "project", id: projectId },
      { kind: "room", id: roomId },
    ]);

    expect(
      resolveEntityTitleFromCache(
        "note_company",
        [{ id: agentId, name: "SimWorker" }],
        [{ id: projectId, name: "Alpha" }, { id: "project_adhoc", name: "Adhoc" }],
        [],
        [],
        [{ id: "publication_11111111111111111111111111111111", title: "Spec", version_id: pubVersionId }],
        [{ id: roomId, kind: "project", project_id: projectId }],
      ),
    ).toBe("Company note");
    expect(
      resolveEntityTitleFromCache(
        `note_${projectId}`,
        [{ id: agentId, name: "SimWorker" }],
        [{ id: projectId, name: "Alpha" }],
        [],
        [],
        [],
        [],
      ),
    ).toBe("Project note: Alpha");
    expect(
      resolveEntityTitleFromCache(
        `note_${agentId}`,
        [{ id: agentId, name: "SimWorker" }],
        [],
        [],
        [],
        [],
        [],
      ),
    ).toBe("Agent note: SimWorker");
    expect(
      resolveEntityTitleFromCache(
        pubVersionId,
        [],
        [],
        [],
        [],
        [{ id: "publication_11111111111111111111111111111111", title: "Spec", version_id: pubVersionId }],
        [],
      ),
    ).toBe("Spec (version)");
    expect(
      resolveEntityTitleFromCache(
        roomId,
        [],
        [{ id: projectId, name: "Alpha" }],
        [],
        [],
        [],
        [{ id: roomId, kind: "project", project_id: projectId }],
      ),
    ).toBe("#Alpha");
  });

  it("rejects malformed IDs and keeps them as plain text so room messages never fall through to rooms", () => {
    const malformedIds = [
      "room_message",
      "room_message_",
      "room_message_bad",
      "room_message_0196a1b2c3d4e5f6",
      "room_message_0196a1b2c3d4e5f60123456789abcdef0",
      "room_message_0196A1B2C3D4E5F60123456789ABCDEF",
      "room_bad",
      "room_project_bad",
      "room_project_adhoc",
      "room_dm_1111_2222",
      "publication_version_bad",
      "publication_version_11223344",
      "publication_version_11223344556677889900aabbccddeeff0",
      "note_company_extra",
      "note_project_bad",
      "note_project_project_0123456789abcdef0123456789abcdef",
      "note_agent_bad",
      "note_agent_foundation",
      "note:ubuntu-packaging",
      "note:project:bad",
      "note:agent:bad",
      "note:",
      "project_adhoc_extra",
      "project_bad",
      "project_0123456789abcdef0123456789abcde",
      "project_0123456789abcdef0123456789abcdef0",
    ];
    for (const bad of malformedIds) {
      expect(parseEntityId(bad)).toBeNull();
      expect(parseEntityUrl(`foundation://entity/${encodeURIComponent(bad)}`)).toBeNull();
    }

    expect(parseEntityUrl("foundation://entity//project_adhoc")).toBeNull();
    expect(parseEntityUrl("foundation://entity/project_adhoc/extra")).toBeNull();
    expect(parseEntityUrl("foundation://entity/note_company%2Fextra")).toBeNull();
    expect(parseEntityUrl("foundation://entity/%20project_adhoc")).toBeNull();
    expect(parseEntityUrl("foundation://entity/project_adhoc?x=1")).toBeNull();
    expect(parseEntityUrl("foundation://entity/project_adhoc#frag")).toBeNull();

    const roomMsgId = "room_message_0196a1b2c3d4e5f60123456789abcdef";
    const pubVerId = "publication_version_11223344556677889900aabbccddeeff";
    const projId = "project_0123456789abcdef0123456789abcdef";
    const agentId = "agent_aabbccddeeff00112233445566778899";

    const plainTextSamples = [
      "@room_message_bad @room_message_0196a1b2c3d4e5f60123456789abcdef0 @{room_message_bad}",
      "@publication_version_short publication_version_11223344556677889900aabbccddeeff0",
      "@note_company_extra note_company.md @note_project_bad @note_agent_bad note:ubuntu-packaging",
      "@project_adhoc_extra project_adhoc.json project_adhoc-v2 foo-project_adhoc",
      "user@project_adhoc https://example.com/project_adhoc https://example.com/@project_adhoc /tmp/note_company",
      "https://example.com/?id=project_adhoc HTTPS://example.com/#note_company foundation://entity/project_adhoc/extra",
      "note:bad:project_adhoc x_project_adhoc task_55555555555555555555555555555555extra",
      "@room_bad @room_project_adhoc room_message_1234:extra",
      // Path suffixes in @ and bare forms must remain entirely plain text
      `@${roomMsgId}/extra`,
      `${roomMsgId}/extra`,
      `@${roomMsgId}/`,
      `@${pubVerId}/extra`,
      `${pubVerId}/extra`,
      "@note_company/extra",
      "note_company/extra",
      `@note_${projId}/extra`,
      `note_${projId}/extra`,
      "@note_project_adhoc/extra",
      "note_project_adhoc/extra",
      `@note_${agentId}/extra`,
      `note_${agentId}/extra`,
      "@project_adhoc/extra",
      "project_adhoc/extra",
      `@${projId}/extra`,
      "@note:company/extra",
      "note:project:project_adhoc/extra",
      `@${roomMsgId}?raw=1`,
      "@project_adhoc?x=1",
      "@project_adhoc#frag",
      "@project_adhoc\\extra",
      // Invalid or unfinished braced references must never fall back to interior bare/@ matches
      "@{project_adhoc",
      `@{${roomMsgId}`,
      `@{${pubVerId}`,
      "@{note_company",
      `@{note_${projId}`,
      "@{note_project_adhoc",
      `@{note_${agentId}`,
      "@{ project_adhoc",
      "@{ project_adhoc }",
      "@{note_company/extra}",
      "@{project_adhoc/extra}",
      `@{${roomMsgId}/extra}`,
      `@{${pubVerId}/extra}`,
      `@{note_${projId}/extra}`,
      `@{note_${agentId}/extra}`,
      "@{project_adhoc}/extra",
      "@{note_company}/extra",
      "@{project_adhoc}extra",
      "@{project_adhoc}}",
      "@{{project_adhoc}}",
      "@{@{project_adhoc}}",
      "@{@project_adhoc}",
      "@{project_adhoc extra}",
      "@{extra project_adhoc}",
      "foo@{project_adhoc}",
      "{project_adhoc}",
      "{@project_adhoc}",
      "project_adhoc}",
      "@project_adhoc}",
      "@@project_adhoc",
      "@@{project_adhoc}",
    ];
    for (const sample of plainTextSamples) {
      const segs = tokenizeEntityReferences(sample, (name) =>
        name === "Atlas" ? { kind: "agent", id: agentId } : null,
      );
      expect(segs.filter((s) => s.type === "entity"), sample).toEqual([]);
      expect(segs.map((s) => (s.type === "text" ? s.value : "")).join(""), sample).toBe(sample);
    }

    // Valid references alongside malformed path-suffix and unfinished/invalid braced tokens still resolve
    const mixedText = [
      `Bad @${roomMsgId}/extra and @{project_adhoc and @{note_company/extra}`,
      `Good @${roomMsgId}? @{${pubVerId}}, @note_company, @{project_adhoc}, and @{Atlas}.`,
    ].join(" ");
    const mixedEntities = tokenizeEntityReferences(mixedText, (name) =>
      name === "Atlas" ? { kind: "agent", id: agentId } : null,
    ).filter((s) => s.type === "entity");
    expect(mixedEntities.map((e) => e.ref)).toEqual([
      { kind: "roomMessage", id: roomMsgId },
      { kind: "publicationVersion", id: pubVerId },
      { kind: "note", id: "note_company" },
      { kind: "project", id: "project_adhoc" },
      { kind: "agent", id: agentId },
    ]);
  });
});
