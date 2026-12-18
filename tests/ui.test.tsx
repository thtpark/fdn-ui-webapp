import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { JSONObject } from "../shared/types";

const AGENT_ID = "agent_11111111111111111111111111111111";
const PROJECT_ID = "project_44444444444444444444444444444444";
const TASK_ID = "task_66666666666666666666666666666666";

interface MockRecurrenceHarness {
  task: JSONObject;
  recurrenceStatus: JSONObject;
  mutateCalls: Array<{ mutation: JSONObject; operationId?: string; draftKey?: string }>;
  nextConflict?: { serverRevision: number; serverRule: JSONObject };
  delayNextMutateMs?: number;
}

function createConnectedHarness(initialRule?: JSONObject): MockRecurrenceHarness {
  const scheduleRev = typeof initialRule?.revision === "number" ? initialRule.revision : 0;
  const task: JSONObject = {
    id: TASK_ID,
    title: "Recurring smoke check",
    project_id: PROJECT_ID,
    assignee_id: AGENT_ID,
    status: "todo",
    priority: 2,
    importance: 2,
    description: "Run recurring checks.",
    acceptance_criteria: "- All cadences save cleanly",
    revision: 4,
    spec_generation: 2,
    result_generation: 0,
    repetitive: true,
    created_at: 1797580800,
    updated_at: 1797580800,
    ...(initialRule ? { recurrence: initialRule } : {}),
  };

  const recurrenceStatus: JSONObject = {
    task_id: TASK_ID,
    configured: Boolean(initialRule),
    eligible: Boolean(initialRule),
    spec_generation: 2,
    schedule_revision: scheduleRev,
    project_epoch: 1,
    server_observed_at: 1797580900,
    pending_due_count: 0,
    total_generated: 0,
    reconcile_required: false,
    ...(initialRule ? { rule: initialRule } : {}),
  };

  const harness: MockRecurrenceHarness = {
    task,
    recurrenceStatus,
    mutateCalls: [],
  };

  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    actor: {
      id: AGENT_ID,
      name: "Founder",
      mode: "manual",
      revision: 1,
      founder: true,
      active: true,
      raw: {},
    },
    availableCommands: ["task change", "task recurrence"],
    unresolvedCount: 0,
  };

  const jsonResponse = (payload: unknown, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });

  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
    },
  );

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url === "/api/connection") {
        return jsonResponse({ ok: true, snapshot });
      }
      if (url === "/api/proposals") {
        return jsonResponse({ ok: true, items: [] });
      }
      if (url === "/api/saved-filters" || url === "/api/chat/conversations") {
        return jsonResponse({ ok: true, items: [] });
      }
      if (url === "/api/chat/providers") {
        return jsonResponse({ ok: true, providers: [] });
      }
      if (url === "/api/subscriptions") {
        return jsonResponse({ ok: true });
      }
      if (url.startsWith("/api/drafts")) {
        if (method === "GET") return jsonResponse({ ok: true, draft: null });
        return jsonResponse({ ok: true });
      }
      if (url === "/api/query") {
        const kind = String(parsedBody.kind ?? "");
        if (kind === "tasks") {
          return jsonResponse({ ok: true, response: { data: { items: [harness.task] }, warnings: [] } });
        }
        if (kind === "task") {
          return jsonResponse({ ok: true, response: { data: { ...harness.task }, warnings: [] } });
        }
        if (kind === "taskRecurrence") {
          return jsonResponse({
            ok: true,
            response: { data: { ...harness.recurrenceStatus }, warnings: [] },
          });
        }
        if (kind === "taskSummary") {
          return jsonResponse({
            ok: true,
            response: { data: { total: 1, todo: 1, backlog: 0, in_progress: 0, awaiting_verification: 0, done: 0 }, warnings: [] },
          });
        }
        if (kind === "agents") {
          return jsonResponse({
            ok: true,
            response: { data: { items: [{ id: AGENT_ID, name: "Founder", mode: "manual", founder: true, active: true }] }, warnings: [] },
          });
        }
        if (kind === "projects") {
          return jsonResponse({
            ok: true,
            response: { data: { items: [{ id: PROJECT_ID, name: "MVP", revision: 1 }] }, warnings: [] },
          });
        }
        return jsonResponse({ ok: true, response: { data: { items: [] }, warnings: [] } });
      }
      if (url === "/api/mutate") {
        if (harness.delayNextMutateMs) {
          const delay = harness.delayNextMutateMs;
          harness.delayNextMutateMs = undefined;
          await new Promise((r) => setTimeout(r, delay));
        }
        const mutation = parsedBody.mutation as JSONObject;
        harness.mutateCalls.push({
          mutation,
          operationId: typeof parsedBody.operationId === "string" ? parsedBody.operationId : undefined,
          draftKey: typeof parsedBody.draftKey === "string" ? parsedBody.draftKey : undefined,
        });

        if (harness.nextConflict) {
          const { serverRevision, serverRule } = harness.nextConflict;
          harness.nextConflict = undefined;
          harness.task = { ...harness.task, revision: serverRevision, recurrence: serverRule };
          harness.recurrenceStatus = {
            ...harness.recurrenceStatus,
            configured: true,
            schedule_revision:
              typeof serverRule.revision === "number" ? serverRule.revision : 2,
            rule: serverRule,
          };
          return jsonResponse(
            {
              ok: false,
              error: {
                code: "conflict",
                message: "revision changed; read current state before deciding again",
                retryable: false,
              },
              snapshot,
            },
            400,
          );
        }

        const body = mutation.body as JSONObject;
        const sentRule = body.recurrence as JSONObject;
        const prevSchedRev =
          typeof harness.recurrenceStatus.schedule_revision === "number"
            ? harness.recurrenceStatus.schedule_revision
            : 0;
        const nextSchedRev = prevSchedRev + 1;
        const savedRule: JSONObject = { ...sentRule, revision: nextSchedRev };
        const nextRev = (typeof harness.task.revision === "number" ? harness.task.revision : 1) + 1;
        harness.task = {
          ...harness.task,
          revision: nextRev,
          recurrence: savedRule,
        };
        harness.recurrenceStatus = {
          ...harness.recurrenceStatus,
          configured: true,
          eligible: true,
          schedule_revision: nextSchedRev,
          rule: savedRule,
        };

        return jsonResponse({
          ok: true,
          response: { data: harness.task, operation_id: parsedBody.operationId ?? "ui_op", warnings: [] },
          proposal: { id: parsedBody.operationId ?? "ui_op", state: "accepted", result: harness.task },
          snapshot,
        });
      }

      return jsonResponse({ ok: true });
    }),
  );

  return harness;
}

