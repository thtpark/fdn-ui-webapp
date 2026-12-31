import { asObject, type JSONValue } from "./types.js";

export type HistoryEntry = {
  version: string;
  status: string;
  summary: string;
  migrations?: string[];
};

export function historyVersion(raw?: string): string {
  if (raw === undefined || raw === "") return "";
  const match = typeof raw === "string" && raw.length <= 64
    ? /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-dev)?$/.exec(raw)
    : null;
  if (!match) throw new Error("Enter a Foundation version such as 0.3.96.");
  return match[1];
}

// Read the complete catalog once. Clients can compare arbitrary ranges without
// server round trips, including versions that never had a separate release.
export function historyEntries(value?: JSONValue): HistoryEntry[] {
  const report = asObject(value);
  if (report?.from !== "" || !Array.isArray(report.entries) || !report.entries.length) {
    throw new Error("Missing version history.");
  }
  let previous = "";
  const entries = report.entries.map((raw) => {
    const item = asObject(raw);
    if (!item || typeof item.version !== "string" || !item.version ||
        historyVersion(item.version) !== item.version ||
        item.version.localeCompare(previous, "en", { numeric: true }) <= 0 ||
        typeof item.summary !== "string" || !item.summary ||
        typeof item.status !== "string" || !item.status ||
        (item.migrations !== undefined && (!Array.isArray(item.migrations) ||
          !item.migrations.every((line) => typeof line === "string")))) {
      throw new Error("Invalid version history.");
    }
    previous = item.version;
    return item as HistoryEntry;
  });
  if (previous !== report.to) throw new Error("Incomplete version history.");
  return entries;
}

export function historyRange(entries: HistoryEntry[], after: string, through: string): HistoryEntry[] {
  const position = (version: string) => {
    const index = entries.findIndex((entry) => entry.version === version);
    if (index < 0) throw new Error("Unknown version.");
    return index + 1;
  };
  const start = after ? position(after) : 0;
  const end = through ? position(through) : entries.length;
  if (end < start) throw new Error("Choose an ending version after the starting version.");
  return entries.slice(start, end);
}
