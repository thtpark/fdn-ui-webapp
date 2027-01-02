import type { CLIFailure, JSONObject, JSONValue } from "./types.js";
import { asArray, asBool, asNumber, asObject, asString } from "./types.js";

export type RecurrenceCadence = "hourly" | "daily" | "weekly" | "monthly";
export type RecurrenceMissedPolicy = "skip" | "catch-up";
export type RecurrenceEditEffect = "next-period";

export interface RecurrenceRuleInput {
  cadence: RecurrenceCadence;
  interval: number;
  timezone: string;
  hour: number;
  minute: number;
  weekdays?: number[];
  month_day?: number;
  first_eligible_at: number;
  until_at?: number;
  missed_policy: RecurrenceMissedPolicy;
  max_catch_up?: number;
  edit_effect: RecurrenceEditEffect;
  effective_from_at?: number;
  inherit_readiness?: boolean;
  require_prior_terminal?: boolean;
  paused?: boolean;
}

export interface TypedRecurrenceChangeBody {
  kind: "recurrence";
  recurrence: RecurrenceRuleInput;
  reason: string;
}

export interface RecurrenceFormState {
  cadence: RecurrenceCadence;
  interval: string;
  timezone: string;
  preservedTimezone?: string;
  localTime: string;
  hourlyMinute: string;
  weekdaysText: string;
  monthDay: string;
  firstEligibleAt: string;
  untilAt: string;
  effectiveFromAt?: number;
  missedPolicy: RecurrenceMissedPolicy;
  maxCatchUp: string;
  inheritReadiness: boolean;
  requirePriorTerminal: boolean;
  paused: boolean;
}

export interface RecurrenceTimezoneValidationOptions {
  preservedTimezone?: string;
  skipIntlCheck?: boolean;
}

export const MAX_RECURRENCE_INTERVAL = 366;
export const MAX_CATCH_UP_PERIODS = 32;
export const MAX_REASON_BYTES = 8192;
export const MAX_TIMEZONE_BYTES = 128;

export const RECURRENCE_CADENCES: ReadonlyArray<{ value: RecurrenceCadence; label: string; unit: string }> = [
  { value: "hourly", label: "Hourly", unit: "hour" },
  { value: "daily", label: "Daily", unit: "day" },
  { value: "weekly", label: "Weekly", unit: "week" },
  { value: "monthly", label: "Monthly", unit: "month" },
];

export const ISO_WEEKDAYS: ReadonlyArray<{ value: number; short: string; label: string }> = [
  { value: 1, short: "Mon", label: "Monday" },
  { value: 2, short: "Tue", label: "Tuesday" },
  { value: 3, short: "Wed", label: "Wednesday" },
  { value: 4, short: "Thu", label: "Thursday" },
  { value: 5, short: "Fri", label: "Friday" },
  { value: 6, short: "Sat", label: "Saturday" },
  { value: 7, short: "Sun", label: "Sunday" },
];

export const COMMON_IANA_TIMEZONES: ReadonlyArray<string> = [
  "UTC",
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "Europe/London",
  "Europe/Berlin",
  "Europe/Paris",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Singapore",
  "Australia/Sydney",
];

const SERVER_MAINTAINED_RULE_KEYS = new Set([
  "revision",
  "reconcile_required",
  "restored_at",
  "reconciled_by",
  "reconciled_at",
]);

const ALLOWED_RULE_INPUT_KEYS = new Set([
  "cadence",
  "interval",
  "timezone",
  "hour",
  "minute",
  "weekdays",
  "month_day",
  "first_eligible_at",
  "until_at",
  "missed_policy",
  "max_catch_up",
  "edit_effect",
  "effective_from_at",
  "inherit_readiness",
  "require_prior_terminal",
  "paused",
]);

const ALLOWED_RECURRENCE_CHANGE_KEYS = new Set(["kind", "recurrence", "reason"]);
const LEGACY_RECURRENCE_KEYS = new Set(["recurrence", "cadence", "repetitive", "local_time", "month_day", "weekdays"]);
const IANA_TIMEZONE_PATTERN = /^[A-Za-z][A-Za-z0-9._+-]*(?:\/[A-Za-z0-9._+-]+)*$/;

function invalidFailure(message: string): CLIFailure {
  return { code: "invalid", message, retryable: false };
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatHourMinute(hour: number, minute: number): string {
  return `${pad2(hour)}:${pad2(minute)}`;
}

const MAX_ISO_YEAR_9999_SECONDS = 253402300799;

export function formatUtcTimestampIso(unixSeconds: number): string {
  if (unixSeconds > MAX_ISO_YEAR_9999_SECONDS) {
    return String(unixSeconds);
  }
  return new Date(unixSeconds * 1000).toISOString().replace(".000Z", "Z");
}

export function validateChangeReason(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "A clear non-secret change reason is required." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "A clear non-secret change reason is required." };
  }
  if (trimmed.includes("\0") || utf8ByteLength(trimmed) > MAX_REASON_BYTES) {
    return { ok: false, error: "Change reason is too long or contains an invalid NUL byte." };
  }
  return { ok: true, value: trimmed };
}

export function isRuntimeSupportedTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function validateRecurrenceTimezone(
  raw: unknown,
  opts?: RecurrenceTimezoneValidationOptions,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "Timezone must be an explicit canonical IANA timezone such as UTC or America/Los_Angeles." };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || utf8ByteLength(trimmed) > MAX_TIMEZONE_BYTES) {
    return { ok: false, error: "Timezone must be a non-empty canonical IANA timezone (max 128 bytes)." };
  }
  if (
    trimmed.toLowerCase() === "local" ||
    trimmed.startsWith("/") ||
    trimmed.includes("..") ||
    trimmed.includes("\\") ||
    trimmed.split("/").some((seg) => seg === "." || seg === "..") ||
    !IANA_TIMEZONE_PATTERN.test(trimmed)
  ) {
    return {
      ok: false,
      error: "Timezone must be an explicit canonical IANA timezone such as UTC or America/Los_Angeles.",
    };
  }
  const matchesPreserved =
    opts?.preservedTimezone !== undefined && trimmed === opts.preservedTimezone.trim();
  if (!opts?.skipIntlCheck && !matchesPreserved && !isRuntimeSupportedTimezone(trimmed)) {
    return { ok: false, error: `Unknown IANA timezone "${trimmed}". Use a canonical name like UTC or America/Los_Angeles.` };
  }
  return { ok: true, value: trimmed };
}

export function defaultBrowserTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && validateRecurrenceTimezone(resolved).ok) {
      return resolved;
    }
  } catch {
    // Fall back to UTC
  }
  return "UTC";
}

