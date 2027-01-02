import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALERT_WINDOW_SECONDS,
  MAX_ALERT_GROUP_DETAILS,
  alertGroupId,
  alertRecipientScope,
  canonicalAlertSemanticKey,
  deduplicateAlertMessages,
  groupAlertMessages,
  isAlertMessage,
  isProtectedAlertMessage,
} from "../shared/alertGrouping";
import type { JSONObject } from "../shared/types";

interface FixtureBundle {
  schema_version: number;
  window_seconds: number;
  max_details: number;
  actors: Record<string, string>;
  canonical_keys: Array<{
    name: string;
    recipient_scope: string;
    affected_agent_id: string;
    cause: string;
    episode_key: string;
    task_or_action: string;
    severity: string;
    actionable_state: string;
    window_start_at: number;
    expected_canonical_json: string;
    expected_semantic_key: string;
    expected_group_id: string;
  }>;
  client_pagination_and_legacy: {
    page_1: JSONObject[];
    page_2: JSONObject[];
    expected_deduplicated_messages: number;
    expected_groups: number;
    expected_unread_items: number;
    expected_unread_groups: number;
    expected_legacy_window_1_count: number;
    expected_legacy_window_2_count: number;
    expected_protected_handoff_ids: string[];
  };
}

function loadFixtures(): FixtureBundle {
  const path = resolve(process.cwd(), "tests/fixtures/alert-grouping-fixtures.json");
  return JSON.parse(readFileSync(path, "utf8")) as FixtureBundle;
}

