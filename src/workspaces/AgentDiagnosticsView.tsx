import React, { useEffect, useState } from "react";
import { AlertTriangle, RefreshCw, RotateCcw, ShieldAlert, Wrench } from "lucide-react";
import type { JSONObject, MutationKind } from "@shared/types";
import { asArray, asNumber, asObject, asString } from "@shared/types";
import { publicDiagnostics } from "@shared/diagnostics";
import { count, freshness, observationTime } from "@shared/controllerReliability";
import { ControllerHealth } from "../components/ControllerReliability";
import { snapshotBindingKey, useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, JSONInspector, ResourceContent, StateBadge } from "../components/Common";

type Control = { kind: MutationKind; title: string; description: string };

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

  const [intent, setIntent] = useState<(Control & { agentId: string; binding: string }) | null>(null);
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

  useEffect(() => {
    if (diagnosticsAgentId && snapshot.connected && bindingKey) {
      void loadResource({ kind: "diagnostics", id: diagnosticsAgentId });
    }
  }, [diagnosticsAgentId, snapshot.connected, bindingKey, loadResource]);

  const canControl = isFounder && snapshot.connected && !!bindingKey &&
    agents.some((agent) => agent.id === diagnosticsAgentId);
  const pendingControl = intent && canControl && intent.agentId === diagnosticsAgentId &&
    intent.binding === bindingKey ? intent : null;

  useEffect(() => {
    setIntent(null);
    setControlReason("");
    setControlConfirmed(false);
  }, [bindingKey, diagnosticsAgentId, canControl]);

  const setPendingControl = (control: Control | null) => {
    setControlReason("");
    setControlConfirmed(false);
    setIntent(control && diagnosticsAgentId && bindingKey ? { ...control, agentId: diagnosticsAgentId, binding: bindingKey } : null);
  };

  const submitControl = async () => {
    if (!pendingControl || writing || !controlReason.trim() || !controlConfirmed) return;
    await executeMutation(
      {
        kind: pendingControl.kind,
        target: pendingControl.agentId,
        body: { reason: controlReason.trim() },
      },
      { refreshQueries: [query] },
    );
    setPendingControl(null);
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
            {canControl && (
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

      {pendingControl && (
        <div className="card" style={{ borderColor: "var(--orange)" }}>
          <div className="row" style={{ fontWeight: 700, color: "var(--orange)", marginBottom: 6 }}>
            <AlertTriangle size={16} /> Confirm Founder Control · {pendingControl.title}
          </div>
          <p className="small muted" style={{ margin: "0 0 10px" }}>
            {pendingControl.description} Target <strong>{pendingControl.agentId}</strong>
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
              const obj = publicDiagnostics(value, diagnosticsAgentId);
              if (!obj) return <ErrorNotice message="Cannot verify this agent’s diagnostics. Reload to check the selected agent." />;
              const saved = !snapshot.connected || !!state.failure || state.loading;
              const health = asObject(obj.health);
              const activeProblems =
                (asArray(obj.active_problems) as JSONObject[]) ??
                ((asArray(health?.problems) as JSONObject[]) ?? []).filter((p) => !asNumber(p.resolved_at));
              const ops = (asArray(obj.operations) as JSONObject[]) ?? [];
              const displayName = asString(obj.agent_name) ?? asString(obj.name) ?? diagnosticsAgentId;
              const reportFreshness = saved ? "saved" : freshness(obj);
              const authMode = asString(obj.authoritative_mode) ?? asString(obj.mode) ?? "Mode unknown";
              const reasonText = asString(obj.reason);
              // A saved or conflicting next action must not reappear in the inspector.
              const details = { ...obj };
              delete details.next_action;
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="row wrap">
                    <strong>{displayName}</strong>
                    <StateBadge text={asString(obj.state) ?? "unknown"} />
                    <StateBadge text={reportFreshness} />
                    <StateBadge text={authMode} />
                  </div>
                  <ControllerHealth diagnostics={obj} saved={saved} />
                  {reasonText && <p className="small" style={{ margin: 0 }}>{reasonText}</p>}
                  <div className="row wrap small muted">
                    <EntityTimestamp seconds={observationTime(obj.server_time ?? obj.observed_at)} label="Server clock" />
                    <span>·</span>
                    <EntityTimestamp seconds={observationTime(obj.target_clock_time ?? health?.observed_at)} label="Target clock" />
                    <span>·</span>
                    <EntityTimestamp seconds={observationTime(obj.last_heartbeat_at ?? obj.last_seen)} label="Last heartbeat" />
                    <span>· Pending replies: <strong>{count(obj.pending_replies) ?? "Unknown"}</strong></span>
                  </div>
                  {activeProblems.length > 0 && (
                    <ErrorNotice
                      message={`Active component problems: ${activeProblems.map((p) => asString(p.message) ||
                        [asString(p.component), asString(p.code)].filter(Boolean).join(" · ") || "Unknown").join(", ")}`}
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
                  <JSONInspector value={details} title="Diagnostic details" />
                </div>
              );
            }}
          </ResourceContent>
        </div>
      )}
    </div>
  );
};