export function parseRecurrenceIntervalInput(
  raw: string,
): { ok: true; interval: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^\d{1,3}$/.test(trimmed)) {
    return { ok: false, error: `Interval must be a whole number between 1 and ${MAX_RECURRENCE_INTERVAL}.` };
  }
  const n = Number.parseInt(trimmed, 10);
  if (n < 1 || n > MAX_RECURRENCE_INTERVAL) {
    return { ok: false, error: `Interval must be between 1 and ${MAX_RECURRENCE_INTERVAL}.` };
  }
  return { ok: true, interval: n };
}

export function parseRecurrenceTimeInput(
  raw: string,
): { ok: true; hour: number; minute: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) {
    return { ok: false, error: "Local time must use 24-hour HH:MM format (for example 09:00)." };
  }
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  if (hour < 0 || hour > 23) {
    return { ok: false, error: "Local time hour must be between 00 and 23." };
  }
  if (minute < 0 || minute > 59) {
    return { ok: false, error: "Local time minute must be between 00 and 59." };
  }
  return { ok: true, hour, minute };
}

export function parseRecurrenceMinuteInput(
  raw: string,
): { ok: true; minute: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^\d{1,2}$/.test(trimmed)) {
    return { ok: false, error: "Hourly minute must be a whole number between 0 and 59." };
  }
  const minute = Number.parseInt(trimmed, 10);
  if (minute < 0 || minute > 59) {
    return { ok: false, error: "Hourly minute must be between 0 and 59." };
  }
  return { ok: true, minute };
}

export function parseRecurrenceWeekdaysInput(
  raw: string,
): { ok: true; weekdays: number[] } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: "Weekly schedules require at least one ISO weekday (1=Mon through 7=Sun)." };
  }
  const tokens = trimmed.split(/[\s,]+/).filter(Boolean);
  if (tokens.length === 0) {
    return { ok: false, error: "Weekly schedules require at least one ISO weekday (1=Mon through 7=Sun)." };
  }
  const seen = new Set<number>();
  const days: number[] = [];
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) {
      return { ok: false, error: `Invalid weekday "${token}". Use ISO weekday numbers 1 (Mon) through 7 (Sun).` };
    }
    const day = Number.parseInt(token, 10);
    if (day < 1 || day > 7) {
      return { ok: false, error: `Weekday ${day} is out of range. Use ISO weekdays 1 (Mon) through 7 (Sun).` };
    }
    if (seen.has(day)) {
      return { ok: false, error: `Duplicate weekday ${day}. List each ISO weekday at most once.` };
    }
    seen.add(day);
    days.push(day);
  }
  if (days.length > 7) {
    return { ok: false, error: "Weekly schedules accept at most 7 unique ISO weekdays (1-7)." };
  }
  days.sort((a, b) => a - b);
  return { ok: true, weekdays: days };
}

export function extractValidWeekdaysForDisplay(raw: string): number[] {
  const tokens = raw.trim().split(/[\s,]+/).filter(Boolean);
  const days = new Set<number>();
  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      const n = Number.parseInt(token, 10);
      if (n >= 1 && n <= 7) days.add(n);
    }
  }
  return Array.from(days).sort((a, b) => a - b);
}

export function parseRecurrenceMonthDayInput(
  raw: string,
): { ok: true; monthDay: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^\d{1,2}$/.test(trimmed)) {
    return { ok: false, error: "Day of month must be a whole number between 1 and 31." };
  }
  const day = Number.parseInt(trimmed, 10);
  if (day < 1 || day > 31) {
    return { ok: false, error: "Day of month must be between 1 and 31." };
  }
  return { ok: true, monthDay: day };
}

export function parseRecurrenceMaxCatchUpInput(
  raw: string,
): { ok: true; maxCatchUp: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^\d{1,2}$/.test(trimmed)) {
    return { ok: false, error: `Catch-up missed policy requires max catch-up between 1 and ${MAX_CATCH_UP_PERIODS}.` };
  }
  const count = Number.parseInt(trimmed, 10);
  if (count < 1 || count > MAX_CATCH_UP_PERIODS) {
    return { ok: false, error: `Catch-up missed policy requires max catch-up between 1 and ${MAX_CATCH_UP_PERIODS}.` };
  }
  return { ok: true, maxCatchUp: count };
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInCalendarMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

export function parseUtcTimestampInput(
  raw: string,
  label: string,
  required: boolean,
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    if (required) {
      return {
        ok: false,
        error: `${label} is required (enter UTC ISO-8601 like 2026-12-18T00:00:00Z or positive Unix seconds).`,
      };
    }
    return { ok: true, value: undefined };
  }
  if (/^\d+$/.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      return { ok: false, error: `${label} must be a positive UTC Unix timestamp.` };
    }
    return { ok: true, value: parsed };
  }
  const isoMatch =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      trimmed,
    );
  if (!isoMatch) {
    return {
      ok: false,
      error: `${label} must be an explicit UTC ISO-8601 timestamp (e.g. 2026-12-18T00:00:00Z) or positive Unix seconds.`,
    };
  }

  const year = Number.parseInt(isoMatch[1], 10);
  const month = Number.parseInt(isoMatch[2], 10);
  const day = Number.parseInt(isoMatch[3], 10);
  const hour = Number.parseInt(isoMatch[4], 10);
  const minute = Number.parseInt(isoMatch[5], 10);
  const second = isoMatch[6] !== undefined ? Number.parseInt(isoMatch[6], 10) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInCalendarMonth(year, month) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return { ok: false, error: `${label} contains an invalid calendar date or time.` };
  }

  let offsetSeconds = 0;
  if (isoMatch[8] !== "Z") {
    const offsetSign = isoMatch[9] === "+" ? 1 : -1;
    const offsetHour = Number.parseInt(isoMatch[10], 10);
    const offsetMinute = Number.parseInt(isoMatch[11], 10);
    if (offsetHour < 0 || offsetHour > 23 || offsetMinute < 0 || offsetMinute > 59) {
      return { ok: false, error: `${label} contains an invalid UTC offset.` };
    }
    offsetSeconds = offsetSign * (offsetHour * 3600 + offsetMinute * 60);
  }

  // Convert validated wall-clock date/time components to UTC without Date.parse rollover
  // or Date.UTC's 00..99 -> 1900..1999 mapping, then apply the explicit offset.
  const wallDate = new Date(0);
  wallDate.setUTCFullYear(year, month - 1, day);
  wallDate.setUTCHours(hour, minute, second, 0);
  const wallMs = wallDate.getTime();
  if (
    !Number.isFinite(wallMs) ||
    wallDate.getUTCFullYear() !== year ||
    wallDate.getUTCMonth() + 1 !== month ||
    wallDate.getUTCDate() !== day ||
    wallDate.getUTCHours() !== hour ||
    wallDate.getUTCMinutes() !== minute ||
    wallDate.getUTCSeconds() !== second
  ) {
    return { ok: false, error: `${label} contains an invalid calendar date or time.` };
  }

  const seconds = Math.trunc(wallMs / 1000) - offsetSeconds;
  if (!Number.isSafeInteger(seconds) || seconds <= 0) {
    return { ok: false, error: `${label} must be a positive UTC Unix timestamp.` };
  }
  return { ok: true, value: seconds };
}

