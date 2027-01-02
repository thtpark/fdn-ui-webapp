import { asNumber, asObject, asString, type JSONObject, type JSONValue } from "./types.js";

export function observationTime(value: JSONValue | undefined): number | undefined {
  const at = asNumber(value);
  return at && Number.isSafeInteger(at) && at > 0 && at <= 8_640_000_000_000 ? at : undefined;
}

export function count(value: JSONValue | undefined): number | undefined {
  const n = asNumber(value);
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

export function freshness(d: JSONObject): "fresh" | "stale" | "unknown" {
  if (d.stale === true || d.freshness === "stale") return "stale";
  if (d.stale === false || d.freshness === "fresh") return "fresh";
  return "unknown";
}

type Notice = { title: string; guidance: string; detail?: string };

// A read cannot infer either progress or permission from a heartbeat, phase,
// number of pending reports, or a historical incident.
export function agentNotice(d: JSONObject, saved: boolean): Notice | undefined {
  if (saved) return {
    title: "Saved observation",
    guidance: "Reload to confirm current work and any restrictions before intervening.",
  };
  if (d.state === "inactive") return {
    title: "Inactive identity",
    guidance: "Confirm the current assignment and identity with an authorized operator.",
  };
  if (d.state === "offline" || d.reason === "heartbeat-missing") return {
    title: "Agent offline",
    guidance: "Check the worker service and connection. Verify any in-flight work before retrying.",
  };
  if (freshness(d) !== "fresh" || d.reason === "health-stale" || d.reason === "health-unobserved") return {
    title: "Current work status unavailable",
    guidance: "Reload after the worker sends a fresh report. A heartbeat alone cannot confirm progress.",
  };
  if ((d.authoritative_mode ?? d.mode) === "manual" || d.reason === "founder-paused") return {
    title: "Automation paused",
    guidance: "Only the Founder can resume automation. Review the reason for the pause first.",
  };
  if (d.state !== "blocked") return undefined;
  const health = asObject(d.health);
  const blocker = asString(health?.blocker);
  const reason = asString(d.reason) || blocker;
  const detail = asString(d.next_action)?.trim();
  // Never turn an unresolved invocation into retry instructions.
  if ([reason, blocker].some((code) => code === "invocation-uncertain" || code === "unreconciled-claim")) return {
    title: "Work outcome uncertain",
    guidance: "Verify that the original process stopped and check its effects with an authorized operator. Do not repeat the work.",
  };
  // A stalled controller can still have an undelivered report or invalid reply.
  // Keep the server's repeat count and class intact without parsing its prose.
  const stalled = reason === "controller-stalled";
  if (reason === "report-pending" || blocker === "report-pending" || (stalled && (count(health?.pending_reports) ?? 0) > 0)) return {
    title: stalled ? "Controller stalled" : "Report awaiting delivery",
    guidance: "Confirm delivery of the retained report. Do not run the work again.",
    detail: stalled ? detail : undefined,
  };
  if (reason === "provider-reply-invalid" || blocker === "provider-reply-invalid") return {
    title: stalled ? "Controller stalled" : "Reply could not be applied",
    guidance: "Inspect the invalid reply and any effects before an authorized review. A fresh review may use credits.",
    detail: stalled ? detail : undefined,
  };
  switch (reason) {
    case "controller-stalled":
      return {
        title: "Controller stalled",
        guidance: "Repeated attempts produced no useful completion. Check the last result before considering recovery.",
        detail,
      };
    case "controller-error":
      return {
        title: "Controller error",
        guidance: "Inspect the failed step and any pending reports. Check for a later completion before considering recovery.",
        detail,
      };
    case "work-stalled":
      return {
        title: "Eligible work is waiting",
        guidance: "Check the worker’s active operation and prerequisites before assigning more work.",
        detail,
      };
    case "work-progress-stale":
      return {
        title: "Work progress overdue",
        guidance: "Check the active work and last completion. A live heartbeat alone cannot establish progress.",
        detail,
      };
    default:
      return { title: "Work blocked", guidance: detail || "Inspect the current blocker before taking action." };
  }
}

export function taskNotice(task: JSONObject): Notice | undefined {
  if (task.status !== "paused" || task.archived_at || task.active_run) return undefined;
  if (task.unsafe_retry === true) return {
    title: "Reconciliation required",
    guidance: "This task may already have changed external state. Check the interrupted run and its effects before another attempt. The agent can still handle other eligible work.",
  };
  if (asObject(task.waiting)?.kind === "retry") return {
    title: "Awaiting retry",
    guidance: "Check this task’s latest run, retry policy and approvals. A retry time alone does not authorize another attempt.",
  };
}