describe("shared alert grouping contract", () => {
  const fx = loadFixtures();

  it("matches every canonical semantic key and group_id vector from shared fixtures", () => {
    expect(fx.window_seconds).toBe(ALERT_WINDOW_SECONDS);
    expect(fx.max_details).toBe(MAX_ALERT_GROUP_DETAILS);

    for (const vec of fx.canonical_keys) {
      const { canonicalJson, semanticKey } = canonicalAlertSemanticKey({
        recipientScope: vec.recipient_scope,
        affectedAgentId: vec.affected_agent_id,
        cause: vec.cause,
        episodeKey: vec.episode_key,
        taskOrAction: vec.task_or_action,
        severity: vec.severity,
        actionableState: vec.actionable_state,
      });
      expect(canonicalJson, `canonical JSON for ${vec.name}`).toBe(vec.expected_canonical_json);
      expect(semanticKey, `semantic key for ${vec.name}`).toBe(vec.expected_semantic_key);
      expect(alertGroupId(semanticKey, vec.window_start_at), `group id for ${vec.name}`).toBe(
        vec.expected_group_id,
      );
    }
  });

  it("deduplicates overlapping pages, distinguishes unread items vs unread groups, preserves protected handoffs, and groups legacy ungrouped health alerts on the 300s boundary", () => {
    const { page_1, page_2 } = fx.client_pagination_and_legacy;
    const summary = groupAlertMessages([page_1, page_2], { viewerId: fx.actors.founder });

    expect(summary.totalSourceItems).toBe(fx.client_pagination_and_legacy.expected_deduplicated_messages);
    expect(summary.totalGroups).toBe(fx.client_pagination_and_legacy.expected_groups);
    expect(summary.unreadItems).toBe(fx.client_pagination_and_legacy.expected_unread_items);
    expect(summary.unreadGroups).toBe(fx.client_pagination_and_legacy.expected_unread_groups);

    // Protected handoffs stay distinct with exact original notice IDs and fixed expiry
    const protectedIds = summary.groups
      .filter((g) => g.isProtectedHandoff)
      .flatMap((g) => g.protectedActions.map((a) => a.messageId))
      .sort();
    expect(protectedIds).toEqual([...fx.client_pagination_and_legacy.expected_protected_handoff_ids].sort());

    const authGroup = summary.groups.find((g) => g.primaryMessageId === "message_auth_fixture_1");
    expect(authGroup?.protectedActions[0]?.expiresAt).toBe(1700005915);
    expect(authGroup?.protectedActions[0]?.provider).toBe("codex");

    const helpGroup = summary.groups.find((g) => g.primaryMessageId === "message_help_fixture_1");
    expect(helpGroup?.protectedActions[0]?.expiresAt).toBe(1700005925);
    expect(helpGroup?.protectedActions[0]?.mode).toBe("screen");
    expect(helpGroup?.protectedActions[0]?.screenId).toBe("screen_1");

    // Legacy ungrouped health alerts coalesce inside [first, first+300) and split at +300s
    const legacyGroups = summary.groups
      .filter((g) => g.isLegacyUngrouped)
      .sort((a, b) => a.windowStartAt - b.windowStartAt);
    expect(legacyGroups).toHaveLength(2);
    expect(legacyGroups[0].occurrenceCount).toBe(fx.client_pagination_and_legacy.expected_legacy_window_1_count);
    expect(legacyGroups[0].firstSeenAt).toBe(1700004000);
    expect(legacyGroups[0].lastSeenAt).toBe(1700004299);
    expect(legacyGroups[0].unreadItemCount).toBe(2);
    expect(legacyGroups[1].occurrenceCount).toBe(fx.client_pagination_and_legacy.expected_legacy_window_2_count);
    expect(legacyGroups[1].firstSeenAt).toBe(1700004300);
    expect(legacyGroups[1].lastSeenAt).toBe(1700004300);
    expect(legacyGroups[1].unreadItemCount).toBe(1);
  });

  it("never double-counts repeated snapshots across refresh/reconnect and merges newer revision + higher occurrence_count safely", () => {
    const base = fx.client_pagination_and_legacy.page_1[0];
    const refreshedHigherCount: JSONObject = {
      ...base,
      alert: {
        ...(base.alert as JSONObject),
        occurrence_count: 57,
        last_seen_at: 1700005090,
      },
    };
    const refreshedReadHigherRev: JSONObject = {
      ...base,
      revision: 2,
      read_at: 1700005080,
      alert: {
        ...(base.alert as JSONObject),
        occurrence_count: 42,
      },
    };

    // Pass stale snapshot, higher-count snapshot, and higher-revision read snapshot out of order
    const summary = groupAlertMessages([refreshedHigherCount, base, refreshedReadHigherRev]);
    expect(summary.totalSourceItems).toBe(1);
    expect(summary.totalGroups).toBe(1);
    expect(summary.groups[0].occurrenceCount).toBe(57);
    expect(summary.groups[0].lastSeenAt).toBe(1700005090);
    expect(summary.groups[0].isUnread).toBe(false);
    expect(summary.unreadItems).toBe(0);
    expect(summary.unreadGroups).toBe(0);
  });

  it("produces deterministic legacy groups regardless of out-of-order message arrival and caps details at 16", () => {
    const baseTS = 1700010000;
    const msgs: JSONObject[] = [];
    for (let i = 0; i < 25; i += 1) {
      msgs.push({
        id: `message_leg_burst_${String(i).padStart(2, "0")}`,
        sender_id: fx.actors.worker_a,
        recipient_id: fx.actors.founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: baseTS + i * 2,
        revision: 1,
        body: `Foundation server health observation for ${fx.actors.worker_a}: active incident (incident_b_${i}). Reason: controller-error. Current task scope: ${fx.actors.task_1}.`,
      });
    }
    const shuffled = [...msgs].reverse();
    const a = groupAlertMessages(msgs);
    const b = groupAlertMessages(shuffled);

    expect(a.totalGroups).toBe(1);
    expect(b.totalGroups).toBe(1);
    expect(a.groups[0].groupId).toBe(b.groups[0].groupId);
    expect(a.groups[0].occurrenceCount).toBe(25);
    expect(b.groups[0].occurrenceCount).toBe(25);
    expect(a.groups[0].details).toHaveLength(MAX_ALERT_GROUP_DETAILS);
    expect(a.groups[0].details[0].eventId).toBe("message_leg_burst_00");
    expect(a.groups[0].details[MAX_ALERT_GROUP_DETAILS - 1].eventId).toBe("message_leg_burst_24");
  });

  it("excludes ordinary direct messages while preserving protected handoffs and recipient isolation", () => {
    const ordinaryDirect: JSONObject = {
      id: "message_ordinary_1",
      sender_id: fx.actors.worker_a,
      recipient_id: fx.actors.founder,
      origin: "human",
      kind: "direct",
      body: "Ordinary direct inbox note",
      created_at: 1700020000,
    };
    const previewDirect: JSONObject = {
      id: "msg_preview_ordinary",
      from: fx.actors.worker_a,
      to: fx.actors.founder,
      body: "Preview message #2",
      help_scope: null,
      created_at: 1700020005,
    };
    const previewHelp: JSONObject = {
      id: "msg_preview_help_1",
      from: fx.actors.worker_a,
      to: fx.actors.founder,
      body: "Provider authentication expired",
      created_at: 1700020010,
      help_scope: { kind: "provider_sign_in", provider: "copilot", mode: "tmux", expires_at: 1700020910 },
    };

    expect(isAlertMessage(ordinaryDirect)).toBe(false);
    expect(isAlertMessage(previewDirect)).toBe(false);
    expect(isAlertMessage(previewHelp)).toBe(true);
    expect(isProtectedAlertMessage(previewHelp)).toBe(true);

    const dedup = deduplicateAlertMessages([ordinaryDirect, previewDirect, previewHelp, previewHelp]);
    expect(dedup).toHaveLength(1);
    expect(dedup[0].id).toBe("msg_preview_help_1");

    // Separate recipients never share a semantic key
    const kFounder = canonicalAlertSemanticKey({
      recipientScope: alertRecipientScope(fx.actors.founder, "founder-only"),
      affectedAgentId: fx.actors.worker_a,
      cause: "controller-error:unavailable",
      episodeKey: "ep1",
      taskOrAction: "task:1",
      severity: "warning",
      actionableState: "active",
    });
    const kDelegate = canonicalAlertSemanticKey({
      recipientScope: alertRecipientScope(fx.actors.delegate, "project-delegate"),
      affectedAgentId: fx.actors.worker_a,
      cause: "controller-error:unavailable",
      episodeKey: "ep1",
      taskOrAction: "task:1",
      severity: "warning",
      actionableState: "active",
    });
    expect(kFounder.semanticKey).not.toBe(kDelegate.semanticKey);
  });

  it("keeps distinct legacy service actions and unidentified health notices separate without attributing self-addressed notices to the recipient", () => {
    const base = 1700030000;
    const founder = fx.actors.founder;
    const workerA = fx.actors.worker_a;
    const workerB = fx.actors.worker_b;
    const project1 = fx.actors.project_1;
    const task1 = fx.actors.task_1;
    const task2 = "task_22222222222222222222222222222222";

    const legacyMessages: JSONObject[] = [
      // Two supervision notices for different workers (sender_id === recipient_id === founder)
      {
        id: "health_sup_worker_a_1",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base,
        body: `Worker @${workerA} has waiting work with no completed action for 1800 seconds. Check progress and arrange independent coverage within existing authority. Check project @${project1}.`,
      },
      {
        id: "health_sup_worker_a_2",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 60,
        body: `Worker @${workerA} has waiting work with no completed action for 1860 seconds. Check progress and arrange independent coverage within existing authority. Check project @${project1}.`,
      },
      {
        id: "health_sup_worker_b_1",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 20,
        body: `Worker @${workerB} has waiting work with no completed action for 1820 seconds. Check progress and arrange independent coverage within existing authority. Check project @${project1}.`,
      },
      // Project attention notice
      {
        id: "health_proj_attn_1",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 30,
        body: `Foundation project @${project1} needs attention. Check readiness review on @${task1} and the remaining project queue. Pending approval.`,
      },
      // Task escalation notices for two different tasks
      {
        id: "health_esc_task_1",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 40,
        body: `Foundation escalation for @${task1} in @${project1}. The task has been waiting in blocked since 2027-01-01T00:00:00Z. Review the task and its outstanding decisions before intervening.`,
      },
      {
        id: "health_esc_task_2",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 45,
        body: `Foundation escalation for @${task2} in @${project1}. The task has been waiting in blocked since 2027-01-01T00:00:00Z. Review the task and its outstanding decisions before intervening.`,
      },
      // Automatic recovery review notice
      {
        id: "health_rec_review_1",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 50,
        body: `Automatic recovery needs review in @${project1} for @${task1}, @${task2}. An inspection could not establish safe continuation.`,
      },
      // Two responsibility handoffs (always distinct)
      {
        id: "health_handoff_1",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 55,
        body: `Responsibility resp_1 changed in @${project1}. Review the linked tasks and coordinate unfinished work. @${task1} (active)`,
      },
      {
        id: "health_handoff_2",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 56,
        body: `Responsibility resp_1 changed in @${project1}. Review the linked tasks and coordinate unfinished work. @${task2} (active)`,
      },
      // Two unidentified legacy service health notices (must NOT merge or blame founder)
      {
        id: "health_unidentified_1",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 70,
        body: "Custom legacy service check A requires Founder inspection.",
      },
      {
        id: "health_unidentified_2",
        sender_id: founder,
        recipient_id: founder,
        origin: "service",
        kind: "health",
        urgent: true,
        state: "pending",
        created_at: base + 75,
        body: "Custom legacy service check B requires Founder inspection.",
      },
    ];

    const summary = groupAlertMessages(legacyMessages, { viewerId: founder });
    // 11 source messages -> only workerA supervision (2) coalesces -> 10 distinct groups
    expect(summary.totalSourceItems).toBe(11);
    expect(summary.totalGroups).toBe(10);

    // No self-addressed service notice may ever attribute affectedAgentId to Founder
    for (const group of summary.groups) {
      expect(group.affectedAgentId).not.toBe(founder);
    }

    const supWorkerA = summary.groups.find((g) => g.affectedAgentId === workerA && g.cause === "work-stalled");
    const supWorkerB = summary.groups.find((g) => g.affectedAgentId === workerB && g.cause === "work-stalled");
    expect(supWorkerA?.occurrenceCount).toBe(2);
    expect(supWorkerB?.occurrenceCount).toBe(1);

    const projAttn = summary.groups.find((g) => g.primaryMessageId === "health_proj_attn_1");
    expect(projAttn?.cause).toBe("project-attention:readiness-review");
    expect(projAttn?.projectId).toBe(project1);
    expect(projAttn?.taskId).toBe(task1);
    expect(projAttn?.affectedAgentId).toBe("");

    const escalations = summary.groups.filter((g) => g.cause === "task-escalation");
    expect(escalations).toHaveLength(2);
    expect(escalations.map((g) => g.taskId).sort()).toEqual([task1, task2].sort());

    const recReview = summary.groups.find((g) => g.cause === "recovery-review");
    expect(recReview?.projectId).toBe(project1);
    expect(recReview?.severity).toBe("critical");

    const handoffs = summary.groups.filter((g) => g.cause === "responsibility-handoff");
    expect(handoffs).toHaveLength(2);

    const unidentified = summary.groups.filter((g) => g.episodeKey.startsWith("legacy:unidentified:"));
    expect(unidentified).toHaveLength(2);
    expect(unidentified.every((g) => g.occurrenceCount === 1 && g.affectedAgentId === "")).toBe(true);
  });

  it("preserves legacy group identity when an earlier equivalent record arrives inside the same five-minute window", () => {
    const base = 1700040000;
    const laterMsg: JSONObject = {
      id: "message_legacy_later",
      sender_id: fx.actors.worker_a,
      recipient_id: fx.actors.founder,
      origin: "service",
      kind: "health",
      urgent: true,
      state: "pending",
      created_at: base + 100,
      revision: 1,
      body: `Foundation server health observation for ${fx.actors.worker_a}: active incident (incident_later). Reason: controller-error. Current task scope: ${fx.actors.task_1}.`,
    };
    const earlierMsg: JSONObject = {
      id: "message_legacy_earlier",
      sender_id: fx.actors.worker_a,
      recipient_id: fx.actors.founder,
      origin: "service",
      kind: "health",
      urgent: true,
      state: "pending",
      created_at: base,
      revision: 1,
      body: `Foundation server health observation for ${fx.actors.worker_a}: active incident (incident_earlier). Reason: controller-error. Current task scope: ${fx.actors.task_1}.`,
    };

    const initial = groupAlertMessages([laterMsg], { viewerId: fx.actors.founder });
    expect(initial.totalGroups).toBe(1);
    const initialGroupId = initial.groups[0].groupId;

    const updated = groupAlertMessages([laterMsg, earlierMsg], {
      viewerId: fx.actors.founder,
      previousGroups: initial.groups,
      preferredGroupIds: new Set([initialGroupId]),
    });

    expect(updated.totalGroups).toBe(1);
    expect(updated.groups[0].groupId).toBe(initialGroupId);
    expect(updated.groups[0].occurrenceCount).toBe(2);
    expect(updated.groups[0].firstSeenAt).toBe(base);
    expect(updated.groups[0].lastSeenAt).toBe(base + 100);
    expect(updated.groups[0].sourceMessageIds.sort()).toEqual([
      "message_legacy_earlier",
      "message_legacy_later",
    ]);
  });
});