export interface TaskRecurrenceSnapshot {
  taskId: string;
  revision: number;
  rule?: JSONObject;
  reconcileRequired: boolean;
}

export type RecurrenceRuleHydrationResult =
  | {
      ok: true;
      form: RecurrenceFormState;
      preservedTimezone: string;
      browserUnsupportedTimezone: boolean;
      reconcileRequired: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export interface ParsedTaskRecurrenceSnapshot {
  snapshot: TaskRecurrenceSnapshot;
  form?: RecurrenceFormState;
  preservedTimezone?: string;
  browserUnsupportedTimezone: boolean;
}

export type TaskRecurrenceSnapshotResult =
  | ({ ok: true } & ParsedTaskRecurrenceSnapshot)
  | { ok: false; error: string };

export type RecurrenceDraftEvaluation =
  | { status: "none" }
  | {
      status: "restore";
      originalRevision: number;
      form: Partial<RecurrenceFormState>;
      reason?: string;
    }
  | {
      status: "stale";
      draftRevision?: number;
      currentRevision: number;
      message: string;
    };

export function emptyRecurrenceFormState(): RecurrenceFormState {
  return {
    cadence: "weekly",
    interval: "",
    timezone: "",
    localTime: "",
    hourlyMinute: "",
    weekdaysText: "",
    monthDay: "",
    firstEligibleAt: "",
    untilAt: "",
    missedPolicy: "skip",
    maxCatchUp: "",
    inheritReadiness: false,
    requirePriorTerminal: false,
    paused: false,
  };
}

export function defaultRecurrenceFormState(
  nowUnix = Math.floor(Date.now() / 1000),
): RecurrenceFormState {
  return {
    cadence: "weekly",
    interval: "1",
    timezone: defaultBrowserTimezone(),
    localTime: "09:00",
    hourlyMinute: "0",
    weekdaysText: "1",
    monthDay: "1",
    firstEligibleAt: formatUtcTimestampIso(Math.max(1, nowUnix)),
    untilAt: "",
    missedPolicy: "skip",
    maxCatchUp: "1",
    inheritReadiness: false,
    requirePriorTerminal: false,
    paused: false,
  };
}

export function parseExistingRecurrenceRuleToFormState(
  rule: JSONObject,
): RecurrenceRuleHydrationResult {
  const obj = rule as Record<string, unknown>;

  for (const key of Object.keys(obj)) {
    if (obj[key] === undefined) continue;
    if (!ALLOWED_RULE_INPUT_KEYS.has(key) && !SERVER_MAINTAINED_RULE_KEYS.has(key)) {
      return {
        ok: false,
        error: `Existing recurring schedule cannot be represented safely: unsupported field "${key}" cannot be preserved.`,
      };
    }
  }

  if (obj.reconcile_required !== undefined && typeof obj.reconcile_required !== "boolean") {
    return {
      ok: false,
      error: "Existing recurring schedule cannot be represented safely: reconcile_required must be a boolean.",
    };
  }
  const reconcileRequired = obj.reconcile_required === true;

  const rawCadence = obj.cadence;
  if (
    rawCadence !== "hourly" &&
    rawCadence !== "daily" &&
    rawCadence !== "weekly" &&
    rawCadence !== "monthly"
  ) {
    return {
      ok: false,
      error: "Existing recurring schedule cannot be represented safely: unsupported or missing cadence.",
    };
  }
  const cadence: RecurrenceCadence = rawCadence;

  const rawInterval = obj.interval;
  if (
    typeof rawInterval !== "number" ||
    !Number.isInteger(rawInterval) ||
    rawInterval < 1 ||
    rawInterval > MAX_RECURRENCE_INTERVAL
  ) {
    return {
      ok: false,
      error: `Existing ${cadence} schedule cannot be represented safely: missing a valid interval (1-${MAX_RECURRENCE_INTERVAL}).`,
    };
  }

  const rawTz = obj.timezone;
  if (typeof rawTz !== "string" || rawTz !== rawTz.trim()) {
    return {
      ok: false,
      error: `Existing ${cadence} schedule cannot be represented safely: missing a valid IANA timezone.`,
    };
  }
  const tzSyntax = validateRecurrenceTimezone(rawTz, { skipIntlCheck: true });
  if (!tzSyntax.ok) {
    return {
      ok: false,
      error: `Existing ${cadence} schedule cannot be represented safely: ${tzSyntax.error}`,
    };
  }
  const preservedTimezone = tzSyntax.value;
  const browserUnsupportedTimezone = !isRuntimeSupportedTimezone(preservedTimezone);

  const rawMinute = obj.minute;
  if (typeof rawMinute !== "number" || !Number.isInteger(rawMinute) || rawMinute < 0 || rawMinute > 59) {
    return {
      ok: false,
      error: `Existing ${cadence} schedule cannot be represented safely: missing a valid minute (0-59).`,
    };
  }

  const rawHour = obj.hour;
  const hourlyMinute = String(rawMinute);
  let localTime = "";
  if (cadence === "hourly") {
    if (typeof rawHour !== "number" || !Number.isInteger(rawHour) || rawHour !== 0) {
      return {
        ok: false,
        error: "Existing hourly schedule cannot be represented safely: hourly rules require hour 0.",
      };
    }
    localTime = formatHourMinute(9, rawMinute);
  } else {
    if (typeof rawHour !== "number" || !Number.isInteger(rawHour) || rawHour < 0 || rawHour > 23) {
      return {
        ok: false,
        error: `Existing ${cadence} schedule cannot be represented safely: missing a valid hour (0-23).`,
      };
    }
    localTime = formatHourMinute(rawHour, rawMinute);
  }

  const hasWeekdaysValue =
    obj.weekdays !== undefined &&
    obj.weekdays !== null &&
    !(Array.isArray(obj.weekdays) && obj.weekdays.length === 0);
  const hasMonthDayValue =
    obj.month_day !== undefined && obj.month_day !== null && obj.month_day !== 0;

  let weekdaysText = "1";
  let monthDay = "1";

  if (cadence === "weekly") {
    if (hasMonthDayValue) {
      return {
        ok: false,
        error: "Existing weekly schedule cannot be represented safely: unexpected month_day field.",
      };
    }
    if (!Array.isArray(obj.weekdays) || obj.weekdays.length === 0 || obj.weekdays.length > 7) {
      return {
        ok: false,
        error: "Existing weekly schedule cannot be represented safely: missing valid ISO weekdays (1-7).",
      };
    }
    const seen = new Set<number>();
    const validDays: number[] = [];
    for (const day of obj.weekdays) {
      if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7 || seen.has(day)) {
        return {
          ok: false,
          error: "Existing weekly schedule cannot be represented safely: weekdays must be unique ISO integers 1-7.",
        };
      }
      seen.add(day);
      validDays.push(day);
    }
    validDays.sort((a, b) => a - b);
    weekdaysText = validDays.join(", ");
  } else if (cadence === "monthly") {
    if (hasWeekdaysValue) {
      return {
        ok: false,
        error: "Existing monthly schedule cannot be represented safely: unexpected weekdays field.",
      };
    }
    if (
      typeof obj.month_day !== "number" ||
      !Number.isInteger(obj.month_day) ||
      obj.month_day < 1 ||
      obj.month_day > 31
    ) {
      return {
        ok: false,
        error: "Existing monthly schedule cannot be represented safely: missing a valid day of month (1-31).",
      };
    }
    monthDay = String(obj.month_day);
  } else {
    if (hasWeekdaysValue) {
      return {
        ok: false,
        error: `Existing ${cadence} schedule cannot be represented safely: unexpected weekdays field.`,
      };
    }
    if (hasMonthDayValue) {
      return {
        ok: false,
        error: `Existing ${cadence} schedule cannot be represented safely: unexpected month_day field.`,
      };
    }
  }

  const rawFirstEligible = obj.first_eligible_at;
  if (
    typeof rawFirstEligible !== "number" ||
    !Number.isSafeInteger(rawFirstEligible) ||
    rawFirstEligible <= 0
  ) {
    return {
      ok: false,
      error: `Existing ${cadence} schedule cannot be represented safely: missing a valid first_eligible_at timestamp.`,
    };
  }

  let untilAt = "";
  let untilUnix: number | undefined;
  if (obj.until_at !== undefined && obj.until_at !== null && obj.until_at !== 0) {
    if (
      typeof obj.until_at !== "number" ||
      !Number.isSafeInteger(obj.until_at) ||
      obj.until_at < rawFirstEligible
    ) {
      return {
        ok: false,
        error: `Existing ${cadence} schedule cannot be represented safely: invalid until_at timestamp.`,
      };
    }
    untilUnix = obj.until_at;
    untilAt = formatUtcTimestampIso(untilUnix);
  }

  let effectiveFromAt: number | undefined;
  if (obj.effective_from_at !== undefined && obj.effective_from_at !== null && obj.effective_from_at !== 0) {
    if (
      typeof obj.effective_from_at !== "number" ||
      !Number.isSafeInteger(obj.effective_from_at) ||
      obj.effective_from_at < 0 ||
      (untilUnix !== undefined && obj.effective_from_at > untilUnix)
    ) {
      return {
        ok: false,
        error: `Existing ${cadence} schedule cannot be represented safely: invalid effective_from_at timestamp.`,
      };
    }
    effectiveFromAt = obj.effective_from_at;
  }

  const rawMissedPolicy = obj.missed_policy;
  if (rawMissedPolicy !== "skip" && rawMissedPolicy !== "catch-up") {
    return {
      ok: false,
      error: `Existing ${cadence} schedule cannot be represented safely: unsupported or missing missed_policy.`,
    };
  }
  const missedPolicy: RecurrenceMissedPolicy = rawMissedPolicy;

  let maxCatchUp = "1";
  if (missedPolicy === "catch-up") {
    if (
      typeof obj.max_catch_up !== "number" ||
      !Number.isInteger(obj.max_catch_up) ||
      obj.max_catch_up < 1 ||
      obj.max_catch_up > MAX_CATCH_UP_PERIODS
    ) {
      return {
        ok: false,
        error: `Existing ${cadence} schedule cannot be represented safely: catch-up rule is missing a valid max_catch_up (1-${MAX_CATCH_UP_PERIODS}).`,
      };
    }
    maxCatchUp = String(obj.max_catch_up);
  } else if (obj.max_catch_up !== undefined && obj.max_catch_up !== null && obj.max_catch_up !== 0) {
    return {
      ok: false,
      error: `Existing ${cadence} schedule cannot be represented safely: skip-missed rule has unexpected max_catch_up.`,
    };
  }

  if (obj.edit_effect !== undefined && obj.edit_effect !== "" && obj.edit_effect !== "next-period") {
    return {
      ok: false,
      error: `Existing ${cadence} schedule cannot be represented safely: unsupported edit_effect "${String(obj.edit_effect)}".`,
    };
  }

  for (const boolKey of ["inherit_readiness", "require_prior_terminal", "paused"] as const) {
    if (obj[boolKey] !== undefined && typeof obj[boolKey] !== "boolean") {
      return {
        ok: false,
        error: `Existing ${cadence} schedule cannot be represented safely: "${boolKey}" must be a boolean.`,
      };
    }
  }

  return {
    ok: true,
    preservedTimezone,
    browserUnsupportedTimezone,
    reconcileRequired,
    form: {
      cadence,
      interval: String(rawInterval),
      timezone: preservedTimezone,
      preservedTimezone,
      localTime,
      hourlyMinute,
      weekdaysText,
      monthDay,
      firstEligibleAt: formatUtcTimestampIso(rawFirstEligible),
      untilAt,
      effectiveFromAt,
      missedPolicy,
      maxCatchUp,
      inheritReadiness: obj.inherit_readiness === true,
      requirePriorTerminal: obj.require_prior_terminal === true,
      paused: obj.paused === true,
    },
  };
}

