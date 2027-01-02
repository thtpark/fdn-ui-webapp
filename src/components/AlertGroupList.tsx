import React from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  LifeBuoy,
  ShieldAlert,
} from "lucide-react";
import type {
  AlertGroupItem,
  AlertGroupingSummary,
  AlertProtectedAction,
  AlertSeverity,
} from "@shared/alertGrouping";
import { formatAlertCauseLabel } from "@shared/alertGrouping";
import type { StateBadgeTone } from "@shared/founderDevice";
import { formatTimestamp, StateBadge } from "./Common";

export interface AlertGroupListProps {
  summary: AlertGroupingSummary;
  showAlerts: boolean;
  onToggleSection: () => void;
  selectedGroupId: string | null;
  expandedGroupIds: ReadonlySet<string>;
  onSelectAndToggleGroup: (groupId: string) => void;
  resolveEntityLabel: (id: string) => string;
  onOpenHumanHelp: (action: AlertProtectedAction, agentName: string) => void;
  onInspectAgent?: (agentId: string) => void;
  onOpenTask?: (taskId: string) => void;
  onOpenProject?: (projectId: string) => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
}

function severityTone(severity: AlertSeverity): StateBadgeTone {
  switch (severity) {
    case "critical":
      return "red";
    case "warning":
      return "orange";
    default:
      return "neutral";
  }
}

function actionableStateTone(state: AlertGroupItem["actionableState"]): StateBadgeTone {
  switch (state) {
    case "protected-handoff":
      return "red";
    case "action-required":
      return "orange";
    case "resolved":
      return "accent";
    default:
      return "blue";
  }
}

