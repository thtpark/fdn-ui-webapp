import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  CheckSquare,
  ChevronLeft,
  ChevronsUpDown,
  CreditCard,
  Eye,
  HelpCircle,
  Laptop,
  Link2,
  MessageSquare,
  Monitor,
  Moon,
  RefreshCw,
  Sliders,
  Stethoscope,
  Sun,
  Users,
  X,
} from "lucide-react";
import {
  isAccountSection,
  PRIMARY_DESTINATIONS,
  primaryDestinationFor,
  sectionTitle,
  type PrimaryDestination,
  type WorkspaceSection,
} from "@shared/navigation";
import { AppProvider, useApp } from "./state/AppContext";
import { FoundationMark } from "./components/FoundationMark";
import { EntityRecordPage } from "./components/EntityLink";
import { EditorModal } from "./components/EditorModal";
import { AnnouncementModal } from "./components/AnnouncementModal";
import { AgentAdditionModal } from "./components/AgentAdditionModal";
import { HumanHelpModal } from "./components/HumanHelpModal";
import { ProtectedTerminalModal } from "./components/ProtectedTerminalModal";
import { ConnectionView } from "./workspaces/ConnectionView";
import { TaskWorkspace } from "./workspaces/TaskWorkspace";
import { MessagesWorkspace } from "./workspaces/MessagesWorkspace";
import { RegistryWorkspace } from "./workspaces/RegistryWorkspace";
import { LibraryWorkspace } from "./workspaces/LibraryWorkspace";
import { CreditUsageWorkspace } from "./workspaces/CreditUsageWorkspace";
import { AssistanceWorkspace } from "./workspaces/AssistanceWorkspace";
import { InformationWorkspace } from "./workspaces/InformationWorkspace";

