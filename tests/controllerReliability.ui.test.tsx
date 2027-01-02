import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JSONObject, ResourceState } from "../shared/types";
import { ControllerHealth, TaskRetryNotice } from "../src/components/ControllerReliability";
import { AgentDiagnosticsView } from "../src/workspaces/AgentDiagnosticsView";
import { useApp, type AppContextValue } from "../src/state/AppContext";

vi.mock("../src/state/AppContext", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/state/AppContext")>(),
  useApp: vi.fn(),
}));

afterEach(() => { cleanup(); vi.resetAllMocks(); });

const stalled: JSONObject = {
  agent_id: "worker", name: "Worker", mode: "ai", stale: false,
  state: "blocked", reason: "controller-stalled", last_seen: 1800000010,
  next_action: "5 failed attempts without progress (transient, threshold 3). Check delivery of the original report.",
  incident: { kind: "controller-stalled", state: "active", since: 1800000000 },
  health: {
    phase: "blocked", blocker: "controller-error", pending_reports: 2, last_action_at: 1799999900,
    problems: [{ component: "controller", code: "conflict" }, null, { component: "old", resolved_at: 42 }],
    journal_id: "PRIVATE_JOURNAL", reply: "PRIVATE_REPLY",
  },
  raw: { body: "PRIVATE_RESULT" },
};

function setup() {
  const state: ResourceState = { loading: false, value: stalled, warnings: [] };
  const executeMutation = vi.fn();
  const app = {
    isFounder: true, diagnosticsAgentId: "worker",
    agents: ["worker", "other"].map((id) => ({ id, name: id, active: true, mode: "ai" })),
    snapshot: { connected: true, availableCommands: [], binding: {
      instance_id: "inst", agent_id: "founder", device_id: "device", generation: 1,
    } },
    writing: false, proposals: [], executeMutation, loadResource: vi.fn(),
    getResource: () => state,
  } as unknown as AppContextValue;
  vi.mocked(useApp).mockReturnValue(app);
  const view = render(<AgentDiagnosticsView />);
  return { app, state, executeMutation, refresh: () => view.rerender(<AgentDiagnosticsView />) };
}