function actionableStateLabel(state: AlertGroupItem["actionableState"]): string {
  switch (state) {
    case "protected-handoff":
      return "Protected handoff";
    case "action-required":
      return "Action required";
    case "resolved":
      return "Resolved";
    default:
      return "Active";
  }
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export const AlertGroupList: React.FC<AlertGroupListProps> = ({
  summary,
  showAlerts,
  onToggleSection,
  selectedGroupId,
  expandedGroupIds,
  onSelectAndToggleGroup,
  resolveEntityLabel,
  onOpenHumanHelp,
  onInspectAgent,
  onOpenTask,
  onOpenProject,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
}) => {
  if (summary.totalGroups === 0 && !hasMore) {
    return null;
  }

  return (
    <section
      className="alert-groups-panel"
      aria-label="Agent alerts and handoffs"
      data-testid="agent-alerts-section"
    >
      <button
        type="button"
        className="list-row alert-groups-header"
        aria-expanded={showAlerts}
        aria-controls="agent-alerts-list"
        onClick={onToggleSection}
      >
        <div className="row-between" style={{ width: "100%", gap: 6 }}>
          <span className="row" style={{ fontWeight: 600, fontSize: 12.5, gap: 6 }}>
            {showAlerts ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <AlertTriangle size={14} />
            Agent alerts &amp; handoffs
          </span>
          <span
            className="badge badge-neutral"
            data-testid="alerts-group-count"
            title="Distinct grouped alert rows"
          >
            {pluralize(summary.totalGroups, "group")}
          </span>
        </div>
        <div className="row wrap alert-counts-row" style={{ gap: 4, marginTop: 4 }}>
          <span
            className={`badge ${summary.unreadItems > 0 ? "badge-orange" : "badge-neutral"}`}
            data-testid="alerts-unread-items-count"
            title="Unread source alert items across all loaded pages"
          >
            {pluralize(summary.unreadItems, "unread item")}
          </span>
          <span
            className="badge badge-neutral"
            data-testid="alerts-unread-groups-count"
            title="Alert groups containing at least one unread item"
          >
            {pluralize(summary.unreadGroups, "unread group")}
          </span>
        </div>
      </button>

      {showAlerts && (
        <div
          id="agent-alerts-list"
          role="list"
          aria-label="Grouped agent alerts"
          className="alert-groups-list"
        >
          {summary.groups.length === 0 && (
            <div
              className="small muted"
              data-testid="alerts-empty-page"
              style={{ padding: "6px 8px" }}
            >
              No alerts in the loaded inbox pages yet. Load older inbox pages to check for alerts
              or handoffs.
            </div>
          )}
          {summary.groups.map((group) => {
            const isExpanded = expandedGroupIds.has(group.groupId);
            const isSelected = selectedGroupId === group.groupId;
            const agentName = group.affectedAgentId
              ? resolveEntityLabel(group.affectedAgentId)
              : "Foundation";
            const causeLabel = formatAlertCauseLabel(group.cause);
            const headingId = `alert-group-heading-${group.groupId}`;
            const detailsId = `alert-group-details-${group.groupId}`;
            const sameTimestamp = group.firstSeenAt === group.lastSeenAt;

            return (
              <div
                key={group.groupId}
                role="listitem"
                data-testid={`alert-group-row-${group.groupId}`}
                data-selected={isSelected ? "true" : "false"}
                className={`card alert-group-card ${isSelected ? "selected" : ""} ${
                  group.isProtectedHandoff
                    ? "protected"
                    : group.severity === "critical"
                      ? "critical"
                      : group.actionableState === "resolved"
                        ? "resolved"
                        : ""
                }`}
              >
                <button
                  type="button"
                  id={headingId}
                  className="alert-group-toggle"
                  aria-expanded={isExpanded}
                  aria-controls={detailsId}
                  aria-current={isSelected ? "true" : undefined}
                  onClick={() => onSelectAndToggleGroup(group.groupId)}
                >
                  <div className="row-between" style={{ width: "100%", gap: 6, alignItems: "flex-start" }}>
                    <span className="row" style={{ gap: 5, minWidth: 0, textAlign: "left" }}>
                      {isExpanded ? (
                        <ChevronDown size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                      ) : (
                        <ChevronRight size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                      )}
                      {group.isProtectedHandoff && (
                        <ShieldAlert size={13} style={{ flexShrink: 0, color: "var(--red)", marginTop: 2 }} />
                      )}
                      <span style={{ minWidth: 0 }}>
                        <strong className="small" style={{ display: "block" }}>
                          {agentName}: {causeLabel}
                        </strong>
                        {group.taskId && (
                          <span className="small muted" style={{ display: "block" }}>
                            Task: {resolveEntityLabel(group.taskId)}
                          </span>
                        )}
                      </span>
                    </span>
                    <span
                      className="badge badge-accent alert-occurrence-badge"
                      aria-label={`${group.occurrenceCount} ${group.occurrenceCount === 1 ? "occurrence" : "occurrences"}`}
                      data-testid={`alert-occurrence-count-${group.groupId}`}
                    >
                      ×{group.occurrenceCount}
                    </span>
                  </div>

                  <div className="row wrap" style={{ gap: 4, marginTop: 6 }}>
                    <StateBadge text={group.severity} tone={severityTone(group.severity)} />
                    <StateBadge
                      text={actionableStateLabel(group.actionableState)}
                      tone={actionableStateTone(group.actionableState)}
                    />
                    {group.isUnread && (
                      <span
                        className="badge badge-orange"
                        data-testid={`alert-unread-badge-${group.groupId}`}
                      >
                        {group.unreadItemCount > 1 ? `${group.unreadItemCount} unread` : "Unread"}
                      </span>
                    )}
                  </div>

                  <div className="alert-timestamps small muted">
                    <Clock size={11} style={{ flexShrink: 0 }} />
                    {sameTimestamp ? (
                      <span>{formatTimestamp(group.firstSeenAt, "Observed")}</span>
                    ) : (
                      <span>
                        {formatTimestamp(group.firstSeenAt, "First")} ·{" "}
                        {formatTimestamp(group.lastSeenAt, "Latest")}
                      </span>
                    )}
                  </div>
                </button>

                {/* Distinct protected handoff actions stay directly keyboard-reachable */}
                {group.protectedActions.length > 0 && (
                  <div className="row wrap alert-protected-actions">
                    {group.protectedActions.map((action) => {
                      const targetName = action.agentId
                        ? resolveEntityLabel(action.agentId)
                        : agentName;
                      const label = action.provider
                        ? `Help ${targetName} (${action.provider})`
                        : `Help ${targetName}`;
                      return (
                        <button
                          key={action.messageId}
                          type="button"
                          className="btn btn-sm"
                          data-testid={`alert-action-${action.messageId}`}
                          onClick={() => onOpenHumanHelp(action, targetName)}
                        >
                          <LifeBuoy size={12} /> {label}
                        </button>
                      );
                    })}
                  </div>
                )}

                {isExpanded && (
                  <div
                    id={detailsId}
                    role="region"
                    aria-labelledby={headingId}
                    className="alert-group-details"
                    data-testid={`alert-group-details-${group.groupId}`}
                  >
                    {group.latestBody && (
                      <div className="small alert-detail-body">{group.latestBody}</div>
                    )}

                    <dl className="alert-meta-list small">
                      <div>
                        <dt className="muted">Occurrences</dt>
                        <dd>
                          {group.occurrenceCount} (
                          {pluralize(group.unreadItemCount, "unread item")} of{" "}
                          {pluralize(group.sourceMessageIds.length, "source item")})
                        </dd>
                      </div>
                      <div>
                        <dt className="muted">First seen</dt>
                        <dd>{formatTimestamp(group.firstSeenAt)}</dd>
                      </div>
                      <div>
                        <dt className="muted">Latest seen</dt>
                        <dd>{formatTimestamp(group.lastSeenAt)}</dd>
                      </div>
                      <div>
                        <dt className="muted">State</dt>
                        <dd>
                          {actionableStateLabel(group.actionableState)} · {group.state}
                        </dd>
                      </div>
                      {group.isLegacyUngrouped && (
                        <div>
                          <dt className="muted">Compatibility</dt>
                          <dd>Grouped from legacy ungrouped alert records (5m window)</dd>
                        </div>
                      )}
                    </dl>

                    {group.protectedActions.length > 0 && (
                      <div className="alert-protected-details">
                        {group.protectedActions.map((action) => (
                          <div key={action.messageId} className="small alert-protected-notice">
                            <div className="row-between wrap" style={{ gap: 4 }}>
                              <span className="mono">{action.messageId}</span>
                              {action.expired ? (
                                <StateBadge text="Expired" tone="red" />
                              ) : (
                                action.expiresAt && (
                                  <span className="muted">
                                    {formatTimestamp(action.expiresAt, "Expires")}
                                  </span>
                                )
                              )}
                            </div>
                            {(action.mode || action.purpose || action.screenId) && (
                              <div className="muted">
                                {[action.mode, action.purpose, action.screenId]
                                  .filter(Boolean)
                                  .join(" · ")}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {group.details.length > 0 && (
                      <div className="alert-occurrences-block">
                        <div className="small muted" style={{ fontWeight: 600, marginBottom: 4 }}>
                          Authorized occurrence details
                          {group.occurrenceCount > group.details.length
                            ? ` (showing ${group.details.length} of ${group.occurrenceCount})`
                            : ""}
                        </div>
                        <ul className="alert-occurrences-list">
                          {group.details.map((occ, idx) => (
                            <li key={`${occ.eventId || idx}-${occ.observedAt}`} className="small">
                              <span className="muted">{formatTimestamp(occ.observedAt)}</span>
                              {occ.incidentId && (
                                <>
                                  {" "}
                                  <span className="mono">{occ.incidentId}</span>
                                </>
                              )}
                              {occ.summary && <> — {occ.summary}</>}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {(group.affectedAgentId || group.taskId || group.projectId) && (
                      <div className="row wrap" style={{ gap: 6, marginTop: 6 }}>
                        {group.affectedAgentId && onInspectAgent && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onInspectAgent(group.affectedAgentId)}
                          >
                            <ExternalLink size={11} /> Inspect {agentName}
                          </button>
                        )}
                        {group.taskId && onOpenTask && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onOpenTask(group.taskId!)}
                          >
                            <ExternalLink size={11} /> Open task
                          </button>
                        )}
                        {group.projectId && onOpenProject && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onOpenProject(group.projectId!)}
                          >
                            <ExternalLink size={11} /> Open project
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {hasMore && onLoadMore && (
            <button
              type="button"
              className="btn btn-sm"
              style={{ width: "100%", marginTop: 4 }}
              disabled={loadingMore}
              onClick={onLoadMore}
              data-testid="alerts-load-more"
            >
              {loadingMore ? "Loading more alerts..." : "Load more alerts"}
            </button>
          )}
        </div>
      )}
    </section>
  );
};
