import React, { useEffect, useState } from "react";
import { Eye, FolderOpen, Link2, ShieldCheck, Unlink } from "lucide-react";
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

  useEffect(() => {
    setExecutable(snapshot.settings.executable);
    setConfiguration(snapshot.settings.configuration);
  }, [snapshot.settings.executable, snapshot.settings.configuration]);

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
          <div className="card-title">Local CLI</div>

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
