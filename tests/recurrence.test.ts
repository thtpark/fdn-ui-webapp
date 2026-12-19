import { describe, expect, it } from "vitest";
import { buildGlobalArgs, buildMutationArguments } from "../shared/commands";
import {
  buildRecurrenceChangeFromForm,
  evaluateRecurrenceDraft,
  extractTaskRecurrenceSnapshot,
  formatRecurrenceRuleSummary,
  formatUtcTimestampIso,
  isRecurrenceTaskChangePayload,
  parseExistingRecurrenceRuleToFormState,
  parseRecurrenceMinuteInput,
  parseRecurrenceMonthDayInput,
  parseRecurrenceTimeInput,
  parseRecurrenceWeekdaysInput,
  parseTaskRecurrenceSnapshot,
  parseUtcTimestampInput,
  recurrenceRuleToFormState,
  validateRecurrenceChangeBody,
  validateRecurrenceRuleInput,
  type RecurrenceFormState,
} from "../shared/recurrence";
import type { JSONObject } from "../shared/types";

const BASE_FORM: RecurrenceFormState = {
  cadence: "daily",
  interval: "1",
  timezone: "UTC",
  localTime: "09:00",
  hourlyMinute: "15",
  weekdaysText: "1, 3, 5",
  monthDay: "15",
  firstEligibleAt: "2026-12-18T08:00:00Z",
  untilAt: "",
  missedPolicy: "skip",
  maxCatchUp: "1",
  inheritReadiness: false,
  requirePriorTerminal: false,
  paused: false,
};

