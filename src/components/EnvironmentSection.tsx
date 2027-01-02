import React, { useEffect, useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Cpu, RefreshCw } from "lucide-react";
import { asArray, asNumber, asObject, asString, type JSONValue } from "@shared/types";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, formatBytes, JSONInspector, ResourceContent, StateBadge } from "./Common";

export interface EnvironmentProblemDisplay {
  component?: string;
  code?: string;
  text: string;
}

const UNSPECIFIED_PROBLEM_TEXT = "Unspecified problem";

function cleanProblemField(value: JSONValue | undefined): string | undefined {
  const text = asString(value)?.trim();
  if (!text || text === "[object Object]") return undefined;
  return text;
}

export function formatEnvironmentProblem(
  entry: JSONValue | undefined,
): EnvironmentProblemDisplay | undefined {
  if (entry === undefined || entry === null) {
    return undefined;
  }
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    if (!trimmed) return undefined;
    if (trimmed === "[object Object]") {
      return { text: UNSPECIFIED_PROBLEM_TEXT };
    }
    return { text: trimmed };
  }
  const obj = asObject(entry);
  if (obj) {
    const component = cleanProblemField(obj.component);
    const code = cleanProblemField(obj.code);
    if (component && code) {
      return { component, code, text: `${component}: ${code}` };
    }
    if (component) {
      return { component, text: component };
    }
    if (code) {
      return { code, text: code };
    }
    return { text: UNSPECIFIED_PROBLEM_TEXT };
  }
  return { text: UNSPECIFIED_PROBLEM_TEXT };
}

export function extractEnvironmentProblems(value: JSONValue | undefined): EnvironmentProblemDisplay[] {
  const root = asObject(value);
  const computers = asArray(root?.computers) ?? [];
  const firstComp = asObject(computers[0]);
  const obs = asObject(firstComp?.observation);
  const rootProblems = asArray(root?.problems);
  const obsProblems = asArray(obs?.problems);
  const rawProblems =
    rootProblems && rootProblems.length > 0 ? rootProblems : (obsProblems ?? rootProblems ?? []);
  const formatted: EnvironmentProblemDisplay[] = [];
  for (const entry of rawProblems) {
    const item = formatEnvironmentProblem(entry);
    if (item) {
      formatted.push(item);
    }
  }
  return formatted;
}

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
              const root = asObject(value);
              const computers = asArray(root?.computers) ?? [];
              const firstComp = asObject(computers[0]);
              const obs = asObject(firstComp?.observation);
              const sys = asObject(obs?.system);
              const cpu = asObject(obs?.cpu);
              const mem = asObject(obs?.memory);
              const disk = asObject(obs?.disk);
              const execs = (asArray(obs?.executables) ?? []).map((e) => asObject(e));
              const cliExec = execs.find((e) => asString(e?.name) === "agent-cli") ?? execs[0];
              const problems = extractEnvironmentProblems(value);

              const deviceName = asString(firstComp?.device_name) ?? asString(root?.device_name) ?? "Not reported";
              const freshness =
                firstComp !== undefined
                  ? firstComp.stale === true
                    ? "stale"
                    : "fresh"
                  : asString(root?.freshness) ?? "Not reported";
              const receivedAt = asNumber(firstComp?.received_at) ?? asNumber(root?.server_received_at);
              const osLabel = asString(sys?.os_version) ?? asString(sys?.os) ?? asString(root?.os) ?? "Not reported";
              const kernel = asString(sys?.kernel) ?? asString(root?.kernel) ?? "Not reported";
              const arch = asString(sys?.architecture) ?? asString(root?.architecture) ?? "Not reported";
              const cpuModel = asString(cpu?.model) ?? asString(root?.cpu_model) ?? "Not reported";
              const logicalCores = asNumber(cpu?.logical_cores) ?? asNumber(root?.logical_cores);
              const physicalCores = asNumber(cpu?.physical_cores) ?? asNumber(root?.physical_cores);
              const memTotal = asNumber(mem?.total_bytes) ?? asNumber(root?.memory_total_bytes);
              const memAvail = asNumber(mem?.available_bytes) ?? asNumber(root?.memory_available_bytes);
              const diskTotal = asNumber(disk?.total_bytes) ?? asNumber(root?.disk_total_bytes);
              const diskAvail = asNumber(disk?.available_bytes) ?? asNumber(root?.disk_available_bytes);
              const installedVer = asString(cliExec?.version) ?? asString(root?.installed_version) ?? "Not reported";
              const runningVer = asString(cliExec?.running_version) ?? asString(cliExec?.version) ?? asString(root?.running_version) ?? "Not reported";
              const commit = asString(cliExec?.commit) ?? asString(root?.source_commit) ?? "Not reported";

              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <div className="row wrap">
                    <strong>{deviceName}</strong>
                    <StateBadge text={freshness} />
                    <EntityTimestamp seconds={receivedAt} label="Server received" />
                  </div>
                  <div className="metrics-grid">
                    <div className="metric-card">
                      <div className="metric-label">OS &amp; Kernel</div>
                      <div style={{ fontWeight: 600 }}>{osLabel}</div>
                      <div className="small muted">{kernel} · {arch}</div>
                    </div>
                    <div className="metric-card">
                      <div className="metric-label">Processor</div>
                      <div style={{ fontWeight: 600 }}>{cpuModel}</div>
                      <div className="small muted">
                        {logicalCores ?? "—"} logical / {physicalCores ?? "—"} physical cores
                      </div>
                    </div>
                    <div className="metric-card">
                      <div className="metric-label">Memory</div>
                      <div style={{ fontWeight: 600 }}>{formatBytes(memTotal)}</div>
                      <div className="small muted">Available: {formatBytes(memAvail)}</div>
                    </div>
                    <div className="metric-card">
                      <div className="metric-label">State Volume</div>
                      <div style={{ fontWeight: 600 }}>{formatBytes(diskTotal)}</div>
                      <div className="small muted">Available: {formatBytes(diskAvail)}</div>
                    </div>
                  </div>
                  <div className="row wrap small muted">
                    <span>Installed: <strong className="mono">{installedVer}</strong></span>
                    <span>Running: <strong className="mono">{runningVer}</strong></span>
                    <span>Commit: <strong className="mono">{commit.slice(0, 12)}</strong></span>
                  </div>
                  {problems.length > 0 && (
                    <div className="error-notice" role="alert" aria-label="Reported problems">
                      <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                        <div style={{ fontWeight: 600 }}>Reported problems</div>
                        <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 2 }}>
                          {problems.map((problem, idx) => (
                            <li key={`${problem.text}-${idx}`}>
                              {problem.component && problem.code ? (
                                <>
                                  <strong className="mono">{problem.component}</strong>:{" "}
                                  <span className="mono">{problem.code}</span>
                                </>
                              ) : problem.component ? (
                                <strong className="mono">{problem.component}</strong>
                              ) : problem.code ? (
                                <span className="mono">{problem.code}</span>
                              ) : (
                                <span>{problem.text}</span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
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