export function parseTaskRecurrenceSnapshot(
  source: JSONValue | undefined,
  expectedTaskId?: string,
): TaskRecurrenceSnapshotResult {
  const obj = asObject(source);
  if (!obj) {
    return {
      ok: false,
      error: "Current task schedule snapshot is unavailable or missing a valid revision.",
    };
  }

  const taskId = asString(obj.id);
  if (!taskId) {
    return {
      ok: false,
      error: "Current task schedule snapshot is unavailable (missing valid task revision or schedule).",
    };
  }
  if (expectedTaskId && taskId !== expectedTaskId) {
    return {
      ok: false,
      error: "Task snapshot mismatched the requested task ID (missing valid task revision or schedule).",
    };
  }

  const revision = asNumber(obj.revision);
  if (revision === undefined || !Number.isInteger(revision) || revision < 1) {
    return {
      ok: false,
      error: "Current task schedule snapshot is unavailable or missing a valid revision.",
    };
  }

  if (obj.recurrence === undefined || obj.recurrence === null) {
    return {
      ok: true,
      snapshot: {
        taskId,
        revision,
        rule: undefined,
        reconcileRequired: false,
      },
      browserUnsupportedTimezone: false,
    };
  }

  const ruleObj = asObject(obj.recurrence);
  if (!ruleObj) {
    return {
      ok: false,
      error: "Current task schedule snapshot contains a malformed recurring schedule.",
    };
  }

  const hydrated = parseExistingRecurrenceRuleToFormState(ruleObj);
  if (!hydrated.ok) {
    return { ok: false, error: hydrated.error };
  }

  return {
    ok: true,
    snapshot: {
      taskId,
      revision,
      rule: ruleObj,
      reconcileRequired: hydrated.reconcileRequired,
    },
    form: hydrated.form,
    preservedTimezone: hydrated.preservedTimezone,
    browserUnsupportedTimezone: hydrated.browserUnsupportedTimezone,
  };
}

