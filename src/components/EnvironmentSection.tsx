import React, { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Cpu, RefreshCw } from "lucide-react";
import { asArray, asNumber, asObject, asString } from "@shared/types";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, formatBytes, JSONInspector, ResourceContent, StateBadge } from "./Common";

export const EnvironmentSection: React.FC<{ agentId: string }> = ({ agentId }) => {
  const { getResource, loadResource } = useApp();
  const [open, setOpen] = useState(true);
  const query = { kind: "environment" as const, id: agentId };
  const state = getResource(query);

  useEffect(() => {
    void loadResource(query);
  }, [agentId]);

  return (
    <div className="card">
      <div className="row-between">
        <button
          type="button"
          className="row"
          style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontWeight: 600, fontSize: 15 }}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <Cpu size={16} />
          Computer &amp; software
        </button>
        <button
          type="button"
          className="btn btn-sm"
          disabled={state.loading}
          onClick={() => void loadResource(query)}
        >
          <RefreshCw size={13} />
          Refresh
        </button>
      </div>

      {open && (
        <div style={{ marginTop: 12 }}>
          <ResourceContent state={state}>
            {(value) => {
              const obj = asObject(value);
              const problems = asArray(obj?.problems) ?? [];
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="row wrap">
                    <strong>{asString(obj?.device_name) ?? "Not reported"}</strong>
                    <StateBadge text={asString(obj?.freshness) ?? "Not reported"} />
                    <EntityTimestamp seconds={asNumber(obj?.server_received_at)} label="Server received" />
                  </div>
                  <div className="metrics-grid">
                    <div className="metric-card">
                      <div className="metric-label">OS &amp; Kernel</div>
                      <div style={{ fontWeight: 600 }}>{asString(obj?.os) ?? "Not reported"}</div>
                      <div className="small muted">{asString(obj?.kernel) ?? "Not reported"} · {asString(obj?.architecture) ?? "Not reported"}</div>
                    </div>
                    <div className="metric-card">
                      <div className="metric-label">Processor</div>
                      <div style={{ fontWeight: 600 }}>{asString(obj?.cpu_model) ?? "Not reported"}</div>
                      <div className="small muted">
                        {asNumber(obj?.logical_cores) ?? "—"} logical / {asNumber(obj?.physical_cores) ?? "—"} physical cores
                      </div>
                    </div>
                    <div className="metric-card">
                      <div className="metric-label">Memory</div>
                      <div style={{ fontWeight: 600 }}>{formatBytes(asNumber(obj?.memory_total_bytes))}</div>
                      <div className="small muted">Available: {formatBytes(asNumber(obj?.memory_available_bytes))}</div>
                    </div>
                    <div className="metric-card">
                      <div className="metric-label">State Volume</div>
                      <div style={{ fontWeight: 600 }}>{formatBytes(asNumber(obj?.disk_total_bytes))}</div>
                      <div className="small muted">Available: {formatBytes(asNumber(obj?.disk_available_bytes))}</div>
                    </div>
                  </div>
                  <div className="row wrap small muted">
                    <span>Installed: <strong className="mono">{asString(obj?.installed_version) ?? "Not reported"}</strong></span>
                    <span>Running: <strong className="mono">{asString(obj?.running_version) ?? "Not reported"}</strong></span>
                    <span>Commit: <strong className="mono">{(asString(obj?.source_commit) ?? "Not reported").slice(0, 12)}</strong></span>
                  </div>
                  {problems.length > 0 && (
                    <div className="error-notice">
                      Reported problems: {problems.map((p) => String(p)).join(", ")}
                    </div>
                  )}
                  <JSONInspector value={value} title="Full environment report JSON" />
                </div>
              );
            }}
          </ResourceContent>
        </div>
      )}
    </div>
  );
};
