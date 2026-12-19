import { describe, expect, it } from "vitest";
import {
  buildRecurringOccurrenceRow,
  buildRecurringScheduleViewModel,
} from "../shared/recurrenceDisplay";

describe("recurring schedule display view model", () => {
  it("reads nested hourly rule, timezone, total_generated, period_key, and 3431s lag accurately", () => {
    const vm = buildRecurringScheduleViewModel({
      task: {
        id: "task_a4cf34c45ac19b57e318d7f9cbb3af76",
        title: "Recurring Sim Pass 3 Parent",
        repetitive: true,
      },
      recurrence: {
        task_id: "task_a4cf34c45ac19b57e318d7f9cbb3af76",
        configured: true,
        eligible: true,
        spec_generation: 1,
        schedule_revision: 1,
        project_epoch: 1,
        rule: {
          cadence: "hourly",
          interval: 1,
          timezone: "UTC",
          hour: 0,
          minute: 0,
          first_eligible_at: 1797584200,
          missed_policy: "catch-up",
          max_catch_up: 1,
          edit_effect: "next-period",
          inherit_readiness: true,
          revision: 1,
        },
        total_generated: 1,
      },
      occurrences: [
        {
          id: "occurrence_01",
          parent_id: "task_a4cf34c45ac19b57e318d7f9cbb3af76",
          period_key: "hourly:2026-12-18T09:00Z",
          label: "2026-12-18 09:00 UTC",
          child_task_id: "task_fc5739e5f68c254b1281a75449776f4b",
          status: "generated",
          scheduling_lag_seconds: 3431,
          busy_deferred_seconds: 0,
          eligible_latency_seconds: 3431,
          inherited_readiness: true,
        },
      ],
    });

    expect(vm.visible).toBe(true);
    expect(vm.recurrenceLoaded).toBe(true);
    expect(vm.configured).toBe(true);
    expect(vm.hasRule).toBe(true);
    expect(vm.cadence).toBe("hourly");
    expect(vm.ruleFields).toEqual([
      { label: "Cadence", value: "hourly", recorded: true },
      { label: "Minute", value: ":00", recorded: true },
      { label: "Timezone", value: "UTC", recorded: true },
      { label: "Missed policy", value: "catch-up (max 1)", recorded: true },
    ]);
    expect(vm.totalGenerated).toBe(1);
    expect(vm.totalGeneratedText).toBe("1");
    expect(vm.hasChildTaskLinks).toBe(true);
    expect(vm.occurrences).toEqual([
      {
        key: "occurrence_01",
        periodKey: "hourly:2026-12-18T09:00Z",
        periodText: "hourly:2026-12-18T09:00Z",
        status: "generated",
        statusRecorded: true,
        lagSeconds: 3431,
        lagText: "3431s",
        childTaskId: "task_fc5739e5f68c254b1281a75449776f4b",
      },
    ]);
  });

  it("distinguishes real zero lag (0s) from absent or invalid lag without inventing values", () => {
    const zeroLag = buildRecurringOccurrenceRow(
      {
        id: "occ_zero",
        period_key: "hourly:2026-12-18T10:00Z",
        status: "generated",
        scheduling_lag_seconds: 0,
      },
      0,
    );
    expect(zeroLag.lagSeconds).toBe(0);
    expect(zeroLag.lagText).toBe("0s");

    const missingLag = buildRecurringOccurrenceRow(
      {
        id: "occ_missing",
        period_key: "hourly:2026-12-18T11:00Z",
        status: "generated",
        lag_seconds: 42,
      },
      1,
    );
    expect(missingLag.lagSeconds).toBeUndefined();
    expect(missingLag.lagText).toBe("Not recorded");

    const negativeLag = buildRecurringOccurrenceRow(
      {
        id: "occ_neg",
        period_key: "hourly:2026-12-18T12:00Z",
        scheduling_lag_seconds: -5,
      },
      2,
    );
    expect(negativeLag.lagSeconds).toBeUndefined();
    expect(negativeLag.lagText).toBe("Not recorded");
    expect(negativeLag.status).toBeUndefined();
    expect(negativeLag.statusRecorded).toBe(false);

    const missingPeriod = buildRecurringOccurrenceRow(
      {
        id: "occ_no_period",
        period: "legacy-should-be-ignored",
        status: "skipped-reconcile",
        scheduling_lag_seconds: 0,
      },
      3,
    );
    expect(missingPeriod.periodKey).toBeUndefined();
    expect(missingPeriod.periodText).toBe("Not recorded");
    expect(missingPeriod.status).toBe("skipped-reconcile");
    expect(missingPeriod.lagText).toBe("0s");
  });

  it("handles empty occurrence history with real zero total_generated", () => {
    const vm = buildRecurringScheduleViewModel({
      task: { id: "task_empty", repetitive: true },
      recurrence: {
        task_id: "task_empty",
        configured: true,
        rule: {
          cadence: "hourly",
          interval: 2,
          timezone: "America/Los_Angeles",
          hour: 0,
          minute: 15,
          missed_policy: "skip",
        },
        total_generated: 0,
      },
      occurrences: [],
    });

    expect(vm.visible).toBe(true);
    expect(vm.hasRule).toBe(true);
    expect(vm.ruleFields).toEqual([
      { label: "Cadence", value: "hourly (every 2 hours)", recorded: true },
      { label: "Minute", value: ":15", recorded: true },
      { label: "Timezone", value: "America/Los_Angeles", recorded: true },
      { label: "Missed policy", value: "skip", recorded: true },
    ]);
    expect(vm.totalGenerated).toBe(0);
    expect(vm.totalGeneratedText).toBe("0");
    expect(vm.occurrences).toEqual([]);
    expect(vm.hasChildTaskLinks).toBe(false);
  });

  it("handles absent rules for marker-only repetitive parents and partial payloads without inventing values", () => {
    const markerOnly = buildRecurringScheduleViewModel({
      task: { id: "task_marker", repetitive: true },
      recurrence: {
        task_id: "task_marker",
        configured: false,
        eligible: false,
        blocked_code: "schedule-unconfigured",
        blocked_reason: "repetitive parent has no recurrence schedule configured; marker-only parents remain inert",
        total_generated: 0,
      },
      occurrences: [],
    });

    expect(markerOnly.visible).toBe(true);
    expect(markerOnly.hasRule).toBe(false);
    expect(markerOnly.absentRuleMessage).toBe("No recurrence rule configured.");
    expect(markerOnly.blockedReason).toContain("marker-only parents remain inert");
    expect(markerOnly.ruleFields).toEqual([]);
    expect(markerOnly.totalGenerated).toBe(0);
    expect(markerOnly.totalGeneratedText).toBe("0");

    const configuredMissingRule = buildRecurringScheduleViewModel({
      task: { id: "task_no_rule", repetitive: true },
      recurrence: {
        task_id: "task_no_rule",
        configured: true,
        // Legacy flat fields must not be read or invented as a rule
        cadence: "daily",
        local_time: "09:00",
        timezone: "UTC",
        generated_count: 5,
      },
      occurrences: [],
    });

    expect(configuredMissingRule.visible).toBe(true);
    expect(configuredMissingRule.hasRule).toBe(false);
    expect(configuredMissingRule.absentRuleMessage).toBe("No recurrence rule recorded.");
    expect(configuredMissingRule.ruleFields).toEqual([]);
    expect(configuredMissingRule.totalGenerated).toBeUndefined();
    expect(configuredMissingRule.totalGeneratedText).toBe("Not recorded");

    const emptyRuleObject = buildRecurringScheduleViewModel({
      task: { id: "task_empty_rule", repetitive: true },
      recurrence: {
        task_id: "task_empty_rule",
        configured: true,
        rule: {},
      },
      occurrences: [],
    });
    expect(emptyRuleObject.hasRule).toBe(false);
    expect(emptyRuleObject.ruleFields).toEqual([]);
    expect(emptyRuleObject.totalGeneratedText).toBe("Not recorded");
  });

  it("renders daily, weekly, and monthly rules accurately and leaves missing rule fields uninvented", () => {
    const dailyMidnight = buildRecurringScheduleViewModel({
      task: { id: "task_daily", repetitive: true },
      recurrence: {
        task_id: "task_daily",
        configured: true,
        rule: {
          cadence: "daily",
          interval: 1,
          timezone: "UTC",
          hour: 0,
          minute: 0,
          paused: true,
          reconcile_required: true,
        },
        total_generated: 3,
      },
      occurrences: [],
    });
    expect(dailyMidnight.paused).toBe(true);
    expect(dailyMidnight.reconcileRequired).toBe(true);
    expect(dailyMidnight.ruleFields).toEqual([
      { label: "Cadence", value: "daily", recorded: true },
      { label: "Local time", value: "00:00", recorded: true },
      { label: "Timezone", value: "UTC", recorded: true },
    ]);

    const weekly = buildRecurringScheduleViewModel({
      task: { id: "task_weekly", repetitive: true },
      recurrence: {
        task_id: "task_weekly",
        configured: true,
        rule: {
          cadence: "weekly",
          interval: 2,
          timezone: "America/New_York",
          hour: 9,
          minute: 5,
          weekdays: [1, 3, 5],
        },
        total_generated: 2,
      },
      occurrences: [],
    });
    expect(weekly.ruleFields).toEqual([
      { label: "Cadence", value: "weekly (every 2 weeks)", recorded: true },
      { label: "Days", value: "Mon, Wed, Fri", recorded: true },
      { label: "Local time", value: "09:05", recorded: true },
      { label: "Timezone", value: "America/New_York", recorded: true },
    ]);

    const monthly = buildRecurringScheduleViewModel({
      task: { id: "task_monthly", repetitive: true },
      recurrence: {
        task_id: "task_monthly",
        configured: true,
        rule: {
          cadence: "monthly",
          interval: 1,
          timezone: "Europe/London",
          hour: 8,
          minute: 30,
          month_day: 15,
        },
        total_generated: 1,
      },
      occurrences: [],
    });
    expect(monthly.ruleFields).toEqual([
      { label: "Cadence", value: "monthly", recorded: true },
      { label: "Day of month", value: "15", recorded: true },
      { label: "Local time", value: "08:30", recorded: true },
      { label: "Timezone", value: "Europe/London", recorded: true },
    ]);

    const partialDaily = buildRecurringScheduleViewModel({
      task: { id: "task_partial", repetitive: true },
      recurrence: {
        task_id: "task_partial",
        configured: true,
        rule: {
          cadence: "daily",
          minute: 45,
        },
      },
      occurrences: [],
    });
    expect(partialDaily.ruleFields).toEqual([
      { label: "Cadence", value: "daily", recorded: true },
      { label: "Local time", value: "Not recorded", recorded: false },
      { label: "Timezone", value: "Not recorded", recorded: false },
    ]);
  });

  it("hides the card for ordinary non-repetitive tasks and ignores mismatched recurrence task_id", () => {
    const ordinary = buildRecurringScheduleViewModel({
      task: { id: "task_normal", repetitive: false },
      recurrence: {
        task_id: "task_normal",
        configured: false,
        blocked_code: "not-repetitive",
        total_generated: 0,
      },
      occurrences: [],
    });
    expect(ordinary.visible).toBe(false);

    const mismatched = buildRecurringScheduleViewModel({
      task: { id: "task_a", repetitive: true },
      recurrence: {
        task_id: "task_b",
        configured: true,
        rule: { cadence: "hourly", timezone: "UTC", minute: 0 },
        total_generated: 9,
      },
      occurrences: [],
    });
    expect(mismatched.recurrenceLoaded).toBe(false);
    expect(mismatched.hasRule).toBe(false);
    expect(mismatched.totalGenerated).toBeUndefined();
  });
});
