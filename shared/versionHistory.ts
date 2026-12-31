import { asObject, type JSONValue, type ReadQuery } from "./types.js";

export type HistoryEntry = {
  version: string;
  status: string;
  summary: string;
  migrations?: string[];
};

export type HistoryPage = {
  from: string;
  to: string;
  latest: string;
  earliest: string;
  summary: string;
  total: number;
  view: HistoryView;
  entries: HistoryEntry[];
  partial: boolean;
  next_cursor?: string;
};

export const historyViews = { releases: "Releases", overview: "Overview", impact: "Upgrade impact" };
export type HistoryView = keyof typeof historyViews;

export function historyVersion(raw?: string): string {
  if (raw === undefined || raw === "") return "";
  const match = typeof raw === "string" && raw.length <= 64
    ? /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-dev)?$/.exec(raw)
    : null;
  if (!match) throw new Error("Enter a Foundation version such as 0.3.96.");
  return match[1];
}

export function historyPrefix(raw?: string): string {
  if (raw === undefined || raw === "") return "";
  if (typeof raw !== "string" || raw.length > 64 || !/^v?\d+(?:\.\d+)?(?:\.\d*)?$/.test(raw)) {
    throw new Error("Enter a version prefix such as 0.3.");
  }
  return raw.replace(/^v/, "");
}

function validCursor(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && /^h1\.[A-Za-z0-9._~-]+$/.test(value);
}

export function historyArguments(q: ReadQuery): string[] {
  const limit = q.limit ?? 50;
  const view = q.view ?? "releases";
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
      typeof view !== "string" || !Object.hasOwn(historyViews, view) ||
      (q.cursor !== undefined && q.cursor !== "" && !validCursor(q.cursor))) {
    throw new Error("Invalid history page request.");
  }
  const from = historyVersion(q.start);
  const to = historyVersion(q.end);
  if (from && to && compareVersions(from, to) > 0) {
    throw new Error("Choose an ending version after the starting version.");
  }
  const search = historyPrefix(q.search);
  if (search && view !== "releases") throw new Error("Search by prefix in Releases.");
  const args = q.kind === "serverHistory" ? ["history", "--server"] : ["history"];
  if (from) args.push("--from", from);
  if (to) args.push("--to", to);
  args.push("--view", view, "--limit", String(limit));
  if (q.cursor) args.push("--cursor", q.cursor);
  if (search) args.push("--search", search);
  return args;
}

function compareVersions(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

function version(value?: JSONValue): string {
  if (typeof value !== "string" || !value || historyVersion(value) !== value) {
    throw new Error("Invalid version in the history response.");
  }
  return value;
}

// Only accept a bounded page for this exact range and perspective. In
// particular, a legacy unbounded catalog cannot masquerade as the first page.
export function historyPage(value: JSONValue | undefined, q: ReadQuery): HistoryPage {
  const r = asObject(value);
  const from = historyVersion(q.start);
  const to = historyVersion(q.end);
  const view = q.view ?? "releases";
  const prefix = historyPrefix(q.search);
  if (!r || r.view !== view || r.from !== from || r.to !== (to || r.latest) ||
      typeof r.summary !== "string" || !Array.isArray(r.entries) || r.entries.length > (q.limit ?? 50) ||
      typeof r.total !== "number" || !Number.isSafeInteger(r.total) || r.total < r.entries.length ||
      typeof r.partial !== "boolean" ||
      (r.next_cursor !== undefined && r.next_cursor !== "" &&
        (!validCursor(r.next_cursor) || !r.entries.length || r.next_cursor === q.cursor))) {
    throw new Error("Invalid version history page.");
  }
  const latest = version(r.latest);
  const earliest = version(r.earliest);
  const end = version(r.to);
  if (compareVersions(earliest, end) > 0 || compareVersions(end, latest) > 0) {
    throw new Error("Invalid version history range.");
  }
  let previous = "";
  const entries = r.entries.map((raw) => {
    const item = asObject(raw);
    const v = version(item?.version);
    if (!item || !v.startsWith(prefix) || compareVersions(v, earliest) < 0 ||
        (previous && compareVersions(previous, v) <= 0) ||
        (from && compareVersions(from, v) >= 0) || compareVersions(v, end) > 0 ||
        typeof item.summary !== "string" || !item.summary ||
        typeof item.status !== "string" || !item.status ||
        (item.migrations !== undefined && (!Array.isArray(item.migrations) ||
          !item.migrations.every((line) => typeof line === "string")))) {
      throw new Error("Invalid version history.");
    }
    previous = v;
    return { version: v, status: item.status, summary: item.summary,
      ...(Array.isArray(item.migrations) ? { migrations: item.migrations as string[] } : {}) };
  });
  return { from, to: end, earliest, latest, view, entries, summary: r.summary, total: r.total,
    partial: !!r.partial, ...(r.next_cursor ? { next_cursor: r.next_cursor } : {}) };
}