export function extractTaskRecurrenceSnapshot(
  source: JSONValue | undefined,
  expectedTaskId?: string,
): TaskRecurrenceSnapshot | null {
  const parsed = parseTaskRecurrenceSnapshot(source, expectedTaskId);
  return parsed.ok ? parsed.snapshot : null;
}

export function parseRecurrenceDraftForm(
  raw: JSONValue | undefined,
): Partial<RecurrenceFormState> | undefined {
  const draftForm = asObject(raw);
  if (!draftForm) return undefined;
  const parsed: Partial<RecurrenceFormState> = {};
  const cad = asString(draftForm.cadence);
  if (cad === "hourly" || cad === "daily" || cad === "weekly" || cad === "monthly") {
    parsed.cadence = cad;
  }
  const interval = asString(draftForm.interval);
  if (interval !== undefined) parsed.interval = interval;
  const timezone = asString(draftForm.timezone);
  if (timezone !== undefined) parsed.timezone = timezone;
  const localTime = asString(draftForm.localTime);
  if (localTime !== undefined) parsed.localTime = localTime;
  const hourlyMinute = asString(draftForm.hourlyMinute);
  if (hourlyMinute !== undefined) parsed.hourlyMinute = hourlyMinute;
  const weekdaysText = asString(draftForm.weekdaysText);
  if (weekdaysText !== undefined) parsed.weekdaysText = weekdaysText;
  const monthDay = asString(draftForm.monthDay);
  if (monthDay !== undefined) parsed.monthDay = monthDay;
  const firstEligibleAt = asString(draftForm.firstEligibleAt);
  if (firstEligibleAt !== undefined) parsed.firstEligibleAt = firstEligibleAt;
  const untilAt = asString(draftForm.untilAt);
  if (untilAt !== undefined) parsed.untilAt = untilAt;
  const effectiveFromAt = asNumber(draftForm.effectiveFromAt);
  if (effectiveFromAt !== undefined && Number.isSafeInteger(effectiveFromAt) && effectiveFromAt > 0) {
    parsed.effectiveFromAt = effectiveFromAt;
  }
  const missed = asString(draftForm.missedPolicy);
  if (missed === "catch-up" || missed === "skip") {
    parsed.missedPolicy = missed;
  }
  const maxCatchUp = asString(draftForm.maxCatchUp);
  if (maxCatchUp !== undefined) parsed.maxCatchUp = maxCatchUp;
  const inheritReadiness = asBool(draftForm.inheritReadiness);
  if (inheritReadiness !== undefined) parsed.inheritReadiness = inheritReadiness;
  const requirePriorTerminal = asBool(draftForm.requirePriorTerminal);
  if (requirePriorTerminal !== undefined) parsed.requirePriorTerminal = requirePriorTerminal;
  const paused = asBool(draftForm.paused);
  if (paused !== undefined) parsed.paused = paused;
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

export function evaluateRecurrenceDraft(
  rawDraft: JSONValue | null | undefined,
  currentRevision: number,
  currentTaskId?: string,
): RecurrenceDraftEvaluation {
  const d = asObject(rawDraft ?? undefined);
  if (!d) return { status: "none" };

  const form = parseRecurrenceDraftForm(d.recurrenceForm);
  const reason = asString(d.reason);
  const hasDraftPayload = form !== undefined || (reason !== undefined && reason.length > 0);
  if (!hasDraftPayload) return { status: "none" };

  const draftTaskId = asString(d.originalTaskId);
  if (draftTaskId !== undefined && currentTaskId && draftTaskId !== currentTaskId) {
    return {
      status: "stale",
      currentRevision,
      message: `Ignored saved schedule draft from a different task so the current schedule (revision ${currentRevision}) is not overwritten.`,
    };
  }

  const rawRev = asNumber(d.originalRevision);
  const draftRevision =
    rawRev !== undefined && Number.isInteger(rawRev) && rawRev >= 1 ? rawRev : undefined;

  if (draftRevision === undefined) {
    return {
      status: "stale",
      currentRevision,
      message: `Ignored saved schedule draft without an original task revision so the current schedule (revision ${currentRevision}) is not overwritten.`,
    };
  }

  if (draftRevision !== currentRevision) {
    return {
      status: "stale",
      draftRevision,
      currentRevision,
      message: `Ignored saved schedule draft from revision ${draftRevision} because the task is now at revision ${currentRevision}.`,
    };
  }

  return {
    status: "restore",
    originalRevision: draftRevision,
    form: form ?? {},
    reason,
  };
}

export function extractRecurrenceRuleObject(source: JSONValue | undefined): JSONObject | undefined {
  const obj = asObject(source);
  if (!obj) return undefined;
  const fromRule = asObject(obj.rule);
  if (fromRule) return fromRule;
  const fromRecurrence = asObject(obj.recurrence);
  if (fromRecurrence) return fromRecurrence;
  const fromStatus = asObject(asObject(obj.recurrence_status)?.rule);
  if (fromStatus) return fromStatus;
  if (typeof obj.cadence === "string") return obj;
  return undefined;
}

export function recurrenceRuleToFormState(
  rule: JSONObject | undefined,
  nowUnix = Math.floor(Date.now() / 1000),
): RecurrenceFormState {
  if (!rule) {
    return defaultRecurrenceFormState(nowUnix);
  }
  const hydrated = parseExistingRecurrenceRuleToFormState(rule);
  if (hydrated.ok) {
    return hydrated.form;
  }

  const rawCadence = asString(rule.cadence);
  const cadence: RecurrenceCadence =
    rawCadence === "hourly" || rawCadence === "daily" || rawCadence === "weekly" || rawCadence === "monthly"
      ? rawCadence
      : "weekly";

  const intervalNum = asNumber(rule.interval);
  const interval =
    intervalNum !== undefined && Number.isInteger(intervalNum) && intervalNum >= 1 && intervalNum <= MAX_RECURRENCE_INTERVAL
      ? String(intervalNum)
      : "";

  const rawTz = asString(rule.timezone);
  const timezone = rawTz ? rawTz.trim() : "";

  const rawHour = asNumber(rule.hour);
  const rawMinute = asNumber(rule.minute);
  const validHour = rawHour !== undefined && Number.isInteger(rawHour) && rawHour >= 0 && rawHour <= 23;
  const validMinute = rawMinute !== undefined && Number.isInteger(rawMinute) && rawMinute >= 0 && rawMinute <= 59;

  const hourlyMinute = validMinute ? String(rawMinute) : "";
  const localTime =
    cadence === "hourly"
      ? validMinute
        ? formatHourMinute(9, rawMinute)
        : ""
      : validHour && validMinute
        ? formatHourMinute(rawHour, rawMinute)
        : "";

  const rawWeekdaysArr = asArray(rule.weekdays);
  let weekdaysText = "";
  if (rawWeekdaysArr && rawWeekdaysArr.length > 0 && rawWeekdaysArr.length <= 7) {
    const parsedDays = rawWeekdaysArr.map((v) => asNumber(v));
    if (parsedDays.every((v): v is number => v !== undefined && Number.isInteger(v) && v >= 1 && v <= 7)) {
      const unique = Array.from(new Set(parsedDays)).sort((a, b) => a - b);
      if (unique.length === parsedDays.length) {
        weekdaysText = unique.join(", ");
      }
    }
  }

  const rawMonthDay = asNumber(rule.month_day);
  const monthDay =
    rawMonthDay !== undefined && Number.isInteger(rawMonthDay) && rawMonthDay >= 1 && rawMonthDay <= 31
      ? String(rawMonthDay)
      : "";

  const rawFirstEligible = asNumber(rule.first_eligible_at);
  const firstEligibleAt =
    rawFirstEligible !== undefined && Number.isSafeInteger(rawFirstEligible) && rawFirstEligible > 0
      ? formatUtcTimestampIso(rawFirstEligible)
      : "";

  const rawUntil = asNumber(rule.until_at);
  const untilAt =
    rawUntil !== undefined && Number.isSafeInteger(rawUntil) && rawUntil > 0
      ? formatUtcTimestampIso(rawUntil)
      : "";

  const rawEffectiveFrom = asNumber(rule.effective_from_at);
  const effectiveFromAt =
    rawEffectiveFrom !== undefined && Number.isSafeInteger(rawEffectiveFrom) && rawEffectiveFrom > 0
      ? rawEffectiveFrom
      : undefined;

  const rawMissedPolicy = asString(rule.missed_policy);
  const missedPolicy: RecurrenceMissedPolicy = rawMissedPolicy === "catch-up" ? "catch-up" : "skip";

  const rawMaxCatchUp = asNumber(rule.max_catch_up);
  const maxCatchUp =
    rawMaxCatchUp !== undefined && Number.isInteger(rawMaxCatchUp) && rawMaxCatchUp >= 1 && rawMaxCatchUp <= MAX_CATCH_UP_PERIODS
      ? String(rawMaxCatchUp)
      : "";

  return {
    cadence,
    interval,
    timezone,
    localTime,
    hourlyMinute,
    weekdaysText,
    monthDay,
    firstEligibleAt,
    untilAt,
    effectiveFromAt,
    missedPolicy,
    maxCatchUp,
    inheritReadiness: asBool(rule.inherit_readiness) ?? false,
    requirePriorTerminal: asBool(rule.require_prior_terminal) ?? false,
    paused: asBool(rule.paused) ?? false,
  };
}

export function buildRecurrenceChangeFromForm(
  form: RecurrenceFormState,
  reason: string,
  opts?: RecurrenceTimezoneValidationOptions,
): { ok: true; body: TypedRecurrenceChangeBody } | { ok: false; error: string } {
  const reasonCheck = validateChangeReason(reason);
  if (!reasonCheck.ok) return reasonCheck;

  const intervalCheck = parseRecurrenceIntervalInput(form.interval);
  if (!intervalCheck.ok) return intervalCheck;

  const effectiveTzOpts: RecurrenceTimezoneValidationOptions = {
    preservedTimezone: opts?.preservedTimezone ?? form.preservedTimezone,
    skipIntlCheck: opts?.skipIntlCheck,
  };
  const tzCheck = validateRecurrenceTimezone(form.timezone, effectiveTzOpts);
  if (!tzCheck.ok) return tzCheck;

  let hour = 0;
  let minute = 0;
  let weekdays: number[] | undefined;
  let monthDay: number | undefined;

  if (form.cadence === "hourly") {
    const minCheck = parseRecurrenceMinuteInput(form.hourlyMinute);
    if (!minCheck.ok) return minCheck;
    hour = 0;
    minute = minCheck.minute;
  } else {
    const timeCheck = parseRecurrenceTimeInput(form.localTime);
    if (!timeCheck.ok) return timeCheck;
    hour = timeCheck.hour;
    minute = timeCheck.minute;

    if (form.cadence === "weekly") {
      const daysCheck = parseRecurrenceWeekdaysInput(form.weekdaysText);
      if (!daysCheck.ok) return daysCheck;
      weekdays = daysCheck.weekdays;
    } else if (form.cadence === "monthly") {
      const monthDayCheck = parseRecurrenceMonthDayInput(form.monthDay);
      if (!monthDayCheck.ok) return monthDayCheck;
      monthDay = monthDayCheck.monthDay;
    }
  }

  const firstEligibleCheck = parseUtcTimestampInput(form.firstEligibleAt, "First eligible timestamp", true);
  if (!firstEligibleCheck.ok) return firstEligibleCheck;
  const firstEligibleAt = firstEligibleCheck.value!;

  const untilCheck = parseUtcTimestampInput(form.untilAt, "Until timestamp", false);
  if (!untilCheck.ok) return untilCheck;
  const untilAt = untilCheck.value;
  if (untilAt !== undefined && untilAt < firstEligibleAt) {
    return { ok: false, error: "Until timestamp cannot precede First eligible timestamp." };
  }
  if (
    form.effectiveFromAt !== undefined &&
    untilAt !== undefined &&
    form.effectiveFromAt > untilAt
  ) {
    return { ok: false, error: "Until timestamp cannot precede the rule's effective_from_at timestamp." };
  }

  let maxCatchUp: number | undefined;
  if (form.missedPolicy === "catch-up") {
    const catchUpCheck = parseRecurrenceMaxCatchUpInput(form.maxCatchUp);
    if (!catchUpCheck.ok) return catchUpCheck;
    maxCatchUp = catchUpCheck.maxCatchUp;
  }

  const rule: RecurrenceRuleInput = {
    cadence: form.cadence,
    interval: intervalCheck.interval,
    timezone: tzCheck.value,
    hour,
    minute,
    first_eligible_at: firstEligibleAt,
    missed_policy: form.missedPolicy,
    edit_effect: "next-period",
  };
  if (weekdays !== undefined) rule.weekdays = weekdays;
  if (monthDay !== undefined) rule.month_day = monthDay;
  if (untilAt !== undefined) rule.until_at = untilAt;
  if (maxCatchUp !== undefined) rule.max_catch_up = maxCatchUp;
  if (form.effectiveFromAt !== undefined && form.effectiveFromAt > 0) {
    rule.effective_from_at = form.effectiveFromAt;
  }
  if (form.inheritReadiness) rule.inherit_readiness = true;
  if (form.requirePriorTerminal) rule.require_prior_terminal = true;
  if (form.paused) rule.paused = true;

  try {
    const validated = validateRecurrenceChangeBody(
      {
        kind: "recurrence",
        recurrence: rule as unknown as JSONObject,
        reason: reasonCheck.value,
      },
      effectiveTzOpts,
    );
    return { ok: true, body: validated };
  } catch (err) {
    const msg = (err as Partial<CLIFailure>)?.message ?? (err instanceof Error ? err.message : String(err));
    return { ok: false, error: msg };
  }
}

export function validateRecurrenceRuleInput(
  raw: unknown,
  tzOpts?: RecurrenceTimezoneValidationOptions,
): RecurrenceRuleInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalidFailure("Recurrence rule is required.");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (SERVER_MAINTAINED_RULE_KEYS.has(key)) {
      throw invalidFailure("Recurrence input cannot set server-maintained revision or restore fields.");
    }
    if (!ALLOWED_RULE_INPUT_KEYS.has(key)) {
      throw invalidFailure(`Unknown recurrence rule field "${key}".`);
    }
  }

  const cadence = obj.cadence;
  if (cadence !== "hourly" && cadence !== "daily" && cadence !== "weekly" && cadence !== "monthly") {
    throw invalidFailure("Recurrence cadence must be hourly, daily, weekly, or monthly.");
  }

  const rawInterval = obj.interval === undefined || obj.interval === 0 ? 1 : obj.interval;
  if (typeof rawInterval !== "number" || !Number.isInteger(rawInterval) || rawInterval < 1 || rawInterval > MAX_RECURRENCE_INTERVAL) {
    throw invalidFailure(`Recurrence interval must be an integer between 1 and ${MAX_RECURRENCE_INTERVAL}.`);
  }

  const tzCheck = validateRecurrenceTimezone(obj.timezone, tzOpts);
  if (!tzCheck.ok) {
    throw invalidFailure(tzCheck.error);
  }

  const rawHour = obj.hour === undefined ? 0 : obj.hour;
  if (typeof rawHour !== "number" || !Number.isInteger(rawHour) || rawHour < 0 || rawHour > 23) {
    throw invalidFailure("Recurrence hour must be an integer between 0 and 23.");
  }

  const rawMinute = obj.minute === undefined ? 0 : obj.minute;
  if (typeof rawMinute !== "number" || !Number.isInteger(rawMinute) || rawMinute < 0 || rawMinute > 59) {
    throw invalidFailure("Recurrence minute must be an integer between 0 and 59.");
  }

  const firstEligible = obj.first_eligible_at;
  if (typeof firstEligible !== "number" || !Number.isSafeInteger(firstEligible) || firstEligible <= 0) {
    throw invalidFailure("Recurrence requires a positive first_eligible_at UTC Unix timestamp.");
  }

  let untilAt: number | undefined;
  if (obj.until_at !== undefined && obj.until_at !== 0) {
    if (typeof obj.until_at !== "number" || !Number.isSafeInteger(obj.until_at) || obj.until_at < firstEligible) {
      throw invalidFailure("Recurrence until_at must be a UTC Unix timestamp on or after first_eligible_at.");
    }
    untilAt = obj.until_at;
  }

  let effectiveFromAt: number | undefined;
  if (obj.effective_from_at !== undefined && obj.effective_from_at !== 0) {
    if (
      typeof obj.effective_from_at !== "number" ||
      !Number.isSafeInteger(obj.effective_from_at) ||
      obj.effective_from_at < 0 ||
      (untilAt !== undefined && obj.effective_from_at > untilAt)
    ) {
      throw invalidFailure("Recurrence effective_from_at is invalid.");
    }
    effectiveFromAt = obj.effective_from_at;
  }

  const rawMissedPolicy = obj.missed_policy === undefined || obj.missed_policy === "" ? "skip" : obj.missed_policy;
  if (rawMissedPolicy !== "skip" && rawMissedPolicy !== "catch-up") {
    throw invalidFailure("Recurrence missed_policy must be skip or catch-up.");
  }

  let maxCatchUp: number | undefined;
  if (rawMissedPolicy === "skip") {
    if (obj.max_catch_up !== undefined && obj.max_catch_up !== 0) {
      throw invalidFailure("max_catch_up is only valid when missed_policy is catch-up.");
    }
  } else {
    if (
      typeof obj.max_catch_up !== "number" ||
      !Number.isInteger(obj.max_catch_up) ||
      obj.max_catch_up < 1 ||
      obj.max_catch_up > MAX_CATCH_UP_PERIODS
    ) {
      throw invalidFailure(`catch-up missed_policy requires max_catch_up between 1 and ${MAX_CATCH_UP_PERIODS}.`);
    }
    maxCatchUp = obj.max_catch_up;
  }

  const rawEditEffect = obj.edit_effect === undefined || obj.edit_effect === "" ? "next-period" : obj.edit_effect;
  if (rawEditEffect !== "next-period") {
    throw invalidFailure("Recurrence edit_effect must be next-period.");
  }

  for (const boolKey of ["inherit_readiness", "require_prior_terminal", "paused"] as const) {
    if (obj[boolKey] !== undefined && typeof obj[boolKey] !== "boolean") {
      throw invalidFailure(`Recurrence field "${boolKey}" must be a boolean.`);
    }
  }

  const hasWeekdays = obj.weekdays !== undefined && !(Array.isArray(obj.weekdays) && obj.weekdays.length === 0);
  const hasMonthDay = obj.month_day !== undefined && obj.month_day !== 0;

  let weekdays: number[] | undefined;
  let monthDay: number | undefined;

  if (cadence === "hourly") {
    if (rawHour !== 0 || hasWeekdays || hasMonthDay) {
      throw invalidFailure("Hourly recurrence uses minute and interval without hour, weekdays, or month_day.");
    }
  } else if (cadence === "daily") {
    if (hasWeekdays || hasMonthDay) {
      throw invalidFailure("Daily recurrence cannot specify weekdays or month_day.");
    }
  } else if (cadence === "weekly") {
    if (hasMonthDay || !Array.isArray(obj.weekdays) || obj.weekdays.length === 0 || obj.weekdays.length > 7) {
      throw invalidFailure("Weekly recurrence requires 1-7 ISO weekdays (1=Monday..7=Sunday) and no month_day.");
    }
    const seen = new Set<number>();
    const sorted: number[] = [];
    for (const day of obj.weekdays) {
      if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7) {
        throw invalidFailure("Weekly recurrence weekdays must be ISO integers 1 (Monday) through 7 (Sunday).");
      }
      if (seen.has(day)) {
        throw invalidFailure("Weekly recurrence weekdays must not contain duplicates.");
      }
      seen.add(day);
      sorted.push(day);
    }
    sorted.sort((a, b) => a - b);
    weekdays = sorted;
  } else {
    if (
      hasWeekdays ||
      typeof obj.month_day !== "number" ||
      !Number.isInteger(obj.month_day) ||
      obj.month_day < 1 ||
      obj.month_day > 31
    ) {
      throw invalidFailure("Monthly recurrence requires month_day 1-31 and no weekdays.");
    }
    monthDay = obj.month_day;
  }

  const normalized: RecurrenceRuleInput = {
    cadence,
    interval: rawInterval,
    timezone: tzCheck.value,
    hour: rawHour,
    minute: rawMinute,
    first_eligible_at: firstEligible,
    missed_policy: rawMissedPolicy,
    edit_effect: "next-period",
  };
  if (weekdays !== undefined) normalized.weekdays = weekdays;
  if (monthDay !== undefined) normalized.month_day = monthDay;
  if (untilAt !== undefined) normalized.until_at = untilAt;
  if (maxCatchUp !== undefined) normalized.max_catch_up = maxCatchUp;
  if (effectiveFromAt !== undefined) normalized.effective_from_at = effectiveFromAt;
  if (obj.inherit_readiness === true) normalized.inherit_readiness = true;
  if (obj.require_prior_terminal === true) normalized.require_prior_terminal = true;
  if (obj.paused === true) normalized.paused = true;

  return normalized;
}

