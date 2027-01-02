import React from "react";
import { asObject, asString, type JSONObject } from "@shared/types";
import { agentNotice, count, observationTime, taskNotice } from "@shared/controllerReliability";
import { EntityTimestamp } from "./Common";

const Notice: React.FC<{ title: string; guidance: string; detail?: string; children?: React.ReactNode }> = ({
  title, guidance, detail, children,
}) => (
  <section
    role="status"
    aria-label={title}
    style={{ borderLeft: "3px solid var(--orange)", paddingLeft: 12, overflowWrap: "anywhere" }}
  >
    <strong>{title}</strong>
    <p className="small" style={{ margin: "4px 0" }}>{guidance}</p>
    {detail && <div className="small muted">{detail}</div>}
    {children}
  </section>
);

export const ControllerHealth: React.FC<{ diagnostics: JSONObject; saved: boolean }> = ({ diagnostics: d, saved }) => {
  const notice = agentNotice(d, saved);
  const health = asObject(d.health);
  const incident = asObject(d.incident);
  const since = incident?.state === "active" && !incident.resolved_at && observationTime(incident.since);
  const blocker = asString(health?.blocker);
  return (
    <>
      {notice && <Notice {...notice} />}
      {health && (
        <div className="row wrap small muted">
          <span>Phase <strong>{asString(health.phase) || "Unknown"}</strong></span>
          {blocker && blocker !== d.reason && <span>Blocker <strong>{blocker}</strong></span>}
          <span>Pending reports <strong>{count(health.pending_reports) ?? "Unknown"}</strong></span>
          <EntityTimestamp seconds={observationTime(health.last_action_at)} label="Last useful completion" />
        </div>
      )}
      {since && <EntityTimestamp seconds={since} label="Incident since" />}
    </>
  );
};

export const TaskRetryNotice: React.FC<{ task: JSONObject; compact?: boolean }> = ({ task, compact }) => {
  const notice = taskNotice(task);
  if (!notice) return null;
  if (compact) return <span className="small" style={{ color: "var(--orange)" }}>{notice.title}</span>;
  const since = observationTime(asObject(task.waiting)?.since);
  const next = observationTime(task.next_attempt_at);
  return (
    <Notice {...notice}>
      <div className="row wrap small muted">
        {since && <EntityTimestamp seconds={since} label="Waiting since" />}
        {task.unsafe_retry === false && next && <EntityTimestamp seconds={next} label="Earliest retry" />}
      </div>
    </Notice>
  );
};
