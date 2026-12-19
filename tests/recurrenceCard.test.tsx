import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { RecurringScheduleCard } from "../src/components/RecurringScheduleCard";
import type { JSONObject, ReadQuery, ResourceState } from "../shared/types";

function loaded(value: JSONObject): ResourceState {
  return { loading: false, value, warnings: [] };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("RecurringScheduleCard component", () => {
  it("renders hourly rule, timezone, count=1, period_key, and 3431s lag", () => {
    const onConfigure = vi.fn();
    render(
      <RecurringScheduleCard
        task={{ id: "task_rec_1", repetitive: true }}
        recurrenceState={loaded({
          task_id: "task_rec_1",
          configured: true,
          rule: {
            cadence: "hourly",
            interval: 1,
            timezone: "UTC",
            hour: 0,
            minute: 0,
            missed_policy: "catch-up",
            max_catch_up: 1,
          },
          total_generated: 1,
        })}
        occurrencesState={loaded({
          items: [
            {
              id: "occ_1",
              period_key: "hourly:2026-12-18T09:00Z",
              status: "generated",
              scheduling_lag_seconds: 3431,
              child_task_id: "task_child_1",
            },
          ],
        })}
        manualAvailable={true}
        onConfigure={onConfigure}
        renderChildTaskLink={(id) => <span data-testid="child-link">{id}</span>}
      />,
    );

    const card = screen.getByTestId("recurring-schedule-card");
    expect(card).toHaveTextContent("Cadence: hourly");
    expect(card).toHaveTextContent("Minute: :00");
    expect(card).toHaveTextContent("Timezone: UTC");
    expect(card).toHaveTextContent("Missed policy: catch-up (max 1)");
    expect(card).toHaveTextContent("Generated: 1");
    expect(card).toHaveTextContent("hourly:2026-12-18T09:00Z");
    expect(card).toHaveTextContent("generated");
    expect(card).toHaveTextContent("3431s");
    expect(screen.getByTestId("child-link")).toHaveTextContent("task_child_1");

    fireEvent.click(within(card).getByRole("button", { name: "Configure schedule" }));
    expect(onConfigure).toHaveBeenCalledTimes(1);
  });

  it("renders real 0s lag distinctly from unrecorded lag and never invents scheduled status", () => {
    render(
      <RecurringScheduleCard
        task={{ id: "task_lag", repetitive: true }}
        recurrenceState={loaded({
          task_id: "task_lag",
          configured: true,
          rule: {
            cadence: "hourly",
            interval: 1,
            timezone: "UTC",
            hour: 0,
            minute: 0,
          },
          total_generated: 2,
        })}
        occurrencesState={loaded({
          items: [
            {
              id: "occ_zero",
              period_key: "hourly:2026-12-18T10:00Z",
              status: "generated",
              scheduling_lag_seconds: 0,
            },
            {
              id: "occ_missing",
              period_key: "hourly:2026-12-18T11:00Z",
            },
          ],
        })}
        manualAvailable={false}
        onConfigure={() => {}}
      />,
    );

    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(3); // header + 2 rows
    expect(rows[1]).toHaveTextContent("hourly:2026-12-18T10:00Z");
    expect(rows[1]).toHaveTextContent("generated");
    expect(rows[1]).toHaveTextContent("0s");

    expect(rows[2]).toHaveTextContent("hourly:2026-12-18T11:00Z");
    expect(rows[2]).not.toHaveTextContent("scheduled");
    expect(rows[2]).not.toHaveTextContent("0s");
    expect(within(rows[2]).getAllByText("Not recorded")).toHaveLength(2);
  });

  it("renders empty history and absent rules without inventing values", () => {
    const { rerender } = render(
      <RecurringScheduleCard
        task={{ id: "task_empty_hist", repetitive: true }}
        recurrenceState={loaded({
          task_id: "task_empty_hist",
          configured: true,
          rule: {
            cadence: "hourly",
            interval: 1,
            timezone: "America/Los_Angeles",
            hour: 0,
            minute: 30,
          },
          total_generated: 0,
        })}
        occurrencesState={loaded({ items: [] })}
        manualAvailable={true}
        onConfigure={() => {}}
      />,
    );

    const card = screen.getByTestId("recurring-schedule-card");
    expect(card).toHaveTextContent("Cadence: hourly");
    expect(card).toHaveTextContent("Minute: :30");
    expect(card).toHaveTextContent("Timezone: America/Los_Angeles");
    expect(card).toHaveTextContent("Generated: 0");
    expect(card).toHaveTextContent("No occurrences recorded yet.");
    expect(within(card).queryByRole("table")).not.toBeInTheDocument();

    // Marker-only repetitive parent with absent rule
    rerender(
      <RecurringScheduleCard
        task={{ id: "task_marker", repetitive: true }}
        recurrenceState={loaded({
          task_id: "task_marker",
          configured: false,
          blocked_code: "schedule-unconfigured",
          blocked_reason: "repetitive parent has no recurrence schedule configured; marker-only parents remain inert",
          total_generated: 0,
        })}
        occurrencesState={loaded({ items: [] })}
        manualAvailable={true}
        onConfigure={() => {}}
      />,
    );
    expect(card).toHaveTextContent("No recurrence rule configured.");
    expect(card).toHaveTextContent("marker-only parents remain inert");
    expect(card).toHaveTextContent("Generated: 0");
    expect(card).toHaveTextContent("No occurrences recorded yet.");
    expect(card).not.toHaveTextContent("Cadence:");
    expect(card).not.toHaveTextContent("Timezone:");

    // Configured payload missing nested rule and total_generated
    rerender(
      <RecurringScheduleCard
        task={{ id: "task_absent_rule", repetitive: true }}
        recurrenceState={loaded({
          task_id: "task_absent_rule",
          configured: true,
        })}
        occurrencesState={loaded({ items: [] })}
        manualAvailable={true}
        onConfigure={() => {}}
      />,
    );
    expect(card).toHaveTextContent("No recurrence rule recorded.");
    expect(card).toHaveTextContent("Generated: Not recorded");
    expect(card).not.toHaveTextContent("Generated: 0");
    expect(card).not.toHaveTextContent("Cadence:");
  });

  it("hides card for ordinary non-repetitive tasks and surfaces load errors instead of empty states", () => {
    const { container, rerender } = render(
      <RecurringScheduleCard
        task={{ id: "task_ordinary", repetitive: false }}
        recurrenceState={loaded({
          task_id: "task_ordinary",
          configured: false,
          blocked_code: "not-repetitive",
          total_generated: 0,
        })}
        occurrencesState={loaded({ items: [] })}
        manualAvailable={true}
        onConfigure={() => {}}
      />,
    );
    expect(container).toBeEmptyDOMElement();

    rerender(
      <RecurringScheduleCard
        task={{ id: "task_err", repetitive: true }}
        recurrenceState={{ loading: false, failure: "recurrence fetch failed", warnings: [] }}
        occurrencesState={{ loading: false, failure: "occurrences fetch failed", warnings: [] }}
        manualAvailable={true}
        onConfigure={() => {}}
      />,
    );
    expect(screen.getByText("recurrence fetch failed")).toBeInTheDocument();
    expect(screen.getByText("occurrences fetch failed")).toBeInTheDocument();
    expect(screen.queryByText("No recurrence rule configured.")).not.toBeInTheDocument();
    expect(screen.queryByText("No occurrences recorded yet.")).not.toBeInTheDocument();
  });
});

describe("TaskWorkspace recurring schedule integration", () => {
  it("loads and switches between recorded hourly rule, zero lag, empty history, and absent rule tasks", async () => {
    const projectId = "project_11111111111111111111111111111111";
    const actorId = "agent_11111111111111111111111111111111";
    const hourlyTaskId = "task_11111111111111111111111111111111";
    const zeroLagTaskId = "task_22222222222222222222222222222222";
    const emptyHistTaskId = "task_33333333333333333333333333333333";
    const absentRuleTaskId = "task_44444444444444444444444444444444";
    const childTaskId = "task_55555555555555555555555555555555";

    const tasks: JSONObject[] = [
      {
        id: hourlyTaskId,
        project_id: projectId,
        title: "Hourly 3431s Lag Parent",
        description: "Hourly recurring parent",
        acceptance_criteria: "Display rule and lag",
        status: "todo",
        priority: 2,
        importance: 2,
        assignee_id: actorId,
        repetitive: true,
        revision: 4,
        spec_generation: 1,
        result_generation: 0,
        created_at: 1797580000,
        updated_at: 1797587831,
      },
      {
        id: zeroLagTaskId,
        project_id: projectId,
        title: "Zero Lag Parent",
        description: "Zero lag parent",
        acceptance_criteria: "Display 0s lag",
        status: "todo",
        priority: 2,
        importance: 2,
        assignee_id: actorId,
        repetitive: true,
        revision: 2,
        spec_generation: 1,
        result_generation: 0,
        created_at: 1797580000,
        updated_at: 1797587800,
      },
      {
        id: emptyHistTaskId,
        project_id: projectId,
        title: "Empty History Parent",
        description: "Configured rule with zero generated occurrences",
        acceptance_criteria: "Display empty history",
        status: "todo",
        priority: 2,
        importance: 2,
        assignee_id: actorId,
        repetitive: true,
        revision: 2,
        spec_generation: 1,
        result_generation: 0,
        created_at: 1797580000,
        updated_at: 1797587700,
      },
      {
        id: absentRuleTaskId,
        project_id: projectId,
        title: "Absent Rule Parent",
        description: "Marker-only repetitive task without a rule",
        acceptance_criteria: "Display absent rule without inventing values",
        status: "todo",
        priority: 2,
        importance: 2,
        assignee_id: actorId,
        repetitive: true,
        revision: 1,
        spec_generation: 1,
        result_generation: 0,
        created_at: 1797580000,
        updated_at: 1797587600,
      },
      {
        id: childTaskId,
        project_id: projectId,
        title: "Hourly 3431s Lag Parent (2026-12-18 09:00 UTC)",
        description: "Generated child task",
        acceptance_criteria: "Done",
        status: "done",
        priority: 2,
        importance: 2,
        assignee_id: actorId,
        parent_id: hourlyTaskId,
        repetitive: false,
        revision: 2,
        spec_generation: 1,
        result_generation: 1,
        created_at: 1797587831,
        updated_at: 1797587831,
      },
    ];

    const recurrences: Record<string, JSONObject> = {
      [hourlyTaskId]: {
        task_id: hourlyTaskId,
        configured: true,
        eligible: true,
        rule: {
          cadence: "hourly",
          interval: 1,
          timezone: "UTC",
          hour: 0,
          minute: 0,
          missed_policy: "catch-up",
          max_catch_up: 1,
        },
        total_generated: 1,
      },
      [zeroLagTaskId]: {
        task_id: zeroLagTaskId,
        configured: true,
        eligible: true,
        rule: {
          cadence: "hourly",
          interval: 1,
          timezone: "UTC",
          hour: 0,
          minute: 0,
          missed_policy: "skip",
        },
        total_generated: 1,
      },
      [emptyHistTaskId]: {
        task_id: emptyHistTaskId,
        configured: true,
        eligible: true,
        rule: {
          cadence: "hourly",
          interval: 1,
          timezone: "America/Los_Angeles",
          hour: 0,
          minute: 0,
          missed_policy: "skip",
        },
        total_generated: 0,
      },
      [absentRuleTaskId]: {
        task_id: absentRuleTaskId,
        configured: false,
        eligible: false,
        blocked_code: "schedule-unconfigured",
        blocked_reason: "repetitive parent has no recurrence schedule configured; marker-only parents remain inert",
        total_generated: 0,
      },
      [childTaskId]: {
        task_id: childTaskId,
        configured: false,
        eligible: false,
        blocked_code: "not-repetitive",
        total_generated: 0,
      },
    };

    const occurrencesByTask: Record<string, JSONObject> = {
      [hourlyTaskId]: {
        items: [
          {
            id: "occurrence_11111111111111111111111111111111",
            parent_id: hourlyTaskId,
            period_key: "hourly:2026-12-18T09:00Z",
            label: "2026-12-18 09:00 UTC",
            child_task_id: childTaskId,
            status: "generated",
            scheduling_lag_seconds: 3431,
          },
        ],
      },
      [zeroLagTaskId]: {
        items: [
          {
            id: "occurrence_22222222222222222222222222222222",
            parent_id: zeroLagTaskId,
            period_key: "hourly:2026-12-18T10:00Z",
            label: "2026-12-18 10:00 UTC",
            status: "generated",
            scheduling_lag_seconds: 0,
          },
        ],
      },
      [emptyHistTaskId]: { items: [] },
      [absentRuleTaskId]: { items: [] },
      [childTaskId]: { items: [] },
    };

    const snapshot = {
      connected: true,
      preview: false,
      settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
      actor: {
        raw: { id: actorId, name: "SimFounder", mode: "manual", revision: 1, founder: true, active: true },
        id: actorId,
        name: "SimFounder",
        mode: "manual",
        revision: 1,
        founder: true,
        active: true,
      },
      availableCommands: [],
      unresolvedCount: 0,
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const jsonResponse = (payload: unknown) => ({
          ok: true,
          status: 200,
          json: async () => payload,
        });
        if (url.endsWith("/api/connection")) return jsonResponse({ ok: true, snapshot });
        if (url.endsWith("/api/filters")) return jsonResponse({ ok: true, items: [] });
        if (url.endsWith("/api/chats")) return jsonResponse({ ok: true, items: [] });
        if (url.endsWith("/api/chat/providers")) return jsonResponse({ ok: true, providers: [] });
        if (url.endsWith("/api/proposals")) return jsonResponse({ ok: true, items: [] });
        if (url.endsWith("/api/subscriptions")) return jsonResponse({ ok: true });
        if (url.endsWith("/api/query")) {
          const query = JSON.parse(String(init?.body ?? "{}")) as ReadQuery;
          let data: unknown = { items: [] };
          switch (query.kind) {
            case "agents":
              data = { items: [{ id: actorId, name: "SimFounder", mode: "manual", founder: true, active: true }] };
              break;
            case "projects":
              data = { items: [{ id: projectId, name: "MVP Test Project" }] };
              break;
            case "tasks":
              data = { items: tasks };
              break;
            case "taskSummary":
              data = { total: tasks.length, todo: 4, done: 1 };
              break;
            case "task":
              data = tasks.find((t) => t.id === query.id) ?? tasks[0];
              break;
            case "taskRecurrence":
              data = recurrences[query.id ?? ""] ?? { configured: false, total_generated: 0 };
              break;
            case "taskOccurrences":
              data = occurrencesByTask[query.id ?? ""] ?? { items: [] };
              break;
            default:
              data = { items: [] };
          }
          return jsonResponse({ ok: true, response: { data, warnings: [] } });
        }
        return jsonResponse({ ok: true });
      }),
    );
    vi.stubGlobal(
      "WebSocket",
      class {
        close() {}
      },
    );

    render(<App />);

    // Auto-selects the first assigned task: Hourly 3431s Lag Parent
    const card = await screen.findByTestId("recurring-schedule-card");
    await waitFor(() => {
      expect(card).toHaveTextContent("Cadence: hourly");
      expect(card).toHaveTextContent("Minute: :00");
      expect(card).toHaveTextContent("Timezone: UTC");
      expect(card).toHaveTextContent("Generated: 1");
      expect(card).toHaveTextContent("hourly:2026-12-18T09:00Z");
      expect(card).toHaveTextContent("3431s");
    });

    // Switch to Zero Lag Parent
    fireEvent.click(screen.getByRole("button", { name: /Zero Lag Parent/i }));
    await waitFor(() => {
      const updated = screen.getByTestId("recurring-schedule-card");
      expect(updated).toHaveTextContent("hourly:2026-12-18T10:00Z");
      expect(updated).toHaveTextContent("0s");
      expect(updated).toHaveTextContent("Generated: 1");
    });

    // Switch to Empty History Parent
    fireEvent.click(screen.getByRole("button", { name: /Empty History Parent/i }));
    await waitFor(() => {
      const updated = screen.getByTestId("recurring-schedule-card");
      expect(updated).toHaveTextContent("Timezone: America/Los_Angeles");
      expect(updated).toHaveTextContent("Generated: 0");
      expect(updated).toHaveTextContent("No occurrences recorded yet.");
      expect(within(updated).queryByRole("table")).not.toBeInTheDocument();
    });

    // Switch to Absent Rule Parent
    fireEvent.click(screen.getByRole("button", { name: /Absent Rule Parent/i }));
    await waitFor(() => {
      const updated = screen.getByTestId("recurring-schedule-card");
      expect(updated).toHaveTextContent("No recurrence rule configured.");
      expect(updated).toHaveTextContent("Generated: 0");
      expect(updated).toHaveTextContent("No occurrences recorded yet.");
      expect(updated).not.toHaveTextContent("Cadence:");
    });
  });
});
