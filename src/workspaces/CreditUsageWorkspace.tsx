import React, { useEffect, useState } from "react";
import { CreditCard, RefreshCw } from "lucide-react";
import type { JSONObject } from "@shared/types";
import { asArray, asNumber, asObject, asString } from "@shared/types";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, ErrorNotice, ResourceContent, StateBadge } from "../components/Common";

function isoDateOffset(daysOffset: number): string {
  const d = new Date(Date.now() + daysOffset * 86400 * 1000);
  return d.toISOString().slice(0, 10);
}

export const CreditUsageWorkspace: React.FC = () => {
  const {
    isFounder,
    agents,
    usageAgentId,
    setUsageAgentId,
    getResource,
    loadResource,
    resolveEntityLabel,
  } = useApp();

  const [start, setStart] = useState(() => isoDateOffset(-30));
  const [end, setEnd] = useState(() => isoDateOffset(0));

  const query = {
    kind: "usageQuery" as const,
    id: usageAgentId || undefined,
    start,
    end,
  };
  const state = getResource(query);

  useEffect(() => {
    if (isFounder) {
      void loadResource(query);
    }
  }, [isFounder, usageAgentId, start, end]);

  if (!isFounder) {
    return (
      <div className="scroll-page">
        <ErrorNotice message="The Credit usage explorer is restricted to authenticated Founders." />
      </div>
    );
  }

  return (
    <div className="scroll-page">
      <div className="page-container">
        <div className="page-heading">
          <div>
            <h1>Credit usage</h1>
            <p className="page-subtitle">
              Founder date-range explorer for credits, token usage, per-agent and per-provider breakdowns, and invocation ledger.
            </p>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => void loadResource(query)}>
            <RefreshCw size={13} /> Refresh
          </button>
        </div>

        {/* Date Range & Agent Filters */}
        <div className="card">
          <div className="row wrap" style={{ gap: 12 }}>
            <div className="segmented">
              <button type="button" onClick={() => { setStart(isoDateOffset(-7)); setEnd(isoDateOffset(0)); }}>
                Last 7d
              </button>
              <button type="button" onClick={() => { setStart(isoDateOffset(-30)); setEnd(isoDateOffset(0)); }}>
                Last 30d
              </button>
              <button type="button" onClick={() => { setStart(isoDateOffset(-90)); setEnd(isoDateOffset(0)); }}>
                Last 90d
              </button>
            </div>
            <div className="row">
              <span className="small muted">Start</span>
              <input className="input" type="date" value={start} onChange={(e) => setStart(e.target.value)} style={{ width: 150 }} />
              <span className="small muted">End</span>
              <input className="input" type="date" value={end} onChange={(e) => setEnd(e.target.value)} style={{ width: 150 }} />
            </div>
            <select
              className="select"
              style={{ width: 180 }}
              value={usageAgentId}
              onChange={(e) => setUsageAgentId(e.target.value)}
            >
              <option value="">All agents</option>
              {agents.map((a) => (
                <option key={asString(a.id)} value={asString(a.id)}>
                  {asString(a.name)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <ResourceContent state={state}>
          {(value) => {
            const obj = asObject(value);
            const totals = asObject(obj?.totals);
            const byAgent = (asArray(obj?.by_agent) as JSONObject[]) ?? [];
            const rawByProvider = (asArray(obj?.by_provider) as JSONObject[]) ?? [];
            const byProvider: JSONObject[] =
              rawByProvider.length > 0
                ? rawByProvider
                : (() => {
                    const acc = new Map<
                      string,
                      { micro: number; invocations: number; tokens: number }
                    >();
                    for (const a of byAgent) {
                      for (const bp of (asArray(a.by_provider) as JSONObject[]) ?? []) {
                        const prov = asString(bp.provider) ?? "unknown";
                        const bt = asObject(bp.totals) ?? bp;
                        const cur = acc.get(prov) ?? { micro: 0, invocations: 0, tokens: 0 };
                        cur.micro += asNumber(bt.micro_credits) ?? 0;
                        cur.invocations += asNumber(bt.invocations) ?? 0;
                        cur.tokens += asNumber(bt.total_tokens) ?? 0;
                        acc.set(prov, cur);
                      }
                    }
                    return Array.from(acc.entries()).map(([provider, v]) => ({
                      provider,
                      credits: (v.micro / 1_000_000).toFixed(2),
                      invocations: v.invocations,
                      total_tokens: v.tokens,
                    }));
                  })();
            const ledger =
              (asArray(obj?.items) as JSONObject[]) ??
              (asArray(obj?.events) as JSONObject[]) ??
              [];

            return (
              <>
                <div className="metrics-grid">
                  <div className="metric-card">
                    <div className="metric-label">Total Credits</div>
                    <div className="metric-value" style={{ color: "var(--accent)" }}>
                      {asString(totals?.credits) ?? "0.00"}
                    </div>
                  </div>
                  <div className="metric-card">
                    <div className="metric-label">Invocations</div>
                    <div className="metric-value">{asNumber(totals?.invocations) ?? 0}</div>
                  </div>
                  <div className="metric-card">
                    <div className="metric-label">Total Tokens</div>
                    <div className="metric-value">
                      {(asNumber(totals?.total_tokens) ?? 0).toLocaleString()}
                    </div>
                  </div>
                  <div className="metric-card">
                    <div className="metric-label">Input / Cached / Output</div>
                    <div className="small mono" style={{ marginTop: 6 }}>
                      {(asNumber(totals?.input_tokens) ?? 0).toLocaleString()} /{" "}
                      {(asNumber(totals?.cached_input_tokens) ?? 0).toLocaleString()} /{" "}
                      {(asNumber(totals?.output_tokens) ?? 0).toLocaleString()}
                    </div>
                  </div>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
                  <div className="card">
                    <div className="card-title">
                      <span className="row"><CreditCard size={15} /> Per-agent breakdown</span>
                    </div>
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Agent</th>
                          <th>Credits</th>
                          <th>Invocations</th>
                          <th>Tokens</th>
                        </tr>
                      </thead>
                      <tbody>
                        {byAgent.map((row) => {
                          const rt = asObject(row.totals) ?? row;
                          const cr = asString(rt.credits);
                          return (
                            <tr key={asString(row.agent_id)}>
                              <td><strong>{asString(row.agent_name) ?? resolveEntityLabel(asString(row.agent_id) ?? "")}</strong></td>
                              <td className="mono">{cr ? Number(cr).toFixed(2) : "0.00"}</td>
                              <td>{asNumber(rt.invocations) ?? 0}</td>
                              <td>{(asNumber(rt.total_tokens) ?? 0).toLocaleString()}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  <div className="card">
                    <div className="card-title">Per-provider breakdown</div>
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Provider</th>
                          <th>Credits</th>
                          <th>Invocations</th>
                          <th>Tokens</th>
                        </tr>
                      </thead>
                      <tbody>
                        {byProvider.map((row) => {
                          const rt = asObject(row.totals) ?? row;
                          const cr = asString(rt.credits);
                          return (
                            <tr key={asString(row.provider)}>
                              <td><strong>{asString(row.provider)}</strong></td>
                              <td className="mono">{cr ? Number(cr).toFixed(2) : "0.00"}</td>
                              <td>{asNumber(rt.invocations) ?? 0}</td>
                              <td>{(asNumber(rt.total_tokens) ?? 0).toLocaleString()}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="card">
                  <div className="card-title">Invocation ledger ({ledger.length})</div>
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Agent</th>
                        <th>Phase</th>
                        <th>Provider / Model</th>
                        <th>Outcome</th>
                        <th>Credits</th>
                        <th>Tokens</th>
                        <th>Recorded</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ledger.map((ev) => (
                        <tr key={asString(ev.id)}>
                          <td><strong>{resolveEntityLabel(asString(ev.agent_id) ?? "")}</strong></td>
                          <td>{asString(ev.phase)}</td>
                          <td className="mono small">
                            {asString(ev.provider)}/{asString(ev.model)}
                          </td>
                          <td><StateBadge text={asString(ev.outcome) ?? "completed"} /></td>
                          <td className="mono">{asString(ev.credits)}</td>
                          <td>{(asNumber(ev.total_tokens) ?? 0).toLocaleString()}</td>
                          <td><EntityTimestamp seconds={asNumber(ev.recorded_at)} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            );
          }}
        </ResourceContent>
      </div>
    </div>
  );
};
