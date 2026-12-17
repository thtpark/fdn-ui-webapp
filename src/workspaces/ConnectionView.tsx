import React, { useEffect, useState } from "react";
import { Eye, FolderOpen, Link2, Search, ShieldCheck, Unlink } from "lucide-react";
import { api } from "../api/client";
import { useApp } from "../state/AppContext";
import { ErrorNotice, JSONInspector, StateBadge } from "../components/Common";

export const ConnectionView: React.FC = () => {
  const {
    snapshot,
    connecting,
    writing,
    connectionError,
    connect,
    disconnect,
    getResource,
    loadResource,
  } = useApp();

  const [executable, setExecutable] = useState(snapshot.settings.executable);
  const [configuration, setConfiguration] = useState(snapshot.settings.configuration);
  const [discovered, setDiscovered] = useState<
    Array<{ executable: string; configuration: string; source: string }>
  >([]);
  const [detecting, setDetecting] = useState(false);

  useEffect(() => {
    setExecutable(snapshot.settings.executable);
    setConfiguration(snapshot.settings.configuration);
  }, [snapshot.settings.executable, snapshot.settings.configuration]);

  const runAutoDetect = async (applyBest: boolean) => {
    setDetecting(true);
    try {
      const res = await api.discoverCli();
      setDiscovered(res.candidates);
      if (applyBest && res.recommended) {
        setExecutable(res.recommended.executable);
        setConfiguration(res.recommended.configuration);
      }
    } catch {
      // Ignore discovery errors
    } finally {
      setDetecting(false);
    }
  };

  useEffect(() => {
    if (!snapshot.connected) {
      void runAutoDetect(false);
    }
  }, [snapshot.connected]);

  const identityState = getResource({ kind: "identity" });
  useEffect(() => {
    if (snapshot.connected) {
      void loadResource({ kind: "identity" });
    }
  }, [snapshot.connected]);

  const pickPath = async (target: "exec" | "config") => {
    const picked = await window.foundationDesktop?.pickFile({
      title: target === "exec" ? "Choose agent-cli executable" : "Choose Foundation configuration JSON",
      filters: target === "config" ? [{ name: "JSON", extensions: ["json"] }] : undefined,
    });
    if (picked) {
      if (target === "exec") setExecutable(picked);
      else setConfiguration(picked);
    }
  };

  return (
    <div className="scroll-page">
      <div className="page-container" style={{ maxWidth: 960 }}>
        <div className="page-heading">
          <div>
            <h1>Connection</h1>
            <p className="page-subtitle">
              Connect to your installed local <code className="inline-code">agent-cli</code> or explore safely in Preview mode.
            </p>
          </div>
          {snapshot.connected && (
            <StateBadge text={snapshot.preview ? "Preview Mode" : snapshot.actor?.mode === "manual" ? "Manual" : "AI"} />
          )}
        </div>

        <div className="card" style={{ display: "flex", alignItems: "center", gap: 12, background: "var(--accent-subtle)" }}>
          <ShieldCheck size={20} style={{ color: "var(--accent)", flexShrink: 0 }} />
          <div className="small">
            <strong>Localhost-only security boundary:</strong> This app binds exclusively to{" "}
            <code className="inline-code">127.0.0.1</code> and rejects non-loopback hosts, origins, and remote clients.
            It never installs, upgrades, or replaces your local <code className="inline-code">agent-cli</code> or identity keys.
          </div>
        </div>

        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div className="card-title">
            <span>Local CLI</span>
            {!snapshot.connected && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={detecting || connecting}
                onClick={() => void runAutoDetect(true)}
              >
                <Search size={13} /> {detecting ? "Detecting..." : "Auto-detect agent-cli"}
              </button>
            )}
          </div>

          {!snapshot.connected && discovered.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span className="field-label">Detected local installations</span>
              <div className="row wrap">
                {discovered.map((c) => {
                  const isSelected =
                    c.executable === executable && c.configuration === configuration;
                  return (
                    <button
                      key={`${c.executable}|${c.configuration}`}
                      type="button"
                      className={`btn btn-sm ${isSelected ? "btn-primary" : ""}`}
                      onClick={() => {
                        setExecutable(c.executable);
                        setConfiguration(c.configuration);
                      }}
                      title={`${c.executable}${c.configuration ? `\nConfig: ${c.configuration}` : ""}`}
                    >
                      {c.source} · {c.executable.split("/").slice(-3).join("/")}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="field-group">
            <label className="field-label">agent-cli executable path</label>
            <div className="row">
              <input
                className="input mono"
                value={executable}
                disabled={snapshot.connected || connecting || writing}
                onChange={(e) => setExecutable(e.target.value)}
                placeholder="/usr/local/bin/agent-cli"
              />
              {window.foundationDesktop && (
                <button
                  type="button"
                  className="btn"
                  disabled={snapshot.connected || connecting || writing}
                  onClick={() => void pickPath("exec")}
                >
                  <FolderOpen size={14} /> Choose...
                </button>
              )}
            </div>
          </div>

          <div className="field-group">
            <label className="field-label">Configuration (empty uses the CLI default)</label>
            <div className="row">
              <input
                className="input mono"
                value={configuration}
                disabled={snapshot.connected || connecting || writing}
                onChange={(e) => setConfiguration(e.target.value)}
                placeholder="/home/user/.config/foundation/config.json"
              />
              {window.foundationDesktop && (
                <button
                  type="button"
                  className="btn"
                  disabled={snapshot.connected || connecting || writing}
                  onClick={() => void pickPath("config")}
                >
                  <FolderOpen size={14} /> Choose...
                </button>
              )}
            </div>
          </div>

          <div className="row wrap">
            {snapshot.connected ? (
              <>
                <button type="button" className="btn btn-danger" disabled={writing} onClick={() => void disconnect()}>
                  <Unlink size={14} /> Disconnect
                </button>
                <span className="small muted">Disconnect before changing this connection.</span>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={connecting}
                  onClick={() => void connect({ preview: false, settings: { executable, configuration } })}
                >
                  <Link2 size={14} /> {connecting ? "Connecting..." : "Connect to local CLI"}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={connecting}
                  onClick={() => void connect({ preview: true })}
                >
                  <Eye size={14} /> Launch Preview Mode
                </button>
              </>
            )}
          </div>
        </div>

        {connectionError && <ErrorNotice message={connectionError} />}

        {snapshot.version && (
          <div className="card">
            <JSONInspector value={snapshot.version} title="Actual CLI version and source" defaultOpen />
          </div>
        )}

        {snapshot.connected && identityState.value && (
          <div className="card">
            <JSONInspector value={identityState.value} title="Current public identity binding" defaultOpen />
          </div>
        )}

        <div className="card">
          <div className="card-title">About automation mode</div>
          <p className="small muted" style={{ margin: 0 }}>
            Human content publishing requires authoritative <strong>Manual</strong> mode. Only Founder can pause
            or resume automation; pausing does not confirm that running work has stopped. Every write records a
            durable <code className="inline-code">ui_...</code> proposal in owner-only local storage for exact reconciliation.
          </p>
        </div>
      </div>
    </div>
  );
};
