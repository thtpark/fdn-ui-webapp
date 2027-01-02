import React, { useEffect, useState } from "react";
import { AlertTriangle, RefreshCw, RotateCcw, ShieldAlert, Wrench } from "lucide-react";
import type { JSONObject, MutationKind } from "@shared/types";
import { asArray, asNumber, asObject, asString } from "@shared/types";
import { snapshotBindingKey, useApp } from "../state/AppContext";
import { AgentRecovery } from "../components/AgentRecovery";
import { EntityTimestamp, ErrorNotice, JSONInspector, ResourceContent, StateBadge } from "../components/Common";

export const AgentDiagnosticsView: React.FC = () => {
  const {
    agents,
    diagnosticsAgentId,
    setDiagnosticsAgentId,
    getResource,
    loadResource,
    executeMutation,
    writing,
    isFounder,
    snapshot,
  } = useApp();

  const [pendingControl, setPendingControl] = useState<{
    kind: MutationKind;
    title: string;
    description: string;
  } | null>(null);
  const [controlReason, setControlReason] = useState("");
  const [controlConfirmed, setControlConfirmed] = useState(false);

  useEffect(() => {
    if (!diagnosticsAgentId && agents.length > 0) {
      setDiagnosticsAgentId(asString(agents[0].id) ?? "");
    }
  }, [diagnosticsAgentId, agents, setDiagnosticsAgentId]);

  const bindingKey = snapshotBindingKey(snapshot);
  const query = { kind: "diagnostics" as const, id: diagnosticsAgentId };
  const state = getResource(query);
  const selected = agents.find((a) => a.id === diagnosticsAgentId);

  useEffect(() => {
    if (diagnosticsAgentId && snapshot.connected && bindingKey) {
      void loadResource({ kind: "diagnostics", id: diagnosticsAgentId });
    }
  }, [diagnosticsAgentId, snapshot.connected, bindingKey, loadResource]);

  const submitControl = async () => {
    if (!pendingControl || !diagnosticsAgentId || !controlReason.trim() || !controlConfirmed) return;
    await executeMutation(
      {
        kind: pendingControl.kind,
        target: diagnosticsAgentId,
        body: { reason: controlReason.trim() },
      },
      { refreshQueries: [query] },
    );
    setPendingControl(null);
    setControlReason("");
    setControlConfirmed(false);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="card">
        <div className="row-between wrap">
          <div className="row">
            <strong>Per-agent diagnostics</strong>
            <select
              className="select"
              style={{ width: 220 }}
              value={diagnosticsAgentId}
              onChange={(e) => setDiagnosticsAgentId(e.target.value)}
            >
              {agents.map((a) => (
                <option key={asString(a.id)} value={asString(a.id)}>
                  {asString(a.name)} ({asString(a.mode)})
                </option>
              ))}
            </select>
          </div>
          <div className="row wrap">
            <button
              type="button"
              className="btn btn-sm"
              disabled={!diagnosticsAgentId || !snapshot.connected}
              onClick={() => void loadResource(query)}
            >
              <RefreshCw size={13} /> Reload
            </button>
            {isFounder && snapshot.connected && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={writing}
                  onClick={() =>
                    void executeMutation(
                      { kind: "diagnosticRefresh", target: diagnosticsAgentId },
                      { refreshQueries: [query] },
                    )
                  }
                >
                  Request fresh inspection
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    setPendingControl({
                      kind: "sessionRepair",
                      title: "Recover closed session fence",
                      description:
                        "Recovers an exact proven closed-session fence without force-clearing active work.",
                    })
                  }
                >
                  <Wrench size={13} /> Recover fence
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() =>
                    setPendingControl({
                      kind: "runtimeReset",
                      title: "Reset agent runtime",
                      description:
                        "Resets the responsive runtime while preserving identity, sign-in, mode, history, journals and budgets.",
                    })
                  }
                >
                  <RotateCcw size={13} /> Reset runtime
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  onClick={() =>
                    setPendingControl({
                      kind: "nativeRestart",
                      title: "Request independent native service restart",
                      description:
                        "Requests restart via the independent Foundation root maintenance receiver. Preserves state and never force-clears work.",
                    })
                  }
                >
                  <ShieldAlert size={13} /> Native restart
                </button>
              </>
            )}
          </div>
        </div>
      </div>

      {selected && isFounder && bindingKey && (
        <AgentRecovery key={bindingKey + ":" + diagnosticsAgentId} agent={selected} />
      )}

      {pendingControl && (
        <div className="card" style={{ borderColor: "var(--orange)" }}>
          <div className="row" style={{ fontWeight: 700, color: "var(--orange)", marginBottom: 6 }}>
            <AlertTriangle size={16} /> Confirm Founder Control · {pendingControl.title}
          </div>
          <p className="small muted" style={{ margin: "0 0 10px" }}>
            {pendingControl.description}
          </p>
          <div className="field-group" style={{ marginBottom: 10 }}>
            <label className="field-label">Reviewed non-secret reason (required)</label>
            <input
              className="input"
              value={controlReason}
              onChange={(e) => setControlReason(e.target.value)}
              placeholder="Explain why this recovery/reset/restart is requested..."
            />
          </div>
          <label className="row small" style={{ marginBottom: 10 }}>
            <input
              type="checkbox"
              checked={controlConfirmed}
              onChange={(e) => setControlConfirmed(e.target.checked)}
            />
            I understand queued/checking is not completion and want to dispatch this exact operation.
          </label>
          <div className="row">
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={!controlReason.trim() || !controlConfirmed || writing}
              aria-busy={writing || undefined}
              onClick={() => void submitControl()}
            >
              {writing ? "Dispatching..." : "Confirm & dispatch"}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setPendingControl(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {diagnosticsAgentId && (
        <div className="card">
          <ResourceContent state={state}>
            {(value) => {
              const obj = asObject(value);
              const health = asObject(obj?.health);
              const activeProblems =
                (asArray(obj?.active_problems) as JSONObject[]) ??
                ((asArray(health?.problems) as JSONObject[]) ?? []).filter((p) => !asNumber(p.resolved_at));
              const ops = (asArray(obj?.operations) as JSONObject[]) ?? [];
              const displayName = asString(obj?.agent_name) ?? asString(obj?.name) ?? diagnosticsAgentId;
              const freshness =
                asString(obj?.freshness) ??
                (obj?.stale === true ? "stale" : obj?.stale === false ? "fresh" : "unknown");
              const authMode = asString(obj?.authoritative_mode) ?? asString(obj?.mode) ?? "manual";
              const reasonText =
                asString(obj?.reason) ??
                (health
                  ? `Provider: ${asString(health.provider) ?? "—"} (${asString(health.authentication) ?? "unknown"}) · Phase: ${asString(health.phase) ?? "—"} · Activity: ${asString(health.activity) ?? "—"}`
                  : "");
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="row wrap">
                    <strong>{displayName}</strong>
                    <StateBadge text={asString(obj?.state) ?? "unknown"} />
                    <StateBadge text={freshness} />
                    <StateBadge text={authMode} />
                  </div>
                  {reasonText && <p className="small" style={{ margin: 0 }}>{reasonText}</p>}
                  <div className="row wrap small muted">
                    <EntityTimestamp seconds={asNumber(obj?.server_time) ?? asNumber(obj?.observed_at)} label="Server clock" />
                    <span>·</span>
                    <EntityTimestamp seconds={asNumber(obj?.target_clock_time) ?? asNumber(health?.observed_at)} label="Target clock" />
                    <span>·</span>
                    <EntityTimestamp seconds={asNumber(obj?.last_heartbeat_at) ?? asNumber(obj?.last_seen)} label="Last heartbeat" />
                    <span>· Pending replies: <strong>{asNumber(obj?.pending_replies) ?? 0}</strong></span>
                  </div>
                  {activeProblems.length > 0 && (
                    <ErrorNotice
                      message={`Active component problems: ${activeProblems.map((p) => asString(p.message) ?? "").join("; ")}`}
                    />
                  )}
                  {ops.length > 0 && (
                    <div>
                      <div className="field-label" style={{ marginBottom: 6 }}>Recent Founder Operations</div>
                      {ops.map((op) => (
                        <div key={asString(op.id)} className="row-between small" style={{ padding: "6px 0", borderBottom: "1px solid var(--border)" }}>
                          <span>
                            <strong className="mono">{asString(op.id)}</strong> · {asString(op.kind)} — {asString(op.reason)}
                          </span>
                          <StateBadge text={asString(op.state) ?? "queued"} />
                        </div>
                      ))}
                    </div>
                  )}
                  <JSONInspector value={value} title="Full diagnostics payload" />
                </div>
              );
            }}
          </ResourceContent>
        </div>
      )}
    </div>
  );
};
