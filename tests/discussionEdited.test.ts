import { describe, expect, it } from "vitest";
import type { JSONObject, JSONValue } from "../shared/types";
import { getEditedCommentRevision, isEditedComment } from "../shared/discussion";

const COMMENT_ID = "comment_11112222333344445555666677778888";
const WORKLOG_ID = "worklog_11112222333344445555666677778888";

describe("shared/discussion edited comment revision", () => {
  it("treats revision 1 comments as unedited even if timestamps or edited_at differ", () => {
    expect(
      getEditedCommentRevision({
        id: COMMENT_ID,
        kind: "comment",
        revision: 1,
        created_at: 1797600100,
        updated_at: 1797600100,
      }),
    ).toBeUndefined();
    expect(
      isEditedComment({
        id: COMMENT_ID,
        kind: "comment",
        revision: 1,
        created_at: 1797600100,
        updated_at: 1797600190,
        edited_at: 1797600190,
      }),
    ).toBe(false);
  });

  it("marks comments on revisions 2 and 3 as edited using server revision, including same-second edits without edited_at", () => {
    const sameSecondRev2 = {
      id: COMMENT_ID,
      kind: "comment",
      revision: 2,
      created_at: 1797600100,
      updated_at: 1797600100,
    };
    expect(getEditedCommentRevision(sameSecondRev2)).toBe(2);
    expect(isEditedComment(sameSecondRev2)).toBe(true);

    const rev3 = {
      id: COMMENT_ID,
      kind: "comment",
      revision: 3,
      created_at: 1797600100,
      updated_at: 1797600100,
    };
    expect(getEditedCommentRevision(rev3)).toBe(3);
    expect(isEditedComment(rev3)).toBe(true);
  });

  it("never marks worklogs or unrelated activity even when revision > 1 or edited_at is set", () => {
    const entries: JSONObject[] = [
      { id: WORKLOG_ID, kind: "worklog", revision: 1, created_at: 1797600100, updated_at: 1797600100 },
      { id: WORKLOG_ID, kind: "worklog", revision: 2, created_at: 1797600100, updated_at: 1797600150, edited_at: 1797600150 },
      { id: "run_11112222333344445555666677778888", kind: "run", revision: 2, edited_at: 1797600150 },
      { id: "event_11112222333344445555666677778888", kind: "system", revision: 3, edited_at: 1797600150 },
      { id: COMMENT_ID, revision: 2, edited_at: 1797600150 },
    ];
    for (const entry of entries) {
      expect(getEditedCommentRevision(entry)).toBeUndefined();
      expect(isEditedComment(entry)).toBe(false);
    }
  });

  it("ignores missing or malformed revision values", () => {
    const badRevisions: Array<JSONValue | undefined> = [undefined, null, 0, -1, 1.5, "2", true];
    for (const badRevision of badRevisions) {
      const entry: JSONObject = {
        id: COMMENT_ID,
        kind: "comment",
        ...(badRevision !== undefined ? { revision: badRevision } : {}),
      };
      expect(getEditedCommentRevision(entry)).toBeUndefined();
      expect(isEditedComment(entry)).toBe(false);
    }
  });
});
