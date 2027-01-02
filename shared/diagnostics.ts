import { asArray, asObject, asString, type JSONObject, type JSONValue } from "./types.js";

function fields(source: JSONObject, keys: string[]): JSONObject {
  const result: JSONObject = {};
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
      result[key] = value;
    }
  }
  return result;
}

function rows(source: JSONObject, result: JSONObject, key: string, keys: string[]) {
  const items = asArray(source[key]);
  if (items) result[key] = items.flatMap((item) => {
    const row = asObject(item);
    return row ? [fields(row, keys)] : [];
  });
}

// Only copy public observations. An agent inspecting itself may receive private
// journal identifiers. Never forward or cache those, raw replies or future blobs.
export function publicDiagnostics(value: JSONValue, agentId: string, origin: "live" | "cache" = "live"): JSONObject | null {
  const source = asObject(value);
  if (!source || !agentId) return null;
  // Legacy cache records carry the target only in their bound envelope.
  if ((origin === "live" || source.agent_id !== undefined) && asString(source.agent_id) !== agentId) return null;
  const result = fields(source, [
    "agent_id", "name", "agent_name", "mode", "authoritative_mode", "state", "reason", "next_action",
    "last_seen", "received_at", "observed_at", "stale", "freshness", "pending_replies", "oldest_reply_at",
    "server_time", "target_clock_time", "last_heartbeat_at", "preview",
  ]);
  const health = asObject(source.health);
  const problems = ["component", "code", "first_seen_at", "last_seen_at", "resolved_at"];
  if (health) {
    const report = fields(health, [
      "version", "sequence", "observed_at", "mode", "provider", "preferred_provider", "model", "provider_version",
      "authentication", "authentication_observed_at", "phase", "activity", "phase_started_at", "deadline_at",
      "last_progress_at", "step_started_at", "step_finished_at", "action_kind", "last_action_kind", "last_action_at",
      "pending_reports", "blocker", "blocked_since_at",
    ]);
    rows(health, report, "problems", problems);
    result.health = report;
  }
  const incident = asObject(source.incident);
  if (incident) result.incident = fields(incident, ["kind", "state", "since", "resolved_at", "reason"]);
  const status = asObject(source.status);
  if (status) result.status = fields(status, ["text", "source", "state", "updated_at", "observed_at", "stale"]);
  rows(source, result, "active_problems", [...problems, "message"]);
  rows(source, result, "resolved_problems", [...problems, "message"]);
  rows(source, result, "operations", ["id", "kind", "state", "reason", "created_at", "started_at", "finished_at"]);
  return result;
}
