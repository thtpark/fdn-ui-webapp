import { describe, expect, it } from "vitest";
import {
  buildGlobalArgs,
  buildMutationArguments,
  buildReadArguments,
  InvalidRequestError,
  isPagedQuery,
  isSubscribableQuery,
  isSupportedReadQueryKind,
  PAGED_QUERY_KINDS,
  queryKey,
  validateReadQuery,
} from "../shared/commands";
import { classifyChatAction, classifyShellCommand } from "../shared/chatCommandPolicy";
import { parseEntityId, parseEntityUrl, tokenizeEntityReferences } from "../shared/entityReference";
import { checkWritePolicy } from "../shared/writePolicy";
import { READ_QUERY_KINDS, type AgentSnapshot, type ReadQuery, type ReadQueryKind } from "../shared/types";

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

  it("rejects missing, malformed, and unsupported read query kinds including repositories and products", () => {
    const invalidCases: Array<{ input: unknown; messageMatch: RegExp }> = [
      { input: null, messageMatch: /JSON object/i },
      { input: [], messageMatch: /JSON object/i },
      { input: "tasks", messageMatch: /JSON object/i },
      { input: {}, messageMatch: /requires a 'kind'/i },
      { input: { kind: null }, messageMatch: /requires a 'kind'/i },
      { input: { kind: "" }, messageMatch: /non-empty string/i },
      { input: { kind: "   " }, messageMatch: /non-empty string/i },
      { input: { kind: 42 }, messageMatch: /non-empty string/i },
      { input: { kind: "unknownKind" }, messageMatch: /Unsupported read query kind 'unknownKind'/i },
      { input: { kind: "repositories" }, messageMatch: /Unsupported read query kind 'repositories'/i },
      { input: { kind: "products" }, messageMatch: /Unsupported read query kind 'products'/i },
      { input: { kind: "builds" }, messageMatch: /Unsupported read query kind 'builds'/i },
      { input: { kind: "build", id: "build_1" }, messageMatch: /Unsupported read query kind 'build'/i },
      { input: { kind: "releases" }, messageMatch: /Unsupported read query kind 'releases'/i },
      { input: { kind: "toString" }, messageMatch: /Unsupported read query kind 'toString'/i },
      { input: { kind: "constructor" }, messageMatch: /Unsupported read query kind 'constructor'/i },
      { input: { kind: "task" }, messageMatch: /Choose a valid task ID/i },
      { input: { kind: "task", id: 123 }, messageMatch: /must be a string/i },
      { input: { kind: "task", id: "-bad" }, messageMatch: /cannot start with '-'/i },
      { input: { kind: "tasks", limit: 0 }, messageMatch: /Page size must be 1-200/i },
      { input: { kind: "tasks", limit: 201 }, messageMatch: /Page size must be 1-200/i },
      { input: { kind: "tasks", limit: 1.5 }, messageMatch: /Page size must be 1-200/i },
      { input: { kind: "tasks", limit: "50" }, messageMatch: /Page size must be 1-200/i },
      { input: { kind: "tasks", archived: "yes" }, messageMatch: /must be a boolean/i },
      { input: { kind: "note", scope: "invalid" }, messageMatch: /note scope/i },
      { input: { kind: "note", scope: "company", id: "proj_1" }, messageMatch: /no target ID/i },
      { input: { kind: "provider", id: "invalid" }, messageMatch: /supported provider/i },
      { input: { kind: "fileChunk", id: "file_1", offset: -1 }, messageMatch: /file chunk offset/i },
    ];

    for (const { input, messageMatch } of invalidCases) {
      let caughtValidate: unknown;
      try {
        validateReadQuery(input);
      } catch (err) {
        caughtValidate = err;
      }
      expect(caughtValidate).toBeInstanceOf(InvalidRequestError);
      const err = caughtValidate as InvalidRequestError;
      expect(err.code).toBe("invalid");
      expect(err.retryable).toBe(false);
      expect(err.message).toMatch(messageMatch);
      expect(err.message).not.toMatch(/cannot read properties|typeerror|undefined/i);

      expect(() => buildReadArguments(input as ReadQuery)).toThrow(InvalidRequestError);
    }

    expect(isSupportedReadQueryKind("tasks")).toBe(true);
    expect(isSupportedReadQueryKind("repositories")).toBe(false);
    expect(isSupportedReadQueryKind("products")).toBe(false);
    expect(isSupportedReadQueryKind("toString")).toBe(false);
    expect(isSubscribableQuery("tasks")).toBe(true);
    expect(isSubscribableQuery("repositories" as ReadQueryKind)).toBe(false);
    expect(isSubscribableQuery("products" as ReadQueryKind)).toBe(false);
    expect(isPagedQuery("tasks")).toBe(true);
    expect(isPagedQuery("repositories" as ReadQueryKind)).toBe(false);
  });

  it("validates and builds CLI arguments for every supported read query kind and all paginated reads", () => {
    const sampleQueryForKind = (kind: ReadQueryKind): ReadQuery => {
      switch (kind) {
        case "usageQuery":
          return { kind, start: "2026-12-01", end: "2026-12-31", id: "agent_1" };
        case "note":
        case "noteHistory":
          return { kind, scope: "project", id: "project_1" };
        case "provider":
          return { kind, id: "codex" };
        case "fileChunk":
          return { kind, id: "file_1", offset: 0 };
        case "announcementAudience":
          return { kind, scope: "project", project: "project_1" };
        case "tasks":
          return { kind, project: "project_1", limit: 25, cursor: "cur_1" };
        case "events":
          return { kind, project: "project_1", limit: 25, cursor: "seq_10" };
        case "inbox":
        case "mentions":
        case "files":
        case "publications":
        case "messageHistory":
          return { kind, limit: 25, cursor: "cur_1" };
        case "taskOccurrences":
        case "discussion":
        case "threadPage":
        case "roomMessages":
        case "publicationVersions":
          return { kind, id: "entity_1", limit: 25, cursor: "cur_1" };
        case "agent":
        case "environment":
        case "modelOptions":
        case "usage":
        case "project":
        case "task":
        case "taskRecurrence":
        case "taskHistory":
        case "runs":
        case "run":
        case "entry":
        case "message":
        case "thread":
        case "messageDiagnostics":
        case "room":
        case "roomMessage":
        case "knowledgeItem":
        case "knowledgeHistory":
        case "session":
        case "grant":
        case "diagnostics":
        case "operation":
        case "guide":
        case "file":
        case "publication":
        case "publicationVersion":
        case "additionStatus":
        case "assistanceStatus":
        case "sharing":
        case "sharingSessions":
        case "sharingStatus":
          return { kind, id: "entity_1" };
        default:
          return { kind };
      }
    };

    for (const kind of READ_QUERY_KINDS) {
      const sample = sampleQueryForKind(kind);
      const validated = validateReadQuery(sample);
      expect(validated.kind).toBe(kind);
      const args = buildReadArguments(validated);
      expect(args.length).toBeGreaterThan(0);
      if (PAGED_QUERY_KINDS.has(kind)) {
        expect(args).toContain("--limit");
        expect(args).toContain("25");
        expect(args).toContain(kind === "events" ? "--since" : "--cursor");
      }
    }
  });
});