export function isRecurrenceTaskChangePayload(body: JSONObject | undefined): boolean {
  if (!body) return false;
  if (asString(body.kind) === "recurrence") return true;
  if (asString(body.kind) !== undefined) return false;
  return Object.keys(body).some((k) => LEGACY_RECURRENCE_KEYS.has(k));
}

export function validateRecurrenceChangeBody(
  body: JSONObject,
  tzOpts?: RecurrenceTimezoneValidationOptions,
): TypedRecurrenceChangeBody {
  for (const key of Object.keys(body)) {
    if (!ALLOWED_RECURRENCE_CHANGE_KEYS.has(key)) {
      throw invalidFailure(`Field "${key}" is not valid for a recurrence task change.`);
    }
  }
  if (body.kind !== "recurrence") {
    throw invalidFailure('Recurrence changes must specify kind "recurrence".');
  }
  const reasonCheck = validateChangeReason(body.reason);
  if (!reasonCheck.ok) {
    throw invalidFailure(reasonCheck.error);
  }
  const recurrence = validateRecurrenceRuleInput(body.recurrence, tzOpts);
  return {
    kind: "recurrence",
    recurrence,
    reason: reasonCheck.value,
  };
}

export function formatRecurrenceRuleSummary(rule: JSONObject | RecurrenceRuleInput | undefined): string {
  if (!rule) return "No recurring schedule configured.";
  const r = rule as Record<string, unknown>;
  const cadence = asString(r.cadence as JSONValue) ?? "unknown";
  const rawInterval = asNumber(r.interval as JSONValue);
  const validInterval =
    rawInterval !== undefined && Number.isInteger(rawInterval) && rawInterval >= 1 ? rawInterval : undefined;
  const tz = asString(r.timezone as JSONValue)?.trim() || "unknown timezone";
  const rawHour = asNumber(r.hour as JSONValue);
  const rawMinute = asNumber(r.minute as JSONValue);
  const validHour = rawHour !== undefined && Number.isInteger(rawHour) && rawHour >= 0 && rawHour <= 23;
  const validMinute = rawMinute !== undefined && Number.isInteger(rawMinute) && rawMinute >= 0 && rawMinute <= 59;
  const timeText = validHour && validMinute ? formatHourMinute(rawHour, rawMinute) : "incomplete time";
  const minuteText = validMinute ? `:${pad2(rawMinute)}` : "incomplete minute";
  const missedPolicy = asString(r.missed_policy as JSONValue);
  const maxCatchUp = asNumber(r.max_catch_up as JSONValue);
  const paused = asBool(r.paused as JSONValue) ?? false;
  const scheduleRev = asNumber(r.revision as JSONValue);

  let timing = "";
  if (cadence === "hourly") {
    const unit = validInterval === 1 ? "hour" : `${validInterval ?? "?"} hours`;
    timing = `Hourly (every ${unit} at ${minuteText} ${tz})`;
  } else if (cadence === "daily") {
    const unit = validInterval === 1 ? "day" : `${validInterval ?? "?"} days`;
    timing = `Daily (every ${unit} at ${timeText} ${tz})`;
  } else if (cadence === "weekly") {
    const unit = validInterval === 1 ? "week" : `${validInterval ?? "?"} weeks`;
    const days = (asArray(r.weekdays as JSONValue) ?? [])
      .map((d) => asNumber(d))
      .filter((d): d is number => d !== undefined && Number.isInteger(d) && d >= 1 && d <= 7)
      .map((d) => ISO_WEEKDAYS.find((w) => w.value === d)?.short ?? String(d))
      .join(", ");
    timing = `Weekly (every ${unit}${days ? ` on ${days}` : ""} at ${timeText} ${tz})`;
  } else if (cadence === "monthly") {
    const unit = validInterval === 1 ? "month" : `${validInterval ?? "?"} months`;
    const day = asNumber(r.month_day as JSONValue);
    timing = `Monthly (every ${unit}${day ? ` on day ${day}` : ""} at ${timeText} ${tz})`;
  } else {
    timing = `${cadence} (${tz})`;
  }

  const extras: string[] = [];
  if (missedPolicy === "catch-up" && maxCatchUp) {
    extras.push(`catch-up max ${maxCatchUp}`);
  } else if (missedPolicy === "skip") {
    extras.push("skip missed");
  } else if (missedPolicy) {
    extras.push(missedPolicy);
  }
  if (paused) extras.push("paused");
  if (scheduleRev !== undefined && scheduleRev > 0) extras.push(`schedule rev ${scheduleRev}`);

  return extras.length > 0 ? `${timing} · ${extras.join(" · ")}` : timing;
}
