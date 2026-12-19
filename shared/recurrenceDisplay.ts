import type { JSONObject, JSONValue } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString } from "./types.js";

const ISO_WEEKDAY_LABELS: Record<number, string> = {
  1: "Mon",
  2: "Tue",
  3: "Wed",
  4: "Thu",
  5: "Fri",
  6: "Sat",
  7: "Sun",
};

export interface RecurringRuleField {
  label: string;
  value: string;
  recorded: boolean;
}

export interface RecurringOccurrenceRow {
  key: string;
  periodKey?: string;
  periodText: string;
  status?: string;
  statusRecorded: boolean;
  lagSeconds?: number;
  lagText: string;
  childTaskId?: string;
}

export interface RecurringScheduleViewModel {
  visible: boolean;
  recurrenceLoaded: boolean;
  configured: boolean;
  hasRule: boolean;
  absentRuleMessage?: string;
  blockedReason?: string;
  paused: boolean;
  reconcileRequired: boolean;
  cadence?: string;
  ruleFields: RecurringRuleField[];
  totalGenerated?: number;
  totalGeneratedText: string;
  occurrences: RecurringOccurrenceRow[];
  hasChildTaskLinks: boolean;
}

function nonEmptyString(value: JSONValue | undefined): string | undefined {
  const str = asString(value)?.trim();
  return str ? str : undefined;
}

function asNonNegativeInteger(value: JSONValue | undefined): number | undefined {
  const num = asNumber(value);
  if (num === undefined || !Number.isInteger(num) || num < 0) return undefined;
  return num;
}

function asPositiveInteger(value: JSONValue | undefined): number | undefined {
  const num = asNonNegativeInteger(value);
  return num !== undefined && num >= 1 ? num : undefined;
}