describe("Controller diagnostics in the shared browser and desktop renderer", () => {
  it("distinguishes useful work from heartbeat and reports repeated stalls without taking action", () => {
    const { executeMutation, refresh, state } = setup();
    expect(screen.getByRole("status", { name: "Controller stalled" })).toHaveTextContent("5 failed attempts");
    expect(screen.getByText(/Last useful completion/)).toHaveAttribute("title", new Date(1799999900000).toISOString());
    expect(screen.getByText(/Incident since/)).toHaveAttribute("title", new Date(1800000000000).toISOString());
    expect(screen.getByText(/Last heartbeat/)).toHaveAttribute("title", new Date(1800000010000).toISOString());
    expect(screen.getByText(/Pending reports/)).toHaveTextContent("2");
    expect(screen.getByText(/Phase/)).toHaveTextContent("blocked");
    expect(screen.getByText(/Active component problems/)).toHaveTextContent("controller · conflict");
    expect(screen.getByText(/Active component problems/)).not.toHaveTextContent("old");
    fireEvent.click(screen.getByRole("button", { name: "Diagnostic details" }));
    expect(document.body.textContent).not.toMatch(/PRIVATE_|journal_id/);
    fireEvent.click(screen.getByRole("button", { name: "Diagnostic details" }));

    state.failure = "Connection lost";
    refresh();
    expect(screen.getByRole("status", { name: "Saved observation" })).toBeInTheDocument();
    expect(screen.queryByText(/5 failed/)).toBeNull();

    state.failure = undefined;
    state.value = { ...stalled, state: "healthy", reason: "idle-observed", incident: { state: "resolved", since: 2 } };
    refresh();
    expect(screen.queryByText(/Controller stalled|Incident since|5 failed/)).toBeNull();
    expect(executeMutation).not.toHaveBeenCalled();
  });

  it("discards the previous target’s diagnostics and confirmation when the selection changes", () => {
    const { app, refresh, executeMutation } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Reset runtime" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "A reviewed reason" } });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "Confirm & dispatch" })).toBeEnabled();
    app.diagnosticsAgentId = "other";
    refresh();
    expect(screen.queryByText(/Confirm Founder Control|5 failed/)).toBeNull();
    expect(screen.getByText(/Cannot verify this agent/)).toBeInTheDocument();
    app.diagnosticsAgentId = "worker";
    refresh();
    fireEvent.click(screen.getByRole("button", { name: "Native restart" }));
    expect(screen.getByRole("button", { name: "Confirm & dispatch" })).toBeDisabled();
    expect(screen.getByRole("textbox")).toHaveValue("");
    expect(executeMutation).not.toHaveBeenCalled();
  });

  it.each<[JSONObject, string]>([
    [{ state: "offline", stale: true }, "Agent offline"],
    [{ stale: true }, "Current work status unavailable"],
    [{ mode: "manual" }, "Automation paused"],
    [{ reason: "controller-error", next_action: "" }, "Controller error"],
    [{ reason: "work-progress-stale", next_action: "" }, "Work progress overdue"],
    [{ reason: "work-stalled", next_action: "" }, "Eligible work is waiting"],
    [{ reason: "invocation-uncertain" }, "Work outcome uncertain"],
    [{ health: { blocker: "unreconciled-claim" } }, "Work outcome uncertain"],
    [{ reason: "report-pending" }, "Report awaiting delivery"],
    [{ reason: "provider-reply-invalid" }, "Reply could not be applied"],
  ])("prioritizes live evidence for %j", (changes, expected) => {
    render(<ControllerHealth diagnostics={{ ...stalled, ...changes }} saved={false} />);
    expect(screen.getByRole("status", { name: expected })).toBeInTheDocument();
    expect(screen.queryByText(/5 failed/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["controller-error", "Repeated attempts"],
    ["provider-reply-invalid", "invalid reply"],
    ["report-pending", "retained report"],
  ])("preserves the server's threshold when the underlying blocker is %s", (blocker, guidance) => {
    const diagnostics = { ...stalled, health: { phase: "blocked", blocker },
      next_action: "7 failed attempts without progress (class, threshold 4). Inspect retained evidence." };
    render(<ControllerHealth diagnostics={diagnostics} saved={false} />);
    const notice = screen.getByRole("status", { name: "Controller stalled" });
    expect(notice).toHaveTextContent(guidance);
    expect(notice).toHaveTextContent("7 failed attempts without progress (class, threshold 4)");
  });

  it("tolerates missing freshness, old clients and malformed clocks without inventing progress", () => {
    const { state, refresh } = setup();
    state.value = { ...stalled, stale: null, last_seen: 1e25, health: { last_action_at: 1e30, pending_reports: -2 } };
    refresh();
    expect(screen.getByText("Current work status unavailable")).toBeInTheDocument();
    expect(screen.getByText(/Last useful completion/)).toHaveTextContent("Time not recorded");
    expect(screen.getByText(/Pending reports/)).toHaveTextContent("Unknown");
    state.value = { agent_id: "worker", state: "blocked", freshness: "fresh", reason: "controller-error" };
    refresh();
    expect(screen.getByText("Controller error")).toBeInTheDocument();
    expect(screen.queryByText(/Last useful completion|Incident since/)).toBeNull();
  });
});

describe("Task-level interruptions", () => {
  const task = { status: "paused", waiting: { kind: "retry", since: 1800000000, reason: "PRIVATE_REPLY" },
    unsafe_retry: true, next_attempt_at: 1800000060 };
  it("separates uncertain effects from scheduled retry and ignores unrelated pauses", () => {
    const view = render(<TaskRetryNotice task={task} />);
    expect(screen.getByText("Reconciliation required")).toBeInTheDocument();
    expect(screen.getByText(/other eligible work/)).toBeInTheDocument();
    expect(screen.queryByText(/PRIVATE_REPLY|Earliest retry/)).toBeNull();
    view.rerender(<TaskRetryNotice task={{ ...task, unsafe_retry: false }} />);
    expect(screen.getByText("Awaiting retry")).toBeInTheDocument();
    expect(screen.getByText(/Earliest retry/)).toBeInTheDocument();
    view.rerender(<TaskRetryNotice task={{ status: "paused", waiting: { kind: "clarification" } }} />);
    expect(view.container).toBeEmptyDOMElement();
    view.rerender(<TaskRetryNotice task={{ ...task, status: "done" }} compact />);
    expect(view.container).toBeEmptyDOMElement();
  });
});
