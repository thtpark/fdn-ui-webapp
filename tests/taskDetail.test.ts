import { describe, expect, it } from "vitest";
import {
  extractOpaqueWorkspaceRef,
  extractSubmittedResult,
  extractTaskDetailMetadata,
  extractTaskInputFiles,
  extractTaskPublicationPins,
  formatShortSha256,
  formatTaskImportance,
  formatTaskPriority,
  isOpaqueWorkspaceRef,
  resolveSelectedTask,
  sanitizeTaskForTechnicalDetails,
  sanitizeTaskHistoryForDetails,
} from "../shared/taskDetail";
import type { JSONObject } from "../shared/types";

describe("shared/taskDetail", () => {
  describe("extractSubmittedResult", () => {
    it("reads ordered evidence strings from result.evidence array", () => {
      const task: JSONObject = {
        id: "task_child_1",
        result: {
          run_id: "run_001",
          spec_generation: 2,
          summary: "Completed child execution.",
          evidence: [
            "First check: unit regressions passed (18/18).",
            "Second check: local fixture verified in browser.",
          ],
        },
      };

      const extracted = extractSubmittedResult(task);
      expect(extracted).toEqual({
        present: true,
        summary: "Completed child execution.",
        evidence: [
          "First check: unit regressions passed (18/18).",
          "Second check: local fixture verified in browser.",
        ],
        runId: "run_001",
        specGeneration: 2,
      });
    });

    it("filters blank entries while preserving order of non-empty strings", () => {
      const task: JSONObject = {
        result: {
          summary: "Checked edge cases.",
          evidence: ["", "  ", "Check A", 42 as unknown as string, "Check B", "\t\n"],
        },
      };

      expect(extractSubmittedResult(task)).toEqual({
        present: true,
        summary: "Checked edge cases.",
        evidence: ["Check A", "Check B"],
        runId: undefined,
        specGeneration: undefined,
      });
    });

    it("handles empty, null, or omitted evidence and empty summary", () => {
      expect(extractSubmittedResult({ result: { summary: "Done", evidence: [] } })).toEqual({
        present: true,
        summary: "Done",
        evidence: [],
        runId: undefined,
        specGeneration: undefined,
      });

      expect(extractSubmittedResult({ result: { summary: "   ", evidence: null } })).toEqual({
        present: true,
        summary: undefined,
        evidence: [],
        runId: undefined,
        specGeneration: undefined,
      });

      expect(extractSubmittedResult({ result: { summary: "Only summary" } })).toEqual({
        present: true,
        summary: "Only summary",
        evidence: [],
        runId: undefined,
        specGeneration: undefined,
      });
    });

    it("returns present=false when task has no result", () => {
      expect(extractSubmittedResult({})).toEqual({ present: false, evidence: [] });
      expect(extractSubmittedResult({ result: null })).toEqual({ present: false, evidence: [] });
      expect(extractSubmittedResult(undefined)).toEqual({ present: false, evidence: [] });
    });

    it("supports legacy single-string evidence defensively", () => {
      expect(
        extractSubmittedResult({ result: { summary: "Legacy", evidence: "Single check passed" } }),
      ).toEqual({
        present: true,
        summary: "Legacy",
        evidence: ["Single check passed"],
        runId: undefined,
        specGeneration: undefined,
      });
    });
  });

  describe("formatTaskImportance", () => {
    it("formats numeric fdn importance levels 1-3 accurately", () => {
      expect(formatTaskImportance(1)).toEqual({ level: 1, label: "1 (Low)", isEmpty: false });
      expect(formatTaskImportance(2)).toEqual({ level: 2, label: "2 (Normal)", isEmpty: false });
      expect(formatTaskImportance(3)).toEqual({ level: 3, label: "3 (High)", isEmpty: false });
      expect(formatTaskImportance(4)).toEqual({ level: 4, label: "4", isEmpty: false });
    });

    it("handles numeric strings and legacy string labels", () => {
      expect(formatTaskImportance("3")).toEqual({ level: 3, label: "3 (High)", isEmpty: false });
      expect(formatTaskImportance(" 1 ")).toEqual({ level: 1, label: "1 (Low)", isEmpty: false });
      expect(formatTaskImportance("high")).toEqual({ label: "High", isEmpty: false });
      expect(formatTaskImportance("normal")).toEqual({ label: "Normal", isEmpty: false });
      expect(formatTaskImportance("medium")).toEqual({ label: "Normal", isEmpty: false });
      expect(formatTaskImportance("low")).toEqual({ label: "Low", isEmpty: false });
    });

    it("reports Not set instead of inventing normal for empty or invalid values", () => {
      for (const value of [undefined, null, "", "   ", 0, -1, 2.5, Number.NaN, false, {}]) {
        expect(formatTaskImportance(value as JSONObject)).toEqual({
          label: "Not set",
          isEmpty: true,
        });
      }
    });
  });

  describe("formatTaskPriority", () => {
    it("formats numeric priority levels and marks missing values as Not set", () => {
      expect(formatTaskPriority(1)).toEqual({ level: 1, label: "P1", isEmpty: false });
      expect(formatTaskPriority(2)).toEqual({ level: 2, label: "P2", isEmpty: false });
      expect(formatTaskPriority(4)).toEqual({ level: 4, label: "P4", isEmpty: false });
      expect(formatTaskPriority("3")).toEqual({ level: 3, label: "P3", isEmpty: false });
      expect(formatTaskPriority(undefined)).toEqual({ label: "Not set", isEmpty: true });
      expect(formatTaskPriority(0)).toEqual({ label: "Not set", isEmpty: true });
      expect(formatTaskPriority("")).toEqual({ label: "Not set", isEmpty: true });
    });
  });

  describe("extractOpaqueWorkspaceRef", () => {
    it("returns valid opaque workspace_ref values", () => {
      expect(isOpaqueWorkspaceRef("workspace_a1ed831cf6d29e7e8c347adbec58ede3")).toBe(true);
      expect(
        extractOpaqueWorkspaceRef({
          workspace_ref: "workspace_a1ed831cf6d29e7e8c347adbec58ede3",
        }),
      ).toBe("workspace_a1ed831cf6d29e7e8c347adbec58ede3");
      expect(extractOpaqueWorkspaceRef({ workspace_ref: "  workspace_fixture-1.0  " })).toBe(
        "workspace_fixture-1.0",
      );
    });

    it("ignores legacy workspace field and rejects local filesystem paths", () => {
      expect(
        extractOpaqueWorkspaceRef({ workspace: "/home/agent2/workspaces/project" }),
      ).toBeUndefined();
      expect(
        extractOpaqueWorkspaceRef({
          workspace: "/home/agent2/workspaces/project",
          workspace_ref: "workspace_abc123",
        }),
      ).toBe("workspace_abc123");

      for (const bad of [
        "",
        "   ",
        "/home/agent2/workspaces/project",
        "/tmp/fdn-workspace",
        "C:\\Users\\agent\\workspace",
        "~/workspaces/project",
        "../workspace",
        "dir/subdir",
        "workspace..escape",
        "workspace with spaces",
        ".hidden",
      ]) {
        expect(extractOpaqueWorkspaceRef({ workspace_ref: bad })).toBeUndefined();
      }
    });
  });

  describe("extractTaskDetailMetadata & sanitizeTaskForTechnicalDetails", () => {
    it("extracts full metadata accurately and strips path fields from technical details", () => {
      const task: JSONObject = {
        id: "task_123",
        priority: 2,
        importance: 3,
        workspace_ref: "workspace_a1ed831cf6d29e7e8c347adbec58ede3",
        workspace: "/home/private/secret/path",
      };

      expect(extractTaskDetailMetadata(task)).toEqual({
        priority: { level: 2, label: "P2", isEmpty: false },
        importance: { level: 3, label: "3 (High)", isEmpty: false },
        workspaceRef: "workspace_a1ed831cf6d29e7e8c347adbec58ede3",
      });

      const sanitized = sanitizeTaskForTechnicalDetails(task);
      expect(sanitized.workspace).toBeUndefined();
      expect(sanitized.workspace_ref).toBe("workspace_a1ed831cf6d29e7e8c347adbec58ede3");
      expect(JSON.stringify(sanitized)).not.toContain("/home/private/secret/path");

      const badRefSanitized = sanitizeTaskForTechnicalDetails({
        id: "task_456",
        workspace_ref: "/home/private/leaked",
      });
      expect(badRefSanitized.workspace_ref).toBeUndefined();
      expect(JSON.stringify(badRefSanitized)).not.toContain("/home/private/leaked");

      const sanitizedHistory = sanitizeTaskHistoryForDetails([
        {
          sequence: 1,
          action: "workspace",
          snapshot: {
            id: "task_123",
            workspace_ref: "workspace_a1ed831cf6d29e7e8c347adbec58ede3",
            workspace: "/home/private/history-secret",
          },
        },
        {
          sequence: 2,
          action: "edit",
          snapshot: {
            id: "task_123",
            workspace_ref: "/tmp/malformed-path",
          },
        },
        { sequence: 3, summary: "Entry without snapshot" },
      ]);
      expect(JSON.stringify(sanitizedHistory)).toContain("workspace_a1ed831cf6d29e7e8c347adbec58ede3");
      expect(JSON.stringify(sanitizedHistory)).not.toContain("/home/private/history-secret");
      expect(JSON.stringify(sanitizedHistory)).not.toContain("/tmp/malformed-path");
      expect(sanitizedHistory[2]).toEqual({ sequence: 3, summary: "Entry without snapshot" });
    });
  });

  describe("resolveSelectedTask", () => {
    it("ignores mismatched detail IDs, prefers newer revisions across raw/all lists, and checks rawTasks", () => {
      const oldDetail: JSONObject = { id: "task_a", revision: 2, title: "Old A", importance: 2 };
      const olderAll: JSONObject = { id: "task_a", revision: 3, title: "All A", importance: 2 };
      const freshRaw: JSONObject = { id: "task_a", revision: 5, title: "Fresh Raw A", importance: 3 };
      const freshList: JSONObject = { id: "task_a", revision: 4, title: "Fresh A", importance: 3 };
      const wrongDetail: JSONObject = { id: "task_other", revision: 99, title: "Wrong" };
      const archivedRaw: JSONObject = { id: "task_arch", revision: 1, title: "Archived" };

      expect(resolveSelectedTask("task_a", wrongDetail, [freshList])).toEqual(freshList);
      expect(resolveSelectedTask("task_a", oldDetail, [freshList])).toEqual(freshList);
      expect(resolveSelectedTask("task_a", oldDetail, [olderAll], [freshRaw])).toEqual(freshRaw);
      expect(resolveSelectedTask("task_a", undefined, [olderAll], [freshRaw])).toEqual(freshRaw);
      expect(
        resolveSelectedTask("task_a", { id: "task_a", revision: 4, title: "Detail A" }, [freshList]),
      ).toEqual({ id: "task_a", revision: 4, title: "Detail A" });
      expect(resolveSelectedTask("task_arch", undefined, [freshList], [archivedRaw])).toEqual(
        archivedRaw,
      );
      expect(resolveSelectedTask(undefined, oldDetail, [freshList])).toBeUndefined();
    });
  });

  describe("extractTaskPublicationPins", () => {
    const PIN_V1 = {
      publication_id: "publication_11111111111111111111111111111111",
      version_id: "publication_version_11111111111111111111111111111111",
      kind: "skill",
      scope: "project",
      target_id: "project_11111111111111111111111111111111",
      title: "Release Checklist",
      revision: 1,
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };
    const PIN_V2 = {
      publication_id: "publication_22222222222222222222222222222222",
      version_id: "publication_version_22222222222222222222222222222222",
      kind: "diary",
      scope: "company",
      title: "Ops Diary",
      revision: 3,
      sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    };

    it("extracts server-shaped publication_pins in order and deduplicates by version_id", () => {
      const task: JSONObject = {
        id: "task_1",
        publication_pins: [
          PIN_V1,
          { ...PIN_V1, title: "Duplicate That Must Be Ignored", revision: 9 },
          PIN_V2,
        ],
      };

      expect(extractTaskPublicationPins(task)).toEqual([
        {
          publicationId: "publication_11111111111111111111111111111111",
          versionId: "publication_version_11111111111111111111111111111111",
          kind: "skill",
          scope: "project",
          targetId: "project_11111111111111111111111111111111",
          title: "Release Checklist",
          revision: 1,
          sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        {
          publicationId: "publication_22222222222222222222222222222222",
          versionId: "publication_version_22222222222222222222222222222222",
          kind: "diary",
          scope: "company",
          targetId: undefined,
          title: "Ops Diary",
          revision: 3,
          sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
      ]);
    });

    it("ignores non-server pinned_publications and malformed entries", () => {
      expect(
        extractTaskPublicationPins({
          pinned_publications: [PIN_V1],
        }),
      ).toEqual([]);

      expect(
        extractTaskPublicationPins({
          publication_pins: [
            null,
            "bad",
            { publication_id: "publication_11111111111111111111111111111111", version_id: "   " },
            {
              publication_id: "publication_33333333333333333333333333333333",
              version_id: " publication_version_33333333333333333333333333333333 ",
              revision: 0,
              title: "  ",
            },
          ],
        }),
      ).toEqual([
        {
          publicationId: "publication_33333333333333333333333333333333",
          versionId: "publication_version_33333333333333333333333333333333",
          title: undefined,
          kind: undefined,
          scope: undefined,
          targetId: undefined,
          revision: undefined,
          sha256: undefined,
        },
      ]);

      expect(extractTaskPublicationPins(undefined)).toEqual([]);
      expect(extractTaskPublicationPins({})).toEqual([]);
    });
  });

  describe("extractTaskInputFiles", () => {
    it("extracts server-shaped input_files in order, preserves zero-byte files, and deduplicates by id", () => {
      const task: JSONObject = {
        id: "task_1",
        input_files: [
          {
            id: "file_11111111111111111111111111111111",
            name: "spec.md",
            media_type: "text/markdown",
            size: 2048,
            sha256: "1111111111111111111111111111111111111111111111111111111111111111",
          },
          {
            id: "file_11111111111111111111111111111111",
            name: "duplicate-spec.md",
            media_type: "text/plain",
            size: 9999,
          },
          {
            id: "file_22222222222222222222222222222222",
            name: "empty.txt",
            media_type: "text/plain",
            size: 0,
            sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          },
        ],
      };

      expect(extractTaskInputFiles(task)).toEqual([
        {
          id: "file_11111111111111111111111111111111",
          name: "spec.md",
          mediaType: "text/markdown",
          size: 2048,
          sha256: "1111111111111111111111111111111111111111111111111111111111111111",
        },
        {
          id: "file_22222222222222222222222222222222",
          name: "empty.txt",
          mediaType: "text/plain",
          size: 0,
          sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        },
      ]);
    });

    it("skips malformed entries and negative sizes", () => {
      expect(
        extractTaskInputFiles({
          input_files: [
            null,
            42,
            { id: "   ", name: "missing-id.txt" },
            { id: " file_33333333333333333333333333333333 ", name: "  ", size: -5 },
          ],
        }),
      ).toEqual([
        {
          id: "file_33333333333333333333333333333333",
          name: undefined,
          mediaType: undefined,
          size: undefined,
          sha256: undefined,
        },
      ]);
      expect(extractTaskInputFiles(undefined)).toEqual([]);
      expect(extractTaskInputFiles({})).toEqual([]);
    });
  });

  describe("formatShortSha256", () => {
    it("truncates long hashes and omits blank values", () => {
      expect(
        formatShortSha256("9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"),
      ).toBe("9f86d081884c7d…");
      expect(formatShortSha256("short-hash")).toBe("short-hash");
      expect(formatShortSha256("   ")).toBeUndefined();
      expect(formatShortSha256(undefined)).toBeUndefined();
    });
  });
});