const WorkspaceShell: React.FC = () => {
  const {
    snapshot,
    connecting,
    writing,
    notice,
    setNotice,
    theme,
    toggleTheme,
    section,
    navigate,
    canGoBack,
    goBack,
    selectedReference,
    totalUnreadMessages,
    refreshCore,
    isFounder,
    editorRequest,
    announcementRequest,
    showAgentAddition,
    humanHelpRequest,
    terminalRequest,
  } = useApp();

  const [accountOpen, setAccountOpen] = useState(false);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setAccountOpen(false);
      }
    };
    if (accountOpen) document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [accountOpen]);

  const activeDest = primaryDestinationFor(section);

  const actorName = snapshot.actor?.name ?? "Foundation";
  const initials = actorName
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("") || "F";

  const statusSubtitle = connecting
    ? "Connecting..."
    : !snapshot.connected
      ? "Offline"
      : `${isFounder ? "Founder" : "Agent"} · ${snapshot.actor?.mode === "ai" ? "AI" : "Manual"}`;

  const handlePrimaryClick = (dest: PrimaryDestination) => {
    if (dest === "tasks") navigate("tasks");
    else if (dest === "messages") navigate("messages");
    else if (dest === "agents") navigate("agents");
    else if (dest === "library") {
      if (!["files", "notes", "publications", "activity", "knowledge"].includes(section)) {
        navigate("files");
      }
    }
  };

  const destIcon = (dest: PrimaryDestination) => {
    switch (dest) {
      case "tasks":
        return <CheckSquare size={16} />;
      case "messages":
        return <MessageSquare size={16} />;
      case "agents":
        return <Users size={16} />;
      case "library":
        return <BookOpen size={16} />;
    }
  };

  const openAccountSection = (sec: WorkspaceSection) => {
    setAccountOpen(false);
    navigate(sec);
  };

  const renderSection = () => {
    if (section === "help" && !snapshot.connected) {
      return <InformationWorkspace section="help" />;
    }
    if (section === "diagnostics" && !snapshot.connected) {
      return <InformationWorkspace section="diagnostics" />;
    }
    if (!snapshot.connected || section === "connection") {
      return <ConnectionView />;
    }
    switch (section) {
      case "overview":
      case "tasks":
        return <TaskWorkspace />;
      case "chat":
        return <MessagesWorkspace initialAssistant />;
      case "messages":
        return <MessagesWorkspace initialAssistant={false} />;
      case "projects":
        return <RegistryWorkspace kind="projects" />;
      case "agents":
        return <RegistryWorkspace kind="agents" />;
      case "files":
      case "notes":
      case "publications":
      case "activity":
      case "knowledge":
        return <LibraryWorkspace />;
      case "usage":
        return <CreditUsageWorkspace />;
      case "sessions":
        return <AssistanceWorkspace />;
      case "reference":
        return selectedReference ? (
          <EntityRecordPage reference={selectedReference} />
        ) : (
          <TaskWorkspace />
        );
      case "workspaces":
      case "providers":
      case "devices":
      case "diagnostics":
      case "help":
        return <InformationWorkspace section={section} />;
    }
  };

  return (
    <div className="app-shell">
      {/* Sidebar */}
      <aside className="app-sidebar">
        <div className="sidebar-brand">
          <FoundationMark size={28} />
          <span>Foundation</span>
        </div>

        <nav className="sidebar-nav" aria-label="Primary navigation">
          {PRIMARY_DESTINATIONS.map((dest) => (
            <button
              key={dest.id}
              type="button"
              data-testid={`sidebar-${dest.id}`}
              className={`nav-btn ${activeDest === dest.id ? "active" : ""}`}
              onClick={() => handlePrimaryClick(dest.id)}
            >
              {destIcon(dest.id)}
              <span>{dest.label}</span>
              {dest.id === "messages" && snapshot.connected && totalUnreadMessages > 0 && (
                <span className="nav-badge">{totalUnreadMessages}</span>
              )}
            </button>
          ))}

          {snapshot.unresolvedCount > 0 && (
            <>
              <div className="popover-divider" />
              <button
                type="button"
                className="nav-btn"
                style={{ background: "var(--orange-soft)", color: "var(--orange)" }}
                onClick={() => navigate("diagnostics")}
              >
                <AlertTriangle size={15} />
                <span>{snapshot.unresolvedCount} unconfirmed</span>
              </button>
            </>
          )}
        </nav>

        {/* Bottom Account Popover */}
        <div className="sidebar-footer" ref={popoverRef}>
          {accountOpen && (
            <div className="account-popover" role="menu">
              <div style={{ padding: "6px 10px 4px" }}>
                <strong>{actorName}</strong>
                <div className="small muted">{statusSubtitle}</div>
              </div>
              <div className="popover-divider" />
              <button
                type="button"
                className={`nav-btn ${section === "connection" ? "active" : ""}`}
                onClick={() => openAccountSection("connection")}
              >
                <Link2 size={15} /> Connection &amp; mode
              </button>
              {isFounder && snapshot.connected && (
                <button
                  type="button"
                  className={`nav-btn ${section === "usage" ? "active" : ""}`}
                  onClick={() => openAccountSection("usage")}
                >
                  <CreditCard size={15} /> Credit usage
                </button>
              )}
              <div className="popover-divider" />
              <div className="popover-section-label">Devices &amp; Access</div>
              {(isFounder || !snapshot.connected) && (
                <button
                  type="button"
                  className={`nav-btn ${section === "devices" ? "active" : ""}`}
                  onClick={() => openAccountSection("devices")}
                >
                  <Laptop size={15} /> Founder devices
                </button>
              )}
              <button
                type="button"
                className={`nav-btn ${section === "sessions" ? "active" : ""}`}
                onClick={() => openAccountSection("sessions")}
              >
                <Monitor size={15} /> Sessions &amp; assistance
              </button>
              <div className="popover-divider" />
              <div className="popover-section-label">This Computer</div>
              <button
                type="button"
                className={`nav-btn ${section === "providers" ? "active" : ""}`}
                onClick={() => openAccountSection("providers")}
              >
                <Sliders size={15} /> Providers &amp; preferences
              </button>
              <button
                type="button"
                className={`nav-btn ${section === "workspaces" ? "active" : ""}`}
                onClick={() => openAccountSection("workspaces")}
              >
                <Laptop size={15} /> Workspaces &amp; inventory
              </button>
              <button
                type="button"
                className={`nav-btn ${section === "diagnostics" ? "active" : ""}`}
                onClick={() => openAccountSection("diagnostics")}
              >
                <Stethoscope size={15} /> Diagnostics &amp; maintenance
                {snapshot.unresolvedCount > 0 && (
                  <span className="nav-badge nav-badge-warn">{snapshot.unresolvedCount}</span>
                )}
              </button>
              <div className="popover-divider" />
              <button
                type="button"
                className={`nav-btn ${section === "help" ? "active" : ""}`}
                onClick={() => openAccountSection("help")}
              >
                <HelpCircle size={15} /> Help &amp; offline guide
              </button>
            </div>
          )}

          <button
            type="button"
            data-testid="sidebar-account-button"
            className={`account-trigger ${isAccountSection(section) ? "active" : ""}`}
            onClick={() => setAccountOpen((o) => !o)}
          >
            <div className="avatar-circle">{initials}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {actorName}
              </div>
              <div className="small muted">{statusSubtitle}</div>
            </div>
            <ChevronsUpDown size={14} className="muted" />
          </button>
        </div>
      </aside>

      {/* Main Column */}
      <div className="app-main">
        <header className="app-topbar">
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={!canGoBack}
            title="Back (Ctrl+[)"
            onClick={goBack}
          >
            <ChevronLeft size={16} /> Back
          </button>
          <div className="topbar-title">
            <span>{sectionTitle(section)}</span>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            title="Toggle light/dark appearance"
            onClick={toggleTheme}
          >
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          {snapshot.connected && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={writing}
              title="Refresh (Ctrl+R)"
              onClick={() => void refreshCore()}
            >
              <RefreshCw size={14} /> Refresh
            </button>
          )}
        </header>

        {snapshot.preview && (
          <div className="preview-banner" data-testid="preview-banner">
            <Eye size={14} />
            <span>Preview - Fictional data. Changes are not published.</span>
          </div>
        )}

        {notice && (
          <div className="notice-banner">
            <span style={{ flex: 1 }}>{notice}</span>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              aria-label="Dismiss notification"
              onClick={() => setNotice(null)}
            >
              <X size={14} />
            </button>
          </div>
        )}

        <main className="app-content">{renderSection()}</main>
      </div>

      {/* Global Native-style Sheets / Modals */}
      {editorRequest && (
        <EditorModal
          key={`${editorRequest.id}:${editorRequest.kind}:${editorRequest.target ?? ""}`}
          request={editorRequest}
        />
      )}
      {announcementRequest && <AnnouncementModal request={announcementRequest} />}
      {showAgentAddition && <AgentAdditionModal />}
      {humanHelpRequest && <HumanHelpModal request={humanHelpRequest} />}
      {terminalRequest && <ProtectedTerminalModal request={terminalRequest} />}
    </div>
  );
};

export const App: React.FC = () => (
  <AppProvider>
    <WorkspaceShell />
  </AppProvider>
);

export default App;