async function openRecurringTaskScheduleModal() {
  const row = await screen.findByText("Recurring smoke check");
  fireEvent.click(row);
  const configureBtn = await screen.findByRole("button", { name: "Configure schedule" });
  fireEvent.click(configureBtn);
  await screen.findByText(/Configure recurring schedule/i);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Foundation React UI", () => {
  it("renders Connection workspace with localhost-only boundary and Preview Mode button", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          snapshot: {
            connected: false,
            preview: false,
            settings: { executable: "/usr/local/bin/agent-cli", configuration: "" },
            availableCommands: [],
            unresolvedCount: 0,
          },
        }),
      })),
    );
    vi.stubGlobal("WebSocket", class {
      close() {}
    });

    render(<App />);

    expect(screen.getByText("Localhost-only security boundary:")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Launch Preview Mode/i })).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-tasks")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-messages")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-agents")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-library")).toBeInTheDocument();
  });

  it("configures hourly, daily, weekly, and monthly typed rules, saves once, and reads back the same rule", async () => {
    const harness = createConnectedHarness({
      cadence: "hourly",
      interval: 1,
      timezone: "UTC",
      hour: 0,
      minute: 10,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 1,
    });

    render(<App />);
    await openRecurringTaskScheduleModal();

    // Reads back initial hourly rule
    expect(screen.getByLabelText("Cadence")).toHaveValue("hourly");
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("UTC");
    expect(screen.getByLabelText("Minute past hour (0-59)")).toHaveValue("10");
    expect(screen.queryByLabelText("Local time (24h HH:MM)")).not.toBeInTheDocument();

    // 1) Save hourly (with rapid double-click to ensure single save)
    harness.delayNextMutateMs = 40;
    fireEvent.change(screen.getByLabelText(/Interval/i), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Minute past hour (0-59)"), { target: { value: "25" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Set hourly rule" } });

    const publishBtn = screen.getByRole("button", { name: "Publish" });
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    expect(harness.mutateCalls).toHaveLength(1);
    expect(harness.mutateCalls[0].mutation).toEqual({
      kind: "taskChange",
      target: TASK_ID,
      revision: 4,
      body: {
        kind: "recurrence",
        recurrence: {
          cadence: "hourly",
          interval: 2,
          timezone: "UTC",
          hour: 0,
          minute: 25,
          first_eligible_at: 1797580800,
          missed_policy: "skip",
          edit_effect: "next-period",
        },
        reason: "Set hourly rule",
      },
    });

    // Reopen and verify exact read-back + bumped revision 5
    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 5");
    expect(screen.getByLabelText("Cadence")).toHaveValue("hourly");
    expect(screen.getByLabelText(/Interval/i)).toHaveValue("2");
    expect(screen.getByLabelText("Minute past hour (0-59)")).toHaveValue("25");

    // 2) Switch to daily with catch-up
    fireEvent.change(screen.getByLabelText("Cadence"), { target: { value: "daily" } });
    fireEvent.change(screen.getByLabelText(/Interval/i), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Timezone (IANA)"), { target: { value: "America/Los_Angeles" } });
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "09:30" } });
    fireEvent.change(screen.getByLabelText("Missed periods"), { target: { value: "catch-up" } });
    fireEvent.change(screen.getByLabelText("Max catch-up periods (1-32)"), { target: { value: "3" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Set daily rule" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    expect(harness.mutateCalls).toHaveLength(2);
    expect(harness.mutateCalls[1].mutation).toEqual({
      kind: "taskChange",
      target: TASK_ID,
      revision: 5,
      body: {
        kind: "recurrence",
        recurrence: {
          cadence: "daily",
          interval: 1,
          timezone: "America/Los_Angeles",
          hour: 9,
          minute: 30,
          first_eligible_at: 1797580800,
          missed_policy: "catch-up",
          max_catch_up: 3,
          edit_effect: "next-period",
        },
        reason: "Set daily rule",
      },
    });

    // Reopen and read back daily, then switch to weekly
    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 6");
    expect(screen.getByLabelText("Cadence")).toHaveValue("daily");
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("America/Los_Angeles");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("09:30");
    expect(screen.getByLabelText("Missed periods")).toHaveValue("catch-up");
    expect(screen.getByLabelText("Max catch-up periods (1-32)")).toHaveValue("3");

    // 3) Weekly Mon/Wed/Fri
    fireEvent.change(screen.getByLabelText("Cadence"), { target: { value: "weekly" } });
    fireEvent.change(screen.getByLabelText("Timezone (IANA)"), { target: { value: "Europe/London" } });
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "14:45" } });
    fireEvent.change(screen.getByLabelText("Missed periods"), { target: { value: "skip" } });
    fireEvent.click(screen.getByLabelText("Wednesday (3)"));
    fireEvent.click(screen.getByLabelText("Friday (5)"));
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Set weekly rule" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    expect(harness.mutateCalls).toHaveLength(3);
    expect(harness.mutateCalls[2].mutation.body).toEqual({
      kind: "recurrence",
      recurrence: {
        cadence: "weekly",
        interval: 1,
        timezone: "Europe/London",
        hour: 14,
        minute: 45,
        weekdays: [1, 3, 5],
        first_eligible_at: 1797580800,
        missed_policy: "skip",
        edit_effect: "next-period",
      },
      reason: "Set weekly rule",
    });

    // Reopen and read back weekly, then switch to monthly
    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 7");
    expect(screen.getByLabelText("Cadence")).toHaveValue("weekly");
    expect(screen.getByLabelText("ISO weekdays (1=Mon..7=Sun)")).toHaveValue("1, 3, 5");

    // 4) Monthly day 31
    fireEvent.change(screen.getByLabelText("Cadence"), { target: { value: "monthly" } });
    fireEvent.change(screen.getByLabelText("Timezone (IANA)"), { target: { value: "Asia/Tokyo" } });
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "08:05" } });
    fireEvent.change(screen.getByLabelText("Day of month (1-31)"), { target: { value: "31" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Set monthly rule" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    expect(harness.mutateCalls).toHaveLength(4);
    expect(harness.mutateCalls[3].mutation.body).toEqual({
      kind: "recurrence",
      recurrence: {
        cadence: "monthly",
        interval: 1,
        timezone: "Asia/Tokyo",
        hour: 8,
        minute: 5,
        month_day: 31,
        first_eligible_at: 1797580800,
        missed_policy: "skip",
        edit_effect: "next-period",
      },
      reason: "Set monthly rule",
    });

    // Reopen and confirm exact monthly read-back
    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 8");
    expect(screen.getByLabelText("Cadence")).toHaveValue("monthly");
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("Asia/Tokyo");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("08:05");
    expect(screen.getByLabelText("Day of month (1-31)")).toHaveValue("31");
  });

  it("blocks missing reasons and invalid weekday, time, month_day, and timezone inputs with zero mutations", async () => {
    const harness = createConnectedHarness(); // Unconfigured repetitive task also opens Configure schedule
    render(<App />);
    await openRecurringTaskScheduleModal();

    // Missing reason
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/change reason is required/i)).toBeInTheDocument();
    expect(harness.mutateCalls).toHaveLength(0);

    // Provide valid reason, then test invalid weekday inputs
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Validation test" } });
    fireEvent.change(screen.getByLabelText("Cadence"), { target: { value: "weekly" } });

    // Empty weekdays (unchecking Monday)
    fireEvent.click(screen.getByLabelText("Monday (1)"));
    expect(screen.getByLabelText("ISO weekdays (1=Mon..7=Sun)")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/at least one ISO weekday/i)).toBeInTheDocument();

    // Out-of-range weekday 8
    fireEvent.change(screen.getByLabelText("ISO weekdays (1=Mon..7=Sun)"), { target: { value: "8" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/out of range/i)).toBeInTheDocument();

    // Duplicate weekday 1, 1
    fireEvent.change(screen.getByLabelText("ISO weekdays (1=Mon..7=Sun)"), { target: { value: "1, 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/Duplicate weekday/i)).toBeInTheDocument();

    // Invalid daily/weekly time
    fireEvent.change(screen.getByLabelText("ISO weekdays (1=Mon..7=Sun)"), { target: { value: "1" } });
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "25:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/hour must be between 00 and 23/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "09:60" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/minute must be between 00 and 59/i)).toBeInTheDocument();

    // Invalid hourly minute
    fireEvent.change(screen.getByLabelText("Cadence"), { target: { value: "hourly" } });
    fireEvent.change(screen.getByLabelText("Minute past hour (0-59)"), { target: { value: "60" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/Hourly minute must be between 0 and 59/i)).toBeInTheDocument();

    // Invalid monthly day
    fireEvent.change(screen.getByLabelText("Cadence"), { target: { value: "monthly" } });
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "09:00" } });
    fireEvent.change(screen.getByLabelText("Day of month (1-31)"), { target: { value: "32" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/Day of month must be between 1 and 31/i)).toBeInTheDocument();

    // Invalid timezone
    fireEvent.change(screen.getByLabelText("Day of month (1-31)"), { target: { value: "15" } });
    fireEvent.change(screen.getByLabelText("Timezone (IANA)"), { target: { value: "Mars/Olympus" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/Unknown IANA timezone/i)).toBeInTheDocument();

    expect(harness.mutateCalls).toHaveLength(0);
  });

  it("shows stale conflicts with the newer server rule without replacing it and reloads cleanly on request", async () => {
    const harness = createConnectedHarness({
      cadence: "weekly",
      interval: 1,
      timezone: "UTC",
      hour: 9,
      minute: 0,
      weekdays: [1],
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 1,
    });

    const newerServerRule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "Europe/London",
      hour: 16,
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 2,
    };

    render(<App />);
    await openRecurringTaskScheduleModal();

    // Simulate another actor updating the task to revision 5 with newerServerRule
    harness.nextConflict = { serverRevision: 5, serverRule: newerServerRule };

    fireEvent.change(screen.getByLabelText("Cadence"), { target: { value: "monthly" } });
    fireEvent.change(screen.getByLabelText("Day of month (1-31)"), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Stale edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    // Conflict alert renders showing stale rev 4 vs server rev 5 and the newer server rule
    const banner = await screen.findByTestId("recurrence-conflict-banner");
    expect(within(banner).getByText(/Schedule conflict/i)).toBeInTheDocument();
    expect(within(banner).getByText(/opened at revision 4, current server revision 5/i)).toBeInTheDocument();
    expect(
      within(banner).getByText(/Daily \(every day at 16:45 Europe\/London\)/i),
    ).toBeInTheDocument();

    // Modal stays open, user's draft is preserved, and Publish is disabled so the newer rule cannot be replaced
    expect(screen.getByLabelText("Cadence")).toHaveValue("monthly");
    expect(screen.getByLabelText("Day of month (1-31)")).toHaveValue("10");
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
    expect(harness.recurrenceStatus.rule).toEqual(newerServerRule);

    // Click Reload latest schedule -> form loads rev 5 Europe/London rule and clears conflict
    fireEvent.click(within(banner).getByRole("button", { name: "Reload latest schedule" }));
    await waitFor(() => {
      expect(screen.queryByTestId("recurrence-conflict-banner")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Expected revision: 5")).toBeInTheDocument();
    expect(screen.getByLabelText("Cadence")).toHaveValue("daily");
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("Europe/London");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("16:45");
    expect(screen.getByRole("button", { name: "Publish" })).toBeEnabled();

    // Deliberate update at rev 5 now succeeds
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "17:15" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
      target: { value: "Adjust London daily schedule after reviewing rev 5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    expect(harness.mutateCalls).toHaveLength(2);
    expect(harness.mutateCalls[1].mutation.revision).toBe(5);
    expect(harness.recurrenceStatus.rule).toEqual({
      ...newerServerRule,
      hour: 17,
      minute: 15,
      revision: 3,
    });
  });
});