function asIntegerInRange(value: JSONValue | undefined, min: number, max: number): number | undefined {
  const num = asNumber(value);
  if (num === undefined || !Number.isInteger(num) || num < min || num > max) return undefined;
  return num;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function hasOwnKeys(obj: JSONObject | undefined): obj is JSONObject {
  return obj !== undefined && Object.keys(obj).length > 0;
}

function parseIsoWeekdays(value: JSONValue | undefined): number[] | undefined {
  const raw = asArray(value);
  if (!raw || raw.length === 0) return undefined;
  const days: number[] = [];
  for (const item of raw) {
    const day = asIntegerInRange(item, 1, 7);
    if (day === undefined) return undefined;
    if (!days.includes(day)) days.push(day);
  }
  return days.length > 0 ? days : undefined;
}

function formatCadenceValue(cadence: string, interval: number | undefined): string {
  if (interval === undefined || interval === 1) return cadence;
  switch (cadence.toLowerCase()) {
    case "hourly":
      return `${cadence} (every ${interval} hours)`;
    case "daily":
      return `${cadence} (every ${interval} days)`;
    case "weekly":
      return `${cadence} (every ${interval} weeks)`;
    case "monthly":
      return `${cadence} (every ${interval} months)`;
    default:
      return `${cadence} (every ${interval})`;
  }
}

function buildRuleFields(rule: JSONObject): { cadence?: string; fields: RecurringRuleField[] } {
  const fields: RecurringRuleField[] = [];
  const rawCadence = nonEmptyString(rule.cadence);
  const cadenceLower = rawCadence?.toLowerCase();
  const interval = asPositiveInteger(rule.interval);
  const timezone = nonEmptyString(rule.timezone);
  const hour = asIntegerInRange(rule.hour, 0, 23);
  const minute = asIntegerInRange(rule.minute, 0, 59);
  const weekdays = parseIsoWeekdays(rule.weekdays);
  const monthDay = asIntegerInRange(rule.month_day, 1, 31);
  const missedPolicy = nonEmptyString(rule.missed_policy);
  const maxCatchUp = asPositiveInteger(rule.max_catch_up);

  fields.push(
    rawCadence
      ? { label: "Cadence", value: formatCadenceValue(rawCadence, interval), recorded: true }
      : { label: "Cadence", value: "Not recorded", recorded: false },
  );

  if (cadenceLower === "hourly") {
    fields.push(
      minute !== undefined
        ? { label: "Minute", value: `:${pad2(minute)}`, recorded: true }
        : { label: "Minute", value: "Not recorded", recorded: false },
    );
  } else if (cadenceLower === "daily") {
    fields.push(
      hour !== undefined && minute !== undefined
        ? { label: "Local time", value: `${pad2(hour)}:${pad2(minute)}`, recorded: true }
        : { label: "Local time", value: "Not recorded", recorded: false },
    );
  } else if (cadenceLower === "weekly") {
    fields.push(
      weekdays
        ? { label: "Days", value: weekdays.map((d) => ISO_WEEKDAY_LABELS[d]).join(", "), recorded: true }
        : { label: "Days", value: "Not recorded", recorded: false },
    );
    fields.push(
      hour !== undefined && minute !== undefined
        ? { label: "Local time", value: `${pad2(hour)}:${pad2(minute)}`, recorded: true }
        : { label: "Local time", value: "Not recorded", recorded: false },
    );
  } else if (cadenceLower === "monthly") {
    fields.push(
      monthDay !== undefined
        ? { label: "Day of month", value: String(monthDay), recorded: true }
        : { label: "Day of month", value: "Not recorded", recorded: false },
    );
    fields.push(
      hour !== undefined && minute !== undefined
        ? { label: "Local time", value: `${pad2(hour)}:${pad2(minute)}`, recorded: true }
        : { label: "Local time", value: "Not recorded", recorded: false },
    );
  } else if (hour !== undefined && minute !== undefined) {
    fields.push({ label: "Local time", value: `${pad2(hour)}:${pad2(minute)}`, recorded: true });
  }

  fields.push(
    timezone
      ? { label: "Timezone", value: timezone, recorded: true }
      : { label: "Timezone", value: "Not recorded", recorded: false },
  );

  if (missedPolicy) {
    const value =
      missedPolicy.toLowerCase() === "catch-up" && maxCatchUp !== undefined
        ? `${missedPolicy} (max ${maxCatchUp})`
        : missedPolicy;
    fields.push({ label: "Missed policy", value, recorded: true });
  }

  return { cadence: rawCadence, fields };
}

export function buildRecurringOccurrenceRow(occ: JSONObject, index: number): RecurringOccurrenceRow {
  const id = nonEmptyString(occ.id);
  const periodKey = nonEmptyString(occ.period_key);
  const status = nonEmptyString(occ.status);
  const lagSeconds = asNonNegativeInteger(occ.scheduling_lag_seconds);
  const childTaskId = nonEmptyString(occ.child_task_id);

  return {
    key: id ?? (periodKey ? `${periodKey}-${index}` : `occurrence-${index}`),
    periodKey,
    periodText: periodKey ?? "Not recorded",
    status,
    statusRecorded: status !== undefined,
    lagSeconds,
    lagText: lagSeconds !== undefined ? `${lagSeconds}s` : "Not recorded",
    childTaskId,
  };
}

export function buildRecurringScheduleViewModel(params: {
  task?: JSONObject;
  recurrence?: JSONObject;
  occurrences?: JSONObject[];
}): RecurringScheduleViewModel {
  const { task, recurrence, occurrences = [] } = params;
  const taskId = nonEmptyString(task?.id);
  const recurrenceTaskId = nonEmptyString(recurrence?.task_id);
  const validRecurrence =
    recurrence && (!taskId || !recurrenceTaskId || recurrenceTaskId === taskId)
      ? recurrence
      : undefined;

  const rawRule =
    validRecurrence !== undefined
      ? asObject(validRecurrence.rule)
      : asObject(task?.recurrence);
  const hasRule = hasOwnKeys(rawRule);

  const repetitive = asBool(task?.repetitive) === true;
  const configured = asBool(validRecurrence?.configured) === true;
  const rows = occurrences.map((occ, idx) => buildRecurringOccurrenceRow(occ, idx));
  const visible = repetitive || configured || hasRule || rows.length > 0;

  const totalGenerated = asNonNegativeInteger(validRecurrence?.total_generated);
  const paused = hasRule && asBool(rawRule.paused) === true;
  const reconcileRequired =
    asBool(validRecurrence?.reconcile_required) === true ||
    (hasRule && asBool(rawRule.reconcile_required) === true);

  const ruleSummary = hasRule ? buildRuleFields(rawRule) : { cadence: undefined, fields: [] };
  const absentRuleMessage = hasRule
    ? undefined
    : configured
      ? "No recurrence rule recorded."
      : "No recurrence rule configured.";

  return {
    visible,
    recurrenceLoaded: validRecurrence !== undefined,
    configured,
    hasRule,
    absentRuleMessage,
    blockedReason: hasRule ? undefined : nonEmptyString(validRecurrence?.blocked_reason),
    paused,
    reconcileRequired,
    cadence: ruleSummary.cadence,
    ruleFields: ruleSummary.fields,
    totalGenerated,
    totalGeneratedText: totalGenerated !== undefined ? String(totalGenerated) : "Not recorded",
    occurrences: rows,
    hasChildTaskLinks: rows.some((row) => row.childTaskId !== undefined),
  };
}
