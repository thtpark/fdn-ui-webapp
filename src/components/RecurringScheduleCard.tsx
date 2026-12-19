import React from "react";
import type { JSONObject, ResourceState } from "@shared/types";
import { asObject, extractItems } from "@shared/types";
import { buildRecurringScheduleViewModel } from "@shared/recurrenceDisplay";
import { ErrorNotice, StateBadge } from "./Common";
import { EntityLinkButton } from "./EntityLink";

export interface RecurringScheduleCardProps {
  task?: JSONObject;
  recurrenceState?: ResourceState;
  occurrencesState?: ResourceState;
  manualAvailable: boolean;
  onConfigure: () => void;
  renderChildTaskLink?: (taskId: string) => React.ReactNode;
}

export const RecurringScheduleCard: React.FC<RecurringScheduleCardProps> = ({
  task,
  recurrenceState,
  occurrencesState,
  manualAvailable,
  onConfigure,
  renderChildTaskLink,
}) => {
  const recurrenceObj = asObject(recurrenceState?.value);
  const occurrencesLoaded = occurrencesState?.value !== undefined;
  const occurrencesRaw = occurrencesLoaded ? extractItems(occurrencesState?.value) : [];

  const vm = buildRecurringScheduleViewModel({
    task,
    recurrence: recurrenceObj,
    occurrences: occurrencesRaw,
  });

  if (!vm.visible) return null;

  const recurrenceLoadingOnly = recurrenceState?.loading === true && !vm.recurrenceLoaded;
  const occurrencesLoadingOnly = occurrencesState?.loading === true && !occurrencesLoaded;

  const renderChildLink =
    renderChildTaskLink ??
    ((taskId: string) => <EntityLinkButton reference={{ kind: "task", id: taskId }} />);

  return (
    <div className="card" data-testid="recurring-schedule-card">
      <div className="card-title">
        <div className="row wrap">
          <span>Recurring schedule</span>
          {vm.paused && <StateBadge text="paused" />}
          {vm.reconcileRequired && <span className="badge badge-orange">Reconcile required</span>}
        </div>
        <button
          type="button"
          className="btn btn-sm"
          disabled={!manualAvailable}
          onClick={onConfigure}
        >
          Configure schedule
        </button>
      </div>

      {recurrenceState?.failure && (
        <div style={{ marginBottom: 10 }}>
          <ErrorNotice message={recurrenceState.failure} />
        </div>
      )}

      {recurrenceLoadingOnly && !vm.hasRule ? (
        <div className="small muted">Loading recurring schedule...</div>
      ) : !vm.recurrenceLoaded && !vm.hasRule ? (
        !recurrenceState?.failure && (
          <div className="small muted">Recurring schedule not loaded.</div>
        )
      ) : vm.hasRule ? (
        <div className="row wrap small muted" style={{ gap: "6px 16px" }}>
          {vm.ruleFields.map((field) => (
            <span key={field.label}>
              {field.label}:{" "}
              {field.recorded ? (
                <strong>{field.value}</strong>
              ) : (
                <span className="muted">{field.value}</span>
              )}
            </span>
          ))}
          <span>
            Generated:{" "}
            {vm.totalGenerated !== undefined ? (
              <strong>{vm.totalGeneratedText}</strong>
            ) : (
              <span className="muted">
                {recurrenceLoadingOnly ? "Loading..." : vm.totalGeneratedText}
              </span>
            )}
          </span>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="row wrap small muted" style={{ gap: "6px 16px" }}>
            <span>{vm.absentRuleMessage}</span>
            <span>
              Generated:{" "}
              {vm.totalGenerated !== undefined ? (
                <strong>{vm.totalGeneratedText}</strong>
              ) : (
                <span className="muted">{vm.totalGeneratedText}</span>
              )}
            </span>
          </div>
          {vm.blockedReason && <div className="small muted">{vm.blockedReason}</div>}
        </div>
      )}

      {occurrencesState?.failure && (
        <div style={{ marginTop: 10 }}>
          <ErrorNotice message={occurrencesState.failure} />
        </div>
      )}

      {occurrencesLoadingOnly ? (
        <div className="small muted" style={{ marginTop: 10 }}>
          Loading occurrence history...
        </div>
      ) : !occurrencesLoaded ? (
        !occurrencesState?.failure && (
          <div className="small muted" style={{ marginTop: 10 }}>
            Occurrence history not loaded.
          </div>
        )
      ) : vm.occurrences.length === 0 ? (
        <div className="small muted" style={{ marginTop: 10 }}>
          No occurrences recorded yet.
        </div>
      ) : (
        <div style={{ overflowX: "auto", marginTop: 10 }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Period</th>
                <th>Status</th>
                <th>Lag</th>
                {vm.hasChildTaskLinks && <th>Child task</th>}
              </tr>
            </thead>
            <tbody>
              {vm.occurrences.map((occ) => (
                <tr key={occ.key}>
                  <td className={occ.periodKey ? "mono" : "small muted"}>{occ.periodText}</td>
                  <td>
                    {occ.statusRecorded && occ.status ? (
                      <StateBadge text={occ.status} />
                    ) : (
                      <span className="small muted">Not recorded</span>
                    )}
                  </td>
                  <td className="small muted">{occ.lagText}</td>
                  {vm.hasChildTaskLinks && (
                    <td>
                      {occ.childTaskId ? (
                        renderChildLink(occ.childTaskId)
                      ) : (
                        <span className="small muted">—</span>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
