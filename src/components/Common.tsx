import React, { useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Clock, PauseCircle, PlayCircle } from "lucide-react";
import type { JSONValue, ResourceState } from "@shared/types";
import type { StateBadgeTone } from "@shared/founderDevice";

const REDACTED_KEYS = new Set(["private_key", "password", "token", "cookie", "authorization"]);

export function formatBytes(bytes: number | undefined | null): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes)) return "Not reported";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

export function formatTimestamp(seconds: number | undefined | null, label = ""): string {
  if (!seconds || seconds <= 0) {
    return label ? `${label}: Time not recorded` : "Time not recorded";
  }
  const d = new Date(seconds * 1000);
  const formatted = d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return label ? `${label}: ${formatted}` : formatted;
}

export function formatRelative(seconds: number | undefined | null): string {
  if (!seconds || seconds <= 0) return "No timestamp";
  const diff = Math.floor(Date.now() / 1000) - seconds;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

export const StateBadge: React.FC<{ text: string; tone?: StateBadgeTone }> = ({ text, tone }) => {
  const lower = text.toLowerCase();
  let cls = "badge badge-neutral";
  let icon: React.ReactNode = null;

  if (tone) {
    cls = `badge badge-${tone}`;
    if (tone === "accent") {
      icon = lower === "manual" ? <PauseCircle size={12} /> : <CheckCircle2 size={12} />;
    } else if (tone === "blue") {
      icon =
        lower === "completed" || lower === "awaiting verification" || lower === "provisioned" ? (
          <Clock size={12} />
        ) : (
          <PlayCircle size={12} />
        );
    } else if (tone === "orange") {
      icon =
        lower === "paused" ? (
          <PauseCircle size={12} />
        ) : lower === "pending" || lower === "restore-pending" ? (
          <Clock size={12} />
        ) : (
          <AlertTriangle size={12} />
        );
    } else if (tone === "red") {
      icon = <AlertTriangle size={12} />;
    }
  } else if (["manual", "active", "done", "accepted", "handled", "healthy", "fresh", "ready"].includes(lower)) {
    cls = "badge badge-accent";
    icon =
      lower === "manual" ? (
        <PauseCircle size={12} />
      ) : (
        <CheckCircle2 size={12} />
      );
  } else if (["completed", "ai", "in-progress", "awaiting verification", "submitted", "provisioned"].includes(lower)) {
    cls = "badge badge-blue";
    icon =
      lower === "completed" || lower === "awaiting verification" || lower === "provisioned" ? (
        <Clock size={12} />
      ) : (
        <PlayCircle size={12} />
      );
  } else if (
    [
      "pending",
      "restore-pending",
      "paused",
      "blocked",
      "deferred",
      "uncertain",
      "sending",
      "stale",
      "queued",
      "unavailable",
      "unsupported",
      "chat unsupported",
      "rework",
    ].includes(lower) || lower.startsWith("rework")
  ) {
    cls = "badge badge-orange";
    icon =
      lower === "paused" ? (
        <PauseCircle size={12} />
      ) : lower === "pending" || lower === "restore-pending" ? (
        <Clock size={12} />
      ) : (
        <AlertTriangle size={12} />
      );
  } else if (["failed", "rejected", "banned", "cancelled", "denied", "offline", "revoked"].includes(lower)) {
    cls = "badge badge-red";
    icon = <AlertTriangle size={12} />;
  }

  return (
    <span className={cls}>
      {icon}
      {text}
    </span>
  );
};

export const ErrorNotice: React.FC<{ message: string }> = ({ message }) => (
  <div className="error-notice" role="alert">
    <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
    <span>{message}</span>
  </div>
);

export const EntityTimestamp: React.FC<{ seconds?: number | null; label?: string }> = ({
  seconds,
  label = "",
}) => (
  <span
    className="small muted"
    title={seconds && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined}
  >
    {formatTimestamp(seconds, label)}
  </span>
);

const JSONTree: React.FC<{ value: JSONValue; depth?: number }> = ({ value, depth = 0 }) => {
  if (value === null) return <span className="muted">Not supplied</span>;
  if (typeof value !== "object") {
    return <span className="mono small">{typeof value === "boolean" ? (value ? "Yes" : "No") : String(value)}</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="muted small">Empty collection</span>;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingLeft: depth > 0 ? 12 : 0 }}>
        {value.map((item, idx) => (
          <div key={idx} style={{ borderLeft: "2px solid var(--border)", paddingLeft: 8 }}>
            <div className="small muted">Item {idx + 1}</div>
            <JSONTree value={item} depth={depth + 1} />
          </div>
        ))}
      </div>
    );
  }
  const keys = Object.keys(value).sort();
  if (keys.length === 0) return <span className="muted small">Empty object</span>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingLeft: depth > 0 ? 12 : 0 }}>
      {keys.map((k) => {
        const child = value[k];
        if (REDACTED_KEYS.has(k.toLowerCase())) {
          return (
            <div key={k} className="row-between">
              <span className="small muted">{k}</span>
              <span className="small muted">Protected value is not displayed</span>
            </div>
          );
        }
        return (
          <div key={k}>
            <div className="small muted">{k.replace(/_/g, " ")}</div>
            <JSONTree value={child} depth={depth + 1} />
          </div>
        );
      })}
    </div>
  );
};

export const JSONInspector: React.FC<{
  value: JSONValue;
  title?: string;
  defaultOpen?: boolean;
}> = ({ value, title = "Technical details", defaultOpen = false }) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 12px" }}>
      <button
        type="button"
        className="row"
        style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontWeight: 600, fontSize: 13 }}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        {title}
      </button>
      {open && (
        <div style={{ marginTop: 10 }}>
          <JSONTree value={value} />
        </div>
      )}
    </div>
  );
};

export const ResourceContent: React.FC<{
  state: ResourceState;
  children: (value: JSONValue) => React.ReactNode;
}> = ({ state, children }) => (
  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
    {state.failure && (
      <>
        <ErrorNotice message={state.failure} />
        {state.value !== undefined && <span className="small muted">Showing saved data.</span>}
      </>
    )}
    {state.loading && state.value === undefined && <span className="small muted">Loading...</span>}
    {state.warnings.map((w, idx) => (
      <div key={idx} className="small" style={{ color: "var(--orange)" }}>
        {w}
      </div>
    ))}
    {state.value !== undefined ? children(state.value) : !state.loading && !state.failure ? <span className="small muted">Not loaded</span> : null}
  </div>
);
