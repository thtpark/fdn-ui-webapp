import { describe, expect, it } from "vitest";
import {
  canReplyToDiscussionEntry,
  formatDiscussionExcerpt,
  formatDiscussionParentId,
  getDiscussionParentId,
  getReplyableCommentId,
  indexDiscussionEntriesById,
  inspectCommentReplyTarget,
  INVALID_REPLY_PARENT_ERROR,
  isValidCommentReplyParentId,
  resolveDiscussionParent,
} from "../shared/discussion";

const TASK_A = "task_11111111111111111111111111111111";
const TASK_B = "task_22222222222222222222222222222222";
const PARENT_A = "comment_aaaa1111222233334444555566667777";
const PARENT_B = "comment_bbbb9999888877776666555544443333";
const REPLY_A = "comment_cccc1111222233334444555566667777";
const UNLOADED_PARENT = "comment_ffff0000111122223333444455556666";
const WORKLOG_A = "worklog_11111111111111111111111111111111";
const RUN_A = "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const PREVIEW_ENTRY_A = "entry_000000000000000000000000000003e8";

describe("shared/discussion parent resolution", () => {
  it("reads persisted parent_id for comments and ignores top-level, worklog, self-parent, and reply_to_id-only entries", () => {
    expect(
      getDiscussionParentId({
        id: REPLY_A,
        kind: "comment",
        parent_id: `  ${PARENT_A}  `,
      }),
    ).toBe(PARENT_A);

    expect(
      getDiscussionParentId({
        id: REPLY_A,
        kind: "comment",
        parent_id: PARENT_A,
        reply_to_id: PARENT_B,
      }),
    ).toBe(PARENT_A);

    expect(getDiscussionParentId({ id: PARENT_A, kind: "comment" })).toBeUndefined();
    expect(getDiscussionParentId({ id: PARENT_A, kind: "comment", parent_id: "" })).toBeUndefined();
    expect(getDiscussionParentId({ id: PARENT_A, kind: "comment", parent_id: "   " })).toBeUndefined();
    expect(getDiscussionParentId({ id: PARENT_A, kind: "comment", parent_id: null })).toBeUndefined();
    expect(
      getDiscussionParentId({ id: REPLY_A, kind: "comment", reply_to_id: PARENT_A }),
    ).toBeUndefined();
    expect(
      getDiscussionParentId({ id: PARENT_A, kind: "comment", parent_id: PARENT_A }),
    ).toBeUndefined();
    expect(
      getDiscussionParentId({
        id: "worklog_11111111111111111111111111111111",
        kind: "worklog",
        parent_id: PARENT_A,
      }),
    ).toBeUndefined();
  });

  it("formats short parent IDs distinctly for random-hex, zero-padded, and short IDs", () => {
    expect(formatDiscussionParentId(PARENT_A)).toBe("comment_aaaa1111…7777");
    expect(formatDiscussionParentId(PARENT_B)).toBe("comment_bbbb9999…3333");

    const seq1 = formatDiscussionParentId("entry_000000000000000000000000000003ed");
    const seq2 = formatDiscussionParentId("entry_000000000000000000000000000003f2");
    expect(seq1).toBe("entry_00000000…03ed");
    expect(seq2).toBe("entry_00000000…03f2");
    expect(seq1).not.toBe(seq2);

    expect(formatDiscussionParentId("comment_parent_1")).toBe("comment_parent_1");
    expect(formatDiscussionParentId("comment_parent_2")).toBe("comment_parent_2");
  });

  it("normalizes and truncates parent excerpts cleanly", () => {
    expect(formatDiscussionExcerpt("  First line\n\nSecond\tline  ")).toBe("First line Second line");
    expect(formatDiscussionExcerpt("   \n\t  ")).toBeUndefined();
    expect(formatDiscussionExcerpt(undefined)).toBeUndefined();
    expect(formatDiscussionExcerpt("a".repeat(100), 20)).toBe(`${"a".repeat(19)}…`);
  });

  it("indexes loaded entries scoped strictly to the selected task", () => {
    const map = indexDiscussionEntriesById(
      [
        { id: PARENT_A, task_id: TASK_A, kind: "comment", body: "Parent A" },
        { id: PARENT_B, task_id: TASK_B, kind: "comment", body: "Other task comment" },
      ],
      TASK_A,
    );
    expect(map.has(PARENT_A)).toBe(true);
    expect(map.has(PARENT_B)).toBe(false);
  });

  it("distinguishes loaded in-timeline, loaded off-slice, and unloaded parents without misattribution", () => {
    const loadedById = indexDiscussionEntriesById(
      [
        {
          id: PARENT_A,
          task_id: TASK_A,
          kind: "comment",
          author_id: "agent_11111111111111111111111111111111",
          body: "First parent body",
        },
        {
          id: PARENT_B,
          task_id: TASK_A,
          kind: "comment",
          author_id: "agent_22222222222222222222222222222222",
          body: "Second parent body",
        },
      ],
      TASK_A,
    );
    const visibleIds = new Set([PARENT_A, REPLY_A]);

    const inTimeline = resolveDiscussionParent(
      { id: REPLY_A, kind: "comment", parent_id: PARENT_A },
      loadedById,
      visibleIds,
    );
    expect(inTimeline).toMatchObject({
      parentId: PARENT_A,
      shortId: "comment_aaaa1111…7777",
      inLoadedPage: true,
      inTimeline: true,
      authorId: "agent_11111111111111111111111111111111",
      excerpt: "First parent body",
      reference: { kind: "comment", id: PARENT_A },
    });

    const loadedOffSlice = resolveDiscussionParent(
      { id: REPLY_A, kind: "comment", parent_id: PARENT_B },
      loadedById,
      visibleIds,
    );
    expect(loadedOffSlice).toMatchObject({
      parentId: PARENT_B,
      shortId: "comment_bbbb9999…3333",
      inLoadedPage: true,
      inTimeline: false,
      authorId: "agent_22222222222222222222222222222222",
      excerpt: "Second parent body",
      reference: { kind: "comment", id: PARENT_B },
    });

    const outsidePage = resolveDiscussionParent(
      { id: REPLY_A, kind: "comment", parent_id: UNLOADED_PARENT },
      loadedById,
      visibleIds,
    );
    expect(outsidePage).toMatchObject({
      parentId: UNLOADED_PARENT,
      shortId: "comment_ffff0000…6666",
      inLoadedPage: false,
      inTimeline: false,
      authorId: undefined,
      excerpt: undefined,
      reference: { kind: "comment", id: UNLOADED_PARENT },
    });

    // Reject non-comment entity IDs (tasks, worklogs, runs) from turning into reply navigation references
    const nonCommentParent = resolveDiscussionParent(
      { id: REPLY_A, kind: "comment", parent_id: TASK_A },
      loadedById,
      visibleIds,
    );
    expect(nonCommentParent?.reference).toBeNull();
    expect(nonCommentParent?.inLoadedPage).toBe(false);

    const worklogParentRef = resolveDiscussionParent(
      { id: REPLY_A, kind: "comment", parent_id: WORKLOG_A },
      loadedById,
      visibleIds,
    );
    expect(worklogParentRef?.reference).toBeNull();
  });

  it("allows threaded replies only on comment entries and blocks worklog, run, and malformed reply targets", () => {
    expect(isValidCommentReplyParentId(PARENT_A)).toBe(true);
    expect(isValidCommentReplyParentId(PREVIEW_ENTRY_A)).toBe(true);
    expect(isValidCommentReplyParentId("comment_parent_1")).toBe(true);
    expect(isValidCommentReplyParentId(WORKLOG_A)).toBe(false);
    expect(isValidCommentReplyParentId("worklog_short")).toBe(false);
    expect(isValidCommentReplyParentId(RUN_A)).toBe(false);
    expect(isValidCommentReplyParentId("run_short")).toBe(false);
    expect(isValidCommentReplyParentId(TASK_A)).toBe(false);
    expect(isValidCommentReplyParentId("")).toBe(false);
    expect(isValidCommentReplyParentId("   ")).toBe(false);
    expect(isValidCommentReplyParentId(undefined)).toBe(false);

    expect(getReplyableCommentId({ id: PARENT_A, kind: "comment" })).toBe(PARENT_A);
    expect(getReplyableCommentId({ id: PREVIEW_ENTRY_A, kind: "comment" })).toBe(PREVIEW_ENTRY_A);
    expect(canReplyToDiscussionEntry({ id: PARENT_A, kind: "comment" })).toBe(true);

    expect(canReplyToDiscussionEntry({ id: WORKLOG_A, kind: "worklog" })).toBe(false);
    expect(canReplyToDiscussionEntry({ id: PREVIEW_ENTRY_A, kind: "worklog" })).toBe(false);
    expect(canReplyToDiscussionEntry({ id: WORKLOG_A, kind: "comment" })).toBe(false);
    expect(canReplyToDiscussionEntry({ id: RUN_A, kind: "run" })).toBe(false);
    expect(canReplyToDiscussionEntry({ id: RUN_A, kind: "comment" })).toBe(false);
    expect(canReplyToDiscussionEntry({ kind: "comment" })).toBe(false);

    expect(inspectCommentReplyTarget(undefined)).toEqual({ hasParent: false, valid: true });
    expect(inspectCommentReplyTarget({})).toEqual({ hasParent: false, valid: true });
    expect(
      inspectCommentReplyTarget({ parent_id: PARENT_A, parent_kind: "comment" }),
    ).toEqual({ hasParent: true, valid: true, parentId: PARENT_A });
    expect(inspectCommentReplyTarget({ reply_to_id: PARENT_A })).toEqual({
      hasParent: true,
      valid: true,
      parentId: PARENT_A,
    });
    expect(inspectCommentReplyTarget({ parent_id: WORKLOG_A })).toEqual({
      hasParent: true,
      valid: false,
      error: INVALID_REPLY_PARENT_ERROR,
    });
    expect(inspectCommentReplyTarget({ reply_to_id: RUN_A })).toEqual({
      hasParent: true,
      valid: false,
      error: INVALID_REPLY_PARENT_ERROR,
    });
    expect(
      inspectCommentReplyTarget({ parent_id: PREVIEW_ENTRY_A, parent_kind: "worklog" }),
    ).toEqual({
      hasParent: true,
      valid: false,
      error: INVALID_REPLY_PARENT_ERROR,
    });
    expect(
      inspectCommentReplyTarget({ parent_id: PREVIEW_ENTRY_A, parent_kind: "run" }),
    ).toEqual({
      hasParent: true,
      valid: false,
      error: INVALID_REPLY_PARENT_ERROR,
    });
  });
});