describe("Typed recurring schedule contract and validation", () => {
  it("builds strict CLI-compatible payloads and round-trips all four cadences", () => {
    const cases: Array<{
      name: string;
      form: RecurrenceFormState;
      reason: string;
      expectedRule: JSONObject;
    }> = [
      {
        name: "hourly",
        form: {
          ...BASE_FORM,
          cadence: "hourly",
          interval: "2",
          timezone: "UTC",
          hourlyMinute: "25",
          firstEligibleAt: "1797580800",
          missedPolicy: "skip",
        },
        reason: "Configure hourly check every 2 hours at :25 UTC",
        expectedRule: {
          cadence: "hourly",
          interval: 2,
          timezone: "UTC",
          hour: 0,
          minute: 25,
          first_eligible_at: 1797580800,
          missed_policy: "skip",
          edit_effect: "next-period",
        },
      },
      {
        name: "daily",
        form: {
          ...BASE_FORM,
          cadence: "daily",
          interval: "1",
          timezone: "America/Los_Angeles",
          localTime: "09:30",
          missedPolicy: "catch-up",
          maxCatchUp: "4",
          inheritReadiness: true,
        },
        reason: "Configure daily Los Angeles morning run",
        expectedRule: {
          cadence: "daily",
          interval: 1,
          timezone: "America/Los_Angeles",
          hour: 9,
          minute: 30,
          first_eligible_at: 1797580800,
          missed_policy: "catch-up",
          max_catch_up: 4,
          edit_effect: "next-period",
          inherit_readiness: true,
        },
      },
      {
        name: "weekly",
        form: {
          ...BASE_FORM,
          cadence: "weekly",
          interval: "2",
          timezone: "Europe/London",
          localTime: "14:45",
          weekdaysText: "5, 1, 3",
          untilAt: "2027-01-18T08:00:00Z",
          paused: true,
        },
        reason: "Configure biweekly Mon/Wed/Fri schedule",
        expectedRule: {
          cadence: "weekly",
          interval: 2,
          timezone: "Europe/London",
          hour: 14,
          minute: 45,
          weekdays: [1, 3, 5],
          first_eligible_at: 1797580800,
          until_at: 1800259200,
          missed_policy: "skip",
          edit_effect: "next-period",
          paused: true,
        },
      },
      {
        name: "monthly",
        form: {
          ...BASE_FORM,
          cadence: "monthly",
          interval: "1",
          timezone: "Asia/Tokyo",
          localTime: "08:05",
          monthDay: "31",
          requirePriorTerminal: true,
          effectiveFromAt: 1797584400,
        },
        reason: "Configure month-end Tokyo schedule",
        expectedRule: {
          cadence: "monthly",
          interval: 1,
          timezone: "Asia/Tokyo",
          hour: 8,
          minute: 5,
          month_day: 31,
          first_eligible_at: 1797580800,
          effective_from_at: 1797584400,
          missed_policy: "skip",
          edit_effect: "next-period",
          require_prior_terminal: true,
        },
      },
    ];

    for (const tc of cases) {
      const built = buildRecurrenceChangeFromForm(tc.form, tc.reason);
      expect(built.ok, tc.name).toBe(true);
      if (!built.ok) continue;

      expect(built.body).toEqual({
        kind: "recurrence",
        recurrence: tc.expectedRule,
        reason: tc.reason,
      });

      // Strict CLI command + global args check
      const cmd = buildMutationArguments({
        kind: "taskChange",
        target: "task_11111111111111111111111111111111",
        revision: 3,
        body: built.body as unknown as JSONObject,
      });
      expect(cmd).toEqual({
        args: ["task", "change", "task_11111111111111111111111111111111", "--input", "-"],
        usesStdin: true,
      });
      const globalArgs = buildGlobalArgs(
        { executable: "/usr/bin/agent-cli", configuration: "" },
        cmd.args,
        { operationId: `ui_rec_${tc.name}`, revision: 3 },
      );
      expect(globalArgs).toContain("--expected-rev");
      expect(globalArgs).toContain("3");

      // Simulate server read-back with server-maintained fields attached and ensure exact round-trip
      const serverReadBack: JSONObject = {
        ...tc.expectedRule,
        revision: 4,
        reconcile_required: false,
        restored_at: 0,
      };
      const formAgain = recurrenceRuleToFormState(serverReadBack);
      const rebuilt = buildRecurrenceChangeFromForm(formAgain, tc.reason);
      expect(rebuilt.ok, `${tc.name} round-trip`).toBe(true);
      if (rebuilt.ok) {
        expect(rebuilt.body.recurrence).toEqual(tc.expectedRule);
      }
    }
  });

  it("blocks missing reasons, invalid weekday inputs, invalid time inputs, and invalid month/timezone fields", () => {
    // Missing / whitespace reason
    expect(buildRecurrenceChangeFromForm(BASE_FORM, "").ok).toBe(false);
    expect(buildRecurrenceChangeFromForm(BASE_FORM, "   \t\n  ").ok).toBe(false);

    // Invalid time inputs (daily/weekly/monthly & hourly)
    for (const badTime of ["", "24:00", "25:10", "09:60", "-1:00", "9:5", "09:00:00", "noon"]) {
      expect(parseRecurrenceTimeInput(badTime).ok, `time ${badTime}`).toBe(false);
      expect(
        buildRecurrenceChangeFromForm({ ...BASE_FORM, cadence: "daily", localTime: badTime }, "Valid reason").ok,
        `daily time ${badTime}`,
      ).toBe(false);
    }
    for (const badMinute of ["", "-1", "60", "75", "12.5", "abc"]) {
      expect(parseRecurrenceMinuteInput(badMinute).ok, `minute ${badMinute}`).toBe(false);
      expect(
        buildRecurrenceChangeFromForm({ ...BASE_FORM, cadence: "hourly", hourlyMinute: badMinute }, "Valid reason").ok,
        `hourly minute ${badMinute}`,
      ).toBe(false);
    }

    // Invalid weekday inputs
    for (const badWeekdays of ["", "   ", "0", "8", "-1", "1, 1", "1, 3, 8", "Mon", "1.5"]) {
      expect(parseRecurrenceWeekdaysInput(badWeekdays).ok, `weekdays ${badWeekdays}`).toBe(false);
      expect(
        buildRecurrenceChangeFromForm({ ...BASE_FORM, cadence: "weekly", weekdaysText: badWeekdays }, "Valid reason").ok,
        `weekly ${badWeekdays}`,
      ).toBe(false);
    }

    // Invalid month_day inputs
    for (const badMonthDay of ["", "0", "32", "-1", "15.5", "last"]) {
      expect(parseRecurrenceMonthDayInput(badMonthDay).ok, `month_day ${badMonthDay}`).toBe(false);
      expect(
        buildRecurrenceChangeFromForm({ ...BASE_FORM, cadence: "monthly", monthDay: badMonthDay }, "Valid reason").ok,
        `monthly ${badMonthDay}`,
      ).toBe(false);
    }

    // Invalid timezones
    for (const badTz of ["", "Local", "local", "../UTC", "/UTC", "Mars/Olympus", "+09:00"]) {
      expect(
        buildRecurrenceChangeFromForm({ ...BASE_FORM, timezone: badTz }, "Valid reason").ok,
        `tz ${badTz}`,
      ).toBe(false);
    }

    // Invalid catch-up / until / interval
    expect(
      buildRecurrenceChangeFromForm({ ...BASE_FORM, missedPolicy: "catch-up", maxCatchUp: "0" }, "Reason").ok,
    ).toBe(false);
    expect(
      buildRecurrenceChangeFromForm({ ...BASE_FORM, missedPolicy: "catch-up", maxCatchUp: "33" }, "Reason").ok,
    ).toBe(false);
    expect(
      buildRecurrenceChangeFromForm({ ...BASE_FORM, interval: "0" }, "Reason").ok,
    ).toBe(false);
    expect(
      buildRecurrenceChangeFromForm({ ...BASE_FORM, interval: "367" }, "Reason").ok,
    ).toBe(false);
    expect(
      buildRecurrenceChangeFromForm({ ...BASE_FORM, untilAt: "2026-12-17T00:00:00Z" }, "Reason").ok,
    ).toBe(false);
    expect(
      buildRecurrenceChangeFromForm({ ...BASE_FORM, firstEligibleAt: "2026-02-30T00:00:00Z" }, "Reason").ok,
    ).toBe(false);
  });

  it("rejects legacy flat payloads, unknown keys, server-maintained fields, and cross-cadence field leaks", () => {
    expect(
      isRecurrenceTaskChangePayload({ repetitive: true, cadence: "weekly", local_time: "09:00", reason: "Old" }),
    ).toBe(true);
    expect(isRecurrenceTaskChangePayload({ kind: "recurrence", recurrence: {}, reason: "Ok" })).toBe(true);
    expect(isRecurrenceTaskChangePayload({ kind: "status", status: "todo", reason: "Move" })).toBe(false);

    // Legacy flat body fails strict validation
    expect(() =>
      validateRecurrenceChangeBody({
        repetitive: true,
        cadence: "weekly",
        local_time: "09:00",
        reason: "Legacy payload",
      }),
    ).toThrow();

    // Server-maintained fields rejected
    for (const serverField of [
      { revision: 2 },
      { reconcile_required: true },
      { restored_at: 1797580800 },
      { reconciled_by: "agent_11111111111111111111111111111111" },
      { reconciled_at: 1797580800 },
    ]) {
      expect(() =>
        validateRecurrenceRuleInput({
          cadence: "daily",
          interval: 1,
          timezone: "UTC",
          hour: 9,
          minute: 0,
          first_eligible_at: 1797580800,
          missed_policy: "skip",
          ...serverField,
        }),
      ).toThrow();
    }

    // Hourly with non-zero hour rejected
    expect(() =>
      validateRecurrenceRuleInput({
        cadence: "hourly",
        interval: 1,
        timezone: "UTC",
        hour: 9,
        minute: 0,
        first_eligible_at: 1797580800,
        missed_policy: "skip",
      }),
    ).toThrow();

    // Daily with weekdays or month_day rejected
    expect(() =>
      validateRecurrenceRuleInput({
        cadence: "daily",
        interval: 1,
        timezone: "UTC",
        hour: 9,
        minute: 0,
        weekdays: [1],
        first_eligible_at: 1797580800,
        missed_policy: "skip",
      }),
    ).toThrow();

    // Skip with max_catch_up rejected
    expect(() =>
      validateRecurrenceRuleInput({
        cadence: "daily",
        interval: 1,
        timezone: "UTC",
        hour: 9,
        minute: 0,
        first_eligible_at: 1797580800,
        missed_policy: "skip",
        max_catch_up: 2,
      }),
    ).toThrow();

    // Human-readable conflict summary formats cleanly
    expect(
      formatRecurrenceRuleSummary({
        cadence: "weekly",
        interval: 2,
        timezone: "America/New_York",
        hour: 14,
        minute: 30,
        weekdays: [1, 4],
        first_eligible_at: 1797580800,
        missed_policy: "catch-up",
        max_catch_up: 3,
        edit_effect: "next-period",
        revision: 5,
      }),
    ).toContain("Weekly (every 2 weeks on Mon, Thu at 14:30 America/New_York)");
  });

  it("extracts rule and revision from a single task snapshot and rejects invalid or mismatched snapshots", () => {
    const taskId = "task_66666666666666666666666666666666";
    const rule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "Europe/London",
      hour: 20,
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 3,
      reconcile_required: true,
    };

    // Valid configured task snapshot
    expect(
      extractTaskRecurrenceSnapshot({ id: taskId, revision: 6, repetitive: true, recurrence: rule }, taskId),
    ).toEqual({
      taskId,
      revision: 6,
      rule,
      reconcileRequired: true,
    });

    // Valid unconfigured repetitive task snapshot
    expect(extractTaskRecurrenceSnapshot({ id: taskId, revision: 2, repetitive: true }, taskId)).toEqual({
      taskId,
      revision: 2,
      rule: undefined,
      reconcileRequired: false,
    });

    // Rejects RecurrenceStatus object (no task id/revision)
    expect(
      extractTaskRecurrenceSnapshot(
        { task_id: taskId, configured: true, schedule_revision: 3, rule },
        taskId,
      ),
    ).toBeNull();

    // Rejects missing/invalid revision, mismatched task ID, and malformed recurrence
    expect(extractTaskRecurrenceSnapshot({ id: taskId, recurrence: rule }, taskId)).toBeNull();
    expect(extractTaskRecurrenceSnapshot({ id: taskId, revision: 0, recurrence: rule }, taskId)).toBeNull();
    expect(extractTaskRecurrenceSnapshot({ id: taskId, revision: 1.5, recurrence: rule }, taskId)).toBeNull();
    expect(
      extractTaskRecurrenceSnapshot(
        { id: "task_99999999999999999999999999999999", revision: 6, recurrence: rule },
        taskId,
      ),
    ).toBeNull();
    expect(
      extractTaskRecurrenceSnapshot({ id: taskId, revision: 6, recurrence: "invalid" }, taskId),
    ).toBeNull();
    expect(
      extractTaskRecurrenceSnapshot({ id: taskId, revision: 6, recurrence: { cadence: "yearly" } }, taskId),
    ).toBeNull();
  });

  it("checks saved recurrence drafts against their original revision before restoring", () => {
    const taskId = "task_66666666666666666666666666666666";

    expect(evaluateRecurrenceDraft(null, 4, taskId)).toEqual({ status: "none" });
    expect(evaluateRecurrenceDraft({}, 4, taskId)).toEqual({ status: "none" });

    // Matching revision restores cleanly
    expect(
      evaluateRecurrenceDraft(
        {
          originalRevision: 4,
          originalTaskId: taskId,
          recurrenceForm: { cadence: "monthly", monthDay: "12", localTime: "11:30" },
          reason: "Draft at rev 4",
        },
        4,
        taskId,
      ),
    ).toEqual({
      status: "restore",
      originalRevision: 4,
      form: { cadence: "monthly", monthDay: "12", localTime: "11:30" },
      reason: "Draft at rev 4",
    });

    // Older revision is marked stale and never restored
    const staleRev = evaluateRecurrenceDraft(
      {
        originalRevision: 4,
        originalTaskId: taskId,
        recurrenceForm: { cadence: "monthly", monthDay: "12" },
        reason: "Stale draft",
      },
      5,
      taskId,
    );
    expect(staleRev.status).toBe("stale");
    if (staleRev.status === "stale") {
      expect(staleRev.draftRevision).toBe(4);
      expect(staleRev.currentRevision).toBe(5);
    }

    // Legacy draft without originalRevision is rejected as stale
    const missingRev = evaluateRecurrenceDraft(
      {
        recurrenceForm: { cadence: "hourly", hourlyMinute: "55" },
        reason: "Legacy draft",
      },
      5,
      taskId,
    );
    expect(missingRev.status).toBe("stale");
    if (missingRev.status === "stale") {
      expect(missingRev.draftRevision).toBeUndefined();
      expect(missingRev.currentRevision).toBe(5);
    }

    // Mismatched task ID is rejected as stale
    const wrongTask = evaluateRecurrenceDraft(
      {
        originalRevision: 5,
        originalTaskId: "task_99999999999999999999999999999999",
        recurrenceForm: { cadence: "daily" },
      },
      5,
      taskId,
    );
    expect(wrongTask.status).toBe("stale");
  });

  it("preserves server timezones unsupported by browser Intl (such as America/Coyhaique) while rejecting invalid edits", () => {
    const taskId = "task_66666666666666666666666666666666";
    const coyhaiqueRule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "America/Coyhaique",
      hour: 16,
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      paused: false,
      revision: 3,
    };

    const parsed = parseTaskRecurrenceSnapshot(
      { id: taskId, revision: 8, repetitive: true, recurrence: coyhaiqueRule },
      taskId,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.preservedTimezone).toBe("America/Coyhaique");
    expect(parsed.form?.timezone).toBe("America/Coyhaique");
    expect(parsed.form?.localTime).toBe("16:45");

    // Pause-only edit keeps America/Coyhaique intact (never silently rewrites to UTC)
    const pausedBuilt = buildRecurrenceChangeFromForm(
      { ...parsed.form!, paused: true },
      "Pause schedule during maintenance",
      { preservedTimezone: parsed.preservedTimezone },
    );
    expect(pausedBuilt.ok).toBe(true);
    if (pausedBuilt.ok) {
      expect(pausedBuilt.body.recurrence).toEqual({
        cadence: "daily",
        interval: 1,
        timezone: "America/Coyhaique",
        hour: 16,
        minute: 45,
        first_eligible_at: 1797580800,
        missed_policy: "skip",
        edit_effect: "next-period",
        paused: true,
      });
    }

    // Direct recurrenceRuleToFormState -> buildRecurrenceChangeFromForm also preserves America/Coyhaique
    const directForm = recurrenceRuleToFormState(coyhaiqueRule);
    expect(directForm.timezone).toBe("America/Coyhaique");
    const directPaused = buildRecurrenceChangeFromForm({ ...directForm, paused: true }, "Pause directly");
    expect(directPaused.ok).toBe(true);
    if (directPaused.ok) {
      expect(directPaused.body.recurrence.timezone).toBe("America/Coyhaique");
      expect(directPaused.body.recurrence.paused).toBe(true);
    }

    // Changing timezone to a bogus value is still rejected even when another server timezone is preserved
    const bogusEdit = buildRecurrenceChangeFromForm(
      { ...parsed.form!, timezone: "Mars/Olympus" },
      "Invalid timezone edit",
      { preservedTimezone: parsed.preservedTimezone },
    );
    expect(bogusEdit.ok).toBe(false);

    // Local Node bridge validation (skipIntlCheck) passes America/Coyhaique while still rejecting bad syntax
    expect(
      validateRecurrenceChangeBody(
        {
          kind: "recurrence",
          recurrence: {
            cadence: "daily",
            interval: 1,
            timezone: "America/Coyhaique",
            hour: 16,
            minute: 45,
            first_eligible_at: 1797580800,
            missed_policy: "skip",
            edit_effect: "next-period",
            paused: true,
          },
          reason: "Bridge check",
        },
        { skipIntlCheck: true },
      ).recurrence.timezone,
    ).toBe("America/Coyhaique");

    for (const badSyntaxTz of ["", "local", "Local", "../UTC", "/UTC", "America/.", "+09:00"]) {
      expect(() =>
        validateRecurrenceRuleInput(
          {
            cadence: "daily",
            interval: 1,
            timezone: badSyntaxTz,
            hour: 16,
            minute: 45,
            first_eligible_at: 1797580800,
            missed_policy: "skip",
          },
          { skipIntlCheck: true },
        ),
      ).toThrow();
    }
  });

  it("blocks incomplete or unrepresentable existing server rules without fabricating defaults", () => {
    const taskId = "task_66666666666666666666666666666666";
    const validDaily: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "UTC",
      hour: 16,
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 2,
    };

    // Exact regression: daily rule missing hour with minute: 45 must NOT become 09:45
    const missingHour: JSONObject = { ...validDaily };
    delete missingHour.hour;
    const missingHourHydrated = parseExistingRecurrenceRuleToFormState(missingHour);
    expect(missingHourHydrated.ok).toBe(false);
    expect(
      extractTaskRecurrenceSnapshot({ id: taskId, revision: 8, repetitive: true, recurrence: missingHour }, taskId),
    ).toBeNull();
    const missingHourForm = recurrenceRuleToFormState(missingHour);
    expect(missingHourForm.localTime).toBe("");
    expect(buildRecurrenceChangeFromForm(missingHourForm, "Should fail").ok).toBe(false);
    expect(formatRecurrenceRuleSummary(missingHour)).toContain("incomplete time");

    const invalidExistingRules: Array<{ name: string; rule: JSONObject }> = [
      { name: "daily missing hour", rule: missingHour },
      {
        name: "daily missing minute",
        rule: (() => {
          const r = { ...validDaily };
          delete r.minute;
          return r;
        })(),
      },
      {
        name: "hourly non-zero hour",
        rule: {
          cadence: "hourly",
          interval: 1,
          timezone: "UTC",
          hour: 9,
          minute: 15,
          first_eligible_at: 1797580800,
          missed_policy: "skip",
          edit_effect: "next-period",
        },
      },
      {
        name: "hourly missing hour",
        rule: {
          cadence: "hourly",
          interval: 1,
          timezone: "UTC",
          minute: 15,
          first_eligible_at: 1797580800,
          missed_policy: "skip",
          edit_effect: "next-period",
        },
      },
      {
        name: "missing timezone",
        rule: (() => {
          const r = { ...validDaily };
          delete r.timezone;
          return r;
        })(),
      },
      { name: "invalid local timezone", rule: { ...validDaily, timezone: "local" } },
      { name: "invalid interval 0", rule: { ...validDaily, interval: 0 } },
      {
        name: "missing first_eligible_at",
        rule: (() => {
          const r = { ...validDaily };
          delete r.first_eligible_at;
          return r;
        })(),
      },
      { name: "until_at before first_eligible_at", rule: { ...validDaily, until_at: 1797580000 } },
      {
        name: "weekly missing weekdays",
        rule: { ...validDaily, cadence: "weekly" },
      },
      {
        name: "weekly duplicate weekdays",
        rule: { ...validDaily, cadence: "weekly", weekdays: [1, 1] },
      },
      {
        name: "weekly out-of-range weekday",
        rule: { ...validDaily, cadence: "weekly", weekdays: [1, 8] },
      },
      {
        name: "monthly missing month_day",
        rule: { ...validDaily, cadence: "monthly" },
      },
      {
        name: "daily unexpected weekdays",
        rule: { ...validDaily, weekdays: [1, 3] },
      },
      {
        name: "unknown missed_policy",
        rule: { ...validDaily, missed_policy: "defer" },
      },
      {
        name: "catch-up missing max_catch_up",
        rule: { ...validDaily, missed_policy: "catch-up" },
      },
      {
        name: "skip with unexpected max_catch_up",
        rule: { ...validDaily, missed_policy: "skip", max_catch_up: 3 },
      },
      {
        name: "unsupported edit_effect",
        rule: { ...validDaily, edit_effect: "immediate" },
      },
      {
        name: "non-boolean paused flag",
        rule: { ...validDaily, paused: "yes" },
      },
      {
        name: "unknown future server field",
        rule: { ...validDaily, blackout_dates: ["2027-01-01"] },
      },
    ];

    for (const tc of invalidExistingRules) {
      const parsedSnap = parseTaskRecurrenceSnapshot(
        { id: taskId, revision: 8, repetitive: true, recurrence: tc.rule },
        taskId,
      );
      expect(parsedSnap.ok, tc.name).toBe(false);
      expect(
        extractTaskRecurrenceSnapshot({ id: taskId, revision: 8, repetitive: true, recurrence: tc.rule }, taskId),
        tc.name,
      ).toBeNull();
    }
  });

  it("validates calendar dates, times, and numeric offsets before offset conversion for both First eligible and Until", () => {
    const invalidTimestamps = [
      // Non-existent calendar dates with numeric offsets and Z (must NEVER roll over to March/May/etc.)
      "2026-02-30T10:00:00+02:00",
      "2026-02-30T10:00:00-05:00",
      "2026-02-30T10:00:00+00:00",
      "2026-02-30T00:00:00Z",
      "2026-02-29T12:00:00+09:00",
      "2026-02-29T23:00:00-02:00",
      "2100-02-29T12:00:00+00:00",
      "2026-04-31T00:00:00+02:00",
      "2026-06-31T15:00:00-04:00",
      "2026-09-31T08:00:00+05:30",
      "2026-11-31T23:59:59+01:00",
      "2026-00-15T10:00:00+02:00",
      "2026-13-01T10:00:00+02:00",
      "2026-01-00T10:00:00+02:00",
      "2026-01-32T10:00:00-05:00",
      // Invalid wall-clock times with Z and numeric offsets
      "2026-12-18T24:00:00Z",
      "2026-12-18T24:00:00+02:00",
      "2026-12-18T25:00:00-05:00",
      "2026-12-18T10:60:00Z",
      "2026-12-18T10:60:00+02:00",
      "2026-12-18T10:00:60Z",
      "2026-12-18T10:00:60-05:00",
      "2026-12-18T10:00.500+02:00",
      "2026-12-18T10:00:00.Z",
      // Missing or malformed timezone designator / out-of-range numeric offsets
      "2026-12-18T10:00:00",
      "2026-12-18T10:00:00+0200",
      "2026-12-18T10:00:00+24:00",
      "2026-12-18T10:00:00-24:00",
      "2026-12-18T10:00:00+02:60",
      "2026-12-18T10:00:00-05:60",
      // Non-positive or pre-epoch (including two-digit year 0075 that Date.UTC would map to 1975)
      "0075-01-01T00:00:00Z",
      "1970-01-01T00:00:00Z",
      "1970-01-01T02:00:00+02:00",
      "1970-01-01T00:30:00+01:00",
    ];

    for (const bad of invalidTimestamps) {
      expect(parseUtcTimestampInput(bad, "First eligible timestamp", true).ok, `parse first ${bad}`).toBe(false);
      expect(parseUtcTimestampInput(bad, "Until timestamp", false).ok, `parse until ${bad}`).toBe(false);
      expect(
        buildRecurrenceChangeFromForm({ ...BASE_FORM, firstEligibleAt: bad }, "Validate first eligible").ok,
        `form first ${bad}`,
      ).toBe(false);
      expect(
        buildRecurrenceChangeFromForm({ ...BASE_FORM, untilAt: bad }, "Validate until").ok,
        `form until ${bad}`,
      ).toBe(false);
    }

    // Valid timestamps with numeric offsets convert accurately to UTC Unix seconds
    const validCases: Array<{ input: string; expectedUnix: number; expectedUtcIso: string }> = [
      { input: "2026-12-18T10:00:00+02:00", expectedUnix: 1797580800, expectedUtcIso: "2026-12-18T08:00:00Z" },
      { input: "2026-12-18T03:00:00-05:00", expectedUnix: 1797580800, expectedUtcIso: "2026-12-18T08:00:00Z" },
      { input: "2026-12-18T08:00:00-00:00", expectedUnix: 1797580800, expectedUtcIso: "2026-12-18T08:00:00Z" },
      { input: "2026-12-18T13:30:00+05:30", expectedUnix: 1797580800, expectedUtcIso: "2026-12-18T08:00:00Z" },
      { input: "2026-12-18T10:00+02:00", expectedUnix: 1797580800, expectedUtcIso: "2026-12-18T08:00:00Z" },
      { input: "2026-12-18T10:00:00.000+02:00", expectedUnix: 1797580800, expectedUtcIso: "2026-12-18T08:00:00Z" },
      { input: "2026-12-18T01:30:00+03:00", expectedUnix: 1797546600, expectedUtcIso: "2026-12-17T22:30:00Z" },
      { input: "2026-12-31T23:30:00-02:00", expectedUnix: 1798767000, expectedUtcIso: "2027-01-01T01:30:00Z" },
      { input: "2000-02-29T12:00:00+02:00", expectedUnix: 951818400, expectedUtcIso: "2000-02-29T10:00:00Z" },
      { input: "2028-02-29T01:30:00+02:00", expectedUnix: 1835393400, expectedUtcIso: "2028-02-28T23:30:00Z" },
      { input: "2028-02-29T23:30:00-02:00", expectedUnix: 1835487000, expectedUtcIso: "2028-03-01T01:30:00Z" },
      { input: "1969-12-31T23:00:00-02:00", expectedUnix: 3600, expectedUtcIso: "1970-01-01T01:00:00Z" },
    ];

    for (const tc of validCases) {
      const parsedFirst = parseUtcTimestampInput(tc.input, "First eligible timestamp", true);
      expect(parsedFirst, `first ${tc.input}`).toEqual({ ok: true, value: tc.expectedUnix });
      const parsedUntil = parseUtcTimestampInput(tc.input, "Until timestamp", false);
      expect(parsedUntil, `until ${tc.input}`).toEqual({ ok: true, value: tc.expectedUnix });
      expect(formatUtcTimestampIso(tc.expectedUnix), tc.input).toBe(tc.expectedUtcIso);
    }

    // Ordering check uses exact UTC instants after offset conversion
    expect(
      buildRecurrenceChangeFromForm(
        {
          ...BASE_FORM,
          firstEligibleAt: "2026-12-18T10:00:00+02:00", // 08:00Z
          untilAt: "2026-12-18T02:30:00-05:00", // 07:30Z (precedes First eligible!)
        },
        "Until precedes first eligible across offsets",
      ).ok,
    ).toBe(false);

    // Valid offsets on both First eligible and Until round-trip cleanly through snapshot hydration
    const built = buildRecurrenceChangeFromForm(
      {
        ...BASE_FORM,
        firstEligibleAt: "2026-12-18T10:30:00+02:30", // 2026-12-18T08:00:00Z -> 1797580800
        untilAt: "2028-02-29T23:30:00-02:00", // 2028-03-01T01:30:00Z -> 1835487000
      },
      "Save with valid numeric offsets",
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.body.recurrence.first_eligible_at).toBe(1797580800);
    expect(built.body.recurrence.until_at).toBe(1835487000);

    const taskId = "task_66666666666666666666666666666666";
    const parsedBack = parseTaskRecurrenceSnapshot(
      {
        id: taskId,
        revision: 9,
        repetitive: true,
        recurrence: {
          ...(built.body.recurrence as unknown as JSONObject),
          revision: 4,
        },
      },
      taskId,
    );
    expect(parsedBack.ok).toBe(true);
    if (!parsedBack.ok || !parsedBack.form) return;
    expect(parsedBack.form.firstEligibleAt).toBe("2026-12-18T08:00:00Z");
    expect(parsedBack.form.untilAt).toBe("2028-03-01T01:30:00Z");

    const rebuilt = buildRecurrenceChangeFromForm(parsedBack.form, "Re-save round-tripped timestamps");
    expect(rebuilt.ok).toBe(true);
    if (rebuilt.ok) {
      expect(rebuilt.body.recurrence).toEqual(built.body.recurrence);
    }
  });
});
