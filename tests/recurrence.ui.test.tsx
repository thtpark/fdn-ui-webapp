import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { JSONObject, JSONValue } from "../shared/types";

const AGENT_ID = "agent_11111111111111111111111111111111";
const PROJECT_ID = "project_44444444444444444444444444444444";
const TASK_ID = "task_66666666666666666666666666666666";

interface MockRecurrenceHarness {
  task: JSONObject;
  recurrenceStatus: JSONObject;
  drafts: Record<string, JSONValue>;
  mutateCalls: Array<{ mutation: JSONObject; operationId?: string; draftKey?: string }>;
  nextConflict?: { serverRevision: number; serverRule: JSONObject };
  delayNextMutateMs?: number;
  failTaskQuery?: string;
  failNextDraftSave?: string;
  overrideTaskResponse?: JSONObject;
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
    drafts: {},
    mutateCalls: [],
  };

  const snapshot = {
    connected: true,
    preview: false,
    settings: { executable: "/usr/bin/agent-cli", configuration: "" },
    binding: {
      instance_id: "inst_recurrence_test",
      agent_id: AGENT_ID,
      device_id: "dev_recurrence_test",
      generation: 1,
    },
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
        const parsedUrl = new URL(url, "http://127.0.0.1");
        if (method === "GET") {
          const key = parsedUrl.searchParams.get("key") ?? "";
          return jsonResponse({
            ok: true,
            draft: Object.prototype.hasOwnProperty.call(harness.drafts, key)
              ? harness.drafts[key]
              : null,
          });
        }
        if (method === "PUT") {
          if (harness.failNextDraftSave) {
            const msg = harness.failNextDraftSave;
            harness.failNextDraftSave = undefined;
            return jsonResponse(
              { ok: false, error: { code: "internal", message: msg, retryable: true } },
              500,
            );
          }
          const key = String(parsedBody.key ?? "");
          if (key) {
            harness.drafts[key] = parsedBody.value as JSONValue;
          }
          return jsonResponse({ ok: true });
        }
        if (method === "DELETE") {
          const key = parsedUrl.searchParams.get("key") ?? "";
          if (key) {
            delete harness.drafts[key];
          }
          return jsonResponse({ ok: true });
        }
        return jsonResponse({ ok: true });
      }
      if (url === "/api/query") {
        const kind = String(parsedBody.kind ?? "");
        if (kind === "tasks") {
          return jsonResponse({ ok: true, response: { data: { items: [harness.task] }, warnings: [] } });
        }
        if (kind === "task") {
          if (harness.failTaskQuery) {
            return jsonResponse(
              {
                ok: false,
                error: { code: "internal", message: harness.failTaskQuery, retryable: true },
              },
              500,
            );
          }
          const taskData = harness.overrideTaskResponse ?? harness.task;
          return jsonResponse({ ok: true, response: { data: { ...taskData }, warnings: [] } });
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

        const draftKey = typeof parsedBody.draftKey === "string" ? parsedBody.draftKey : undefined;
        if (draftKey) {
          delete harness.drafts[draftKey];
        }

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

async function openRecurringTaskScheduleModal(waitForSnapshot = true) {
  const row = await screen.findByText("Recurring smoke check");
  fireEvent.click(row);
  const configureBtn = await screen.findByRole("button", { name: "Configure schedule" });
  fireEvent.click(configureBtn);
  await screen.findByText(/Configure recurring schedule/i);
  if (waitForSnapshot) {
    await screen.findByText(/Expected revision:/i);
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Recurring schedule editor UI", () => {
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
  }, 15_000);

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
  }, 15_000);

  it("uses rule and revision from the same task snapshot on open and reload even when taskRecurrence is stale", async () => {
    const rev5Rule: JSONObject = {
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
    const rev6Rule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "Europe/London",
      hour: 20,
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 3,
    };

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

    // Mismatched responses on open: task is already at rev 6 (20:45) while taskRecurrence still reports stale 16:45
    harness.task = { ...harness.task, revision: 6, recurrence: rev6Rule };
    harness.recurrenceStatus = {
      ...harness.recurrenceStatus,
      configured: true,
      schedule_revision: 2,
      rule: rev5Rule,
    };

    render(<App />);
    await openRecurringTaskScheduleModal();

    expect(screen.getByText("Expected revision: 6")).toBeInTheDocument();
    expect(screen.getByLabelText("Cadence")).toHaveValue("daily");
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("Europe/London");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("20:45");
    expect(screen.getByRole("button", { name: "Publish" })).toBeEnabled();

    // Trigger conflict at rev 6 (server moves to rev 7 with 16:45), then concurrently advance task to rev 8 (22:15)
    // while taskRecurrence stays stuck on rev 7's 16:45 before clicking Reload latest schedule.
    const rev8Rule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "America/New_York",
      hour: 22,
      minute: 15,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 4,
    };
    harness.nextConflict = { serverRevision: 7, serverRule: rev5Rule };
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "21:00" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Update London time" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    const banner = await screen.findByTestId("recurrence-conflict-banner");
    expect(within(banner).getByText(/opened at revision 6, current server revision 7/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();

    // Concurrent update advances task to rev 8 (22:15 America/New_York), while taskRecurrence stays stale at 16:45 Europe/London
    harness.task = { ...harness.task, revision: 8, recurrence: rev8Rule };
    harness.recurrenceStatus = {
      ...harness.recurrenceStatus,
      configured: true,
      schedule_revision: 2,
      rule: rev5Rule,
    };

    fireEvent.click(within(banner).getByRole("button", { name: "Reload latest schedule" }));
    await waitFor(() => {
      expect(screen.queryByTestId("recurrence-conflict-banner")).not.toBeInTheDocument();
    });

    // Editor MUST pair rev 8 with rev 8's 22:15 America/New_York rule (never 16:45 from stale taskRecurrence)
    expect(screen.getByText("Expected revision: 8")).toBeInTheDocument();
    expect(screen.getByLabelText("Cadence")).toHaveValue("daily");
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("America/New_York");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("22:15");
    expect(screen.getByRole("button", { name: "Publish" })).toBeEnabled();
  }, 15_000);

  it("keeps publishing disabled when the task snapshot is unavailable on open or reload", async () => {
    const initialRule: JSONObject = {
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
    };
    const harness = createConnectedHarness(initialRule);
    harness.failTaskQuery = "task snapshot unavailable";

    render(<App />);
    await openRecurringTaskScheduleModal(false);

    // Snapshot unavailable on open -> error banner shown, Publish & Keep draft disabled, zero mutations
    const unavailableBanner = await screen.findByTestId("recurrence-snapshot-error");
    expect(within(unavailableBanner).getByText(/task snapshot unavailable/i)).toBeInTheDocument();
    expect(screen.queryByText(/Expected revision:/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Keep draft/i })).toBeDisabled();

    // Even if task returns a malformed response missing revision, Publish stays disabled
    harness.failTaskQuery = undefined;
    harness.overrideTaskResponse = { id: TASK_ID, repetitive: true, recurrence: initialRule };
    fireEvent.click(within(unavailableBanner).getByRole("button", { name: "Reload latest schedule" }));
    expect(await screen.findByText(/missing a valid revision/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();

    // Restore valid snapshot -> reload succeeds and enables Publish
    harness.overrideTaskResponse = undefined;
    fireEvent.click(within(screen.getByTestId("recurrence-snapshot-error")).getByRole("button", { name: "Reload latest schedule" }));
    await screen.findByText("Expected revision: 4");
    expect(screen.queryByTestId("recurrence-snapshot-error")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeEnabled();

    // Trigger conflict, then fail reload -> conflict banner stays open and Publish remains disabled
    const newerRule: JSONObject = {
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
    harness.nextConflict = { serverRevision: 5, serverRule: newerRule };
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "10:15" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Conflict check" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    const conflictBanner = await screen.findByTestId("recurrence-conflict-banner");
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();

    // Fail task query during reload (even though taskRecurrence succeeds and cache still holds previous task)
    harness.failTaskQuery = "reload snapshot failed";
    fireEvent.click(within(conflictBanner).getByRole("button", { name: "Reload latest schedule" }));
    expect(await within(conflictBanner).findByText(/reload snapshot failed/i)).toBeInTheDocument();
    expect(screen.getByTestId("recurrence-conflict-banner")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();

    // Mismatched task ID response during reload also keeps conflict open and Publish disabled
    harness.failTaskQuery = undefined;
    harness.overrideTaskResponse = {
      id: "task_99999999999999999999999999999999",
      revision: 6,
      repetitive: true,
      recurrence: newerRule,
    };
    fireEvent.click(within(screen.getByTestId("recurrence-conflict-banner")).getByRole("button", { name: "Reload latest schedule" }));
    expect(
      await within(screen.getByTestId("recurrence-conflict-banner")).findByText(
        /missing valid task revision or schedule/i,
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId("recurrence-conflict-banner")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
    expect(harness.mutateCalls).toHaveLength(1);

    // Once task snapshot becomes valid again, Reload latest schedule recovers cleanly
    harness.overrideTaskResponse = undefined;
    fireEvent.click(within(screen.getByTestId("recurrence-conflict-banner")).getByRole("button", { name: "Reload latest schedule" }));
    await waitFor(() => {
      expect(screen.queryByTestId("recurrence-conflict-banner")).not.toBeInTheDocument();
    });
    expect(screen.getByText("Expected revision: 5")).toBeInTheDocument();
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("16:45");
    expect(screen.getByRole("button", { name: "Publish" })).toBeEnabled();
  }, 15_000);

  it("checks saved drafts against their original revision before restoring and ignores stale or revisionless drafts", async () => {
    const initialRule: JSONObject = {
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
    };
    const harness = createConnectedHarness(initialRule);

    render(<App />);
    await openRecurringTaskScheduleModal();

    // Edit at rev 4 and save draft
    fireEvent.change(screen.getByLabelText("Cadence"), { target: { value: "monthly" } });
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "11:30" } });
    fireEvent.change(screen.getByLabelText("Day of month (1-31)"), { target: { value: "12" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Draft saved at rev 4" } });
    fireEvent.click(screen.getByRole("button", { name: /Keep draft/i }));

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    const savedDraft = harness.drafts[`taskRecurrence:${TASK_ID}`] as JSONObject;
    expect(savedDraft.originalRevision).toBe(4);
    expect(savedDraft.originalTaskId).toBe(TASK_ID);

    // Reopen at same revision 4 -> draft restores cleanly
    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 4");
    expect(screen.getByText(/Restored unpublished private draft/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Cadence")).toHaveValue("monthly");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("11:30");
    expect(screen.getByLabelText("Day of month (1-31)")).toHaveValue("12");
    expect(screen.getByLabelText(/Non-secret reason/i)).toHaveValue("Draft saved at rev 4");

    // Close keeping draft at rev 4, then advance task on server to rev 5 with a newer rule
    fireEvent.click(screen.getByRole("button", { name: /Keep draft/i }));
    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });

    const rev5Rule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "America/New_York",
      hour: 18,
      minute: 20,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 2,
    };
    harness.task = { ...harness.task, revision: 5, recurrence: rev5Rule };
    harness.recurrenceStatus = {
      ...harness.recurrenceStatus,
      configured: true,
      schedule_revision: 2,
      rule: rev5Rule,
    };

    // Reopen at rev 5 -> stale rev 4 draft MUST be ignored; server rev 5 rule stays intact
    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 5");
    const staleNotice = await screen.findByTestId("recurrence-stale-draft-notice");
    expect(within(staleNotice).getByText(/from revision 4 because the task is now at revision 5/i)).toBeInTheDocument();
    expect(screen.queryByText(/Restored unpublished private draft/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Cadence")).toHaveValue("daily");
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("America/New_York");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("18:20");
    expect(screen.getByLabelText(/Non-secret reason/i)).toHaveValue("");

    // Discard stale draft removes it and clears notice
    fireEvent.click(within(staleNotice).getByRole("button", { name: "Discard stale draft" }));
    await waitFor(() => {
      expect(screen.queryByTestId("recurrence-stale-draft-notice")).not.toBeInTheDocument();
    });
    expect(harness.drafts[`taskRecurrence:${TASK_ID}`]).toBeUndefined();

    // Close and seed a legacy revisionless draft -> must also be ignored on reopen
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    harness.drafts[`taskRecurrence:${TASK_ID}`] = {
      recurrenceForm: { cadence: "hourly", hourlyMinute: "55" },
      reason: "Legacy draft without revision",
    };

    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 5");
    const legacyNotice = await screen.findByTestId("recurrence-stale-draft-notice");
    expect(within(legacyNotice).getByText(/without an original task revision/i)).toBeInTheDocument();
    expect(screen.queryByText(/Restored unpublished private draft/i)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Cadence")).toHaveValue("daily");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("18:20");
    expect(screen.getByLabelText(/Non-secret reason/i)).toHaveValue("");
    expect(harness.mutateCalls).toHaveLength(0);
  }, 15_000);

  it("preserves unsupported browser timezones such as America/Coyhaique across pause-only edits and drafts", async () => {
    const coyhaiqueRule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "America/Coyhaique",
      hour: 16,
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      paused: false,
      revision: 3,
    };
    const harness = createConnectedHarness(coyhaiqueRule);
    harness.task = { ...harness.task, revision: 8, recurrence: coyhaiqueRule };
    harness.recurrenceStatus = {
      ...harness.recurrenceStatus,
      configured: true,
      schedule_revision: 3,
      rule: coyhaiqueRule,
    };

    render(<App />);
    await openRecurringTaskScheduleModal();

    // Must preserve America/Coyhaique verbatim instead of substituting UTC
    expect(screen.getByText("Expected revision: 8")).toBeInTheDocument();
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("America/Coyhaique");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("16:45");
    expect(screen.getByLabelText("Paused")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Publish" })).toBeEnabled();

    // Pause-only edit keeps America/Coyhaique and all other fields intact
    fireEvent.click(screen.getByLabelText("Paused"));
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
      target: { value: "Pause Coyhaique daily schedule" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });

    expect(harness.mutateCalls).toHaveLength(1);
    expect(harness.mutateCalls[0].mutation.revision).toBe(8);
    expect(harness.mutateCalls[0].mutation.body).toEqual({
      kind: "recurrence",
      recurrence: {
        cadence: "daily",
        interval: 1,
        timezone: "America/Coyhaique",
        hour: 16,
        minute: 45,
        first_eligible_at: 1797580800,
        missed_policy: "skip",
        edit_effect: "next-period",
        paused: true,
      },
      reason: "Pause Coyhaique daily schedule",
    });

    // Reopen at rev 9: saved rule reads back with America/Coyhaique + paused: true
    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 9");
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("America/Coyhaique");
    expect(screen.getByLabelText("Paused")).toBeChecked();

    // Editing timezone to a bogus value is still blocked with 0 extra RPCs
    fireEvent.change(screen.getByLabelText("Timezone (IANA)"), { target: { value: "Mars/Olympus" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Bad tz edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    expect(await screen.findByText(/Unknown IANA timezone/i)).toBeInTheDocument();
    expect(harness.mutateCalls).toHaveLength(1);

    // Restoring America/Coyhaique, saving a draft, reopening at rev 9, and unpausing still preserves America/Coyhaique
    fireEvent.change(screen.getByLabelText("Timezone (IANA)"), { target: { value: "America/Coyhaique" } });
    fireEvent.click(screen.getByLabelText("Paused"));
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Resume Coyhaique schedule" } });
    fireEvent.click(screen.getByRole("button", { name: /Keep draft/i }));
    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });

    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 9");
    expect(screen.getByText(/Restored unpublished private draft/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Timezone (IANA)")).toHaveValue("America/Coyhaique");
    expect(screen.getByLabelText("Paused")).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    expect(harness.mutateCalls).toHaveLength(2);
    expect((harness.mutateCalls[1].mutation.body as JSONObject).recurrence).toEqual({
      cadence: "daily",
      interval: 1,
      timezone: "America/Coyhaique",
      hour: 16,
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
    });
  }, 15_000);

  it("blocks publishing when an existing server rule is incomplete or unrepresentable on open and conflict reload", async () => {
    const missingHourRule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "UTC",
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 2,
    };
    const harness = createConnectedHarness(missingHourRule);
    harness.task = { ...harness.task, revision: 8, recurrence: missingHourRule };

    render(<App />);
    await openRecurringTaskScheduleModal(false);

    // Missing hour must block publishing and NEVER fabricate 09:45
    const errorBanner = await screen.findByTestId("recurrence-snapshot-error");
    expect(within(errorBanner).getByText(/missing a valid hour \(0-23\)/i)).toBeInTheDocument();
    expect(screen.queryByDisplayValue("09:45")).not.toBeInTheDocument();
    expect(screen.queryByText(/Expected revision:/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Keep draft/i })).toBeDisabled();
    expect(harness.mutateCalls).toHaveLength(0);

    // Existing rule with unknown future server field also stays blocked on reload
    harness.task = {
      ...harness.task,
      revision: 8,
      recurrence: {
        cadence: "daily",
        interval: 1,
        timezone: "UTC",
        hour: 16,
        minute: 45,
        first_eligible_at: 1797580800,
        missed_policy: "skip",
        edit_effect: "next-period",
        blackout_dates: ["2027-01-01"],
        revision: 2,
      },
    };
    fireEvent.click(within(errorBanner).getByRole("button", { name: "Reload latest schedule" }));
    const unknownFieldBanner = await screen.findByTestId("recurrence-snapshot-error");
    expect(
      await within(unknownFieldBanner).findByText(/unsupported field "blackout_dates"/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();

    // Once the server returns a complete rule, Reload latest schedule recovers cleanly
    const validRule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "Europe/London",
      hour: 16,
      minute: 45,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 3,
    };
    harness.task = { ...harness.task, revision: 8, recurrence: validRule };
    fireEvent.click(
      within(unknownFieldBanner).getByRole("button", {
        name: "Reload latest schedule",
      }),
    );
    await screen.findByText("Expected revision: 8");
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("16:45");
    expect(screen.getByRole("button", { name: "Publish" })).toBeEnabled();

    // If a conflict refresh returns an incomplete server rule (missing hour), keep conflict open and Publish disabled
    harness.nextConflict = { serverRevision: 9, serverRule: missingHourRule };
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "17:00" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), { target: { value: "Update London daily time" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));

    const conflictBanner = await screen.findByTestId("recurrence-conflict-banner");
    expect(within(conflictBanner).getByText(/missing a valid hour \(0-23\)/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();

    // Clicking Reload latest schedule against the still-incomplete rev 9 rule keeps conflict open and Publish disabled
    fireEvent.click(within(conflictBanner).getByRole("button", { name: "Reload latest schedule" }));
    expect(
      await within(screen.getByTestId("recurrence-conflict-banner")).findByText(/missing a valid hour \(0-23\)/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Publish" })).toBeDisabled();
    expect(harness.mutateCalls).toHaveLength(1);
  }, 15_000);

  it("blocks invalid calendar dates, times, and offsets for First eligible and Until with zero mutations and round-trips valid offsets", async () => {
    const initialRule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "UTC",
      hour: 9,
      minute: 0,
      first_eligible_at: 1797580800,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 1,
    };
    const harness = createConnectedHarness(initialRule);

    render(<App />);
    await openRecurringTaskScheduleModal();

    const firstEligibleInput = screen.getByLabelText(/First eligible/i);
    const untilInput = screen.getByLabelText(/Until/i);
    const reasonInput = screen.getByLabelText(/Non-secret reason/i);
    const publishBtn = screen.getByRole("button", { name: "Publish" });

    fireEvent.change(reasonInput, { target: { value: "Validate offset timestamp boundaries" } });

    // Invalid First eligible with numeric offset (Feb 30 +02:00 must NEVER roll to Mar 2)
    fireEvent.change(firstEligibleInput, { target: { value: "2026-02-30T10:00:00+02:00" } });
    fireEvent.click(publishBtn);
    expect(await screen.findByText(/First eligible timestamp contains an invalid calendar date or time/i)).toBeInTheDocument();
    expect(harness.mutateCalls).toHaveLength(0);

    // Invalid First eligible time with numeric offset (24:00:00+02:00)
    fireEvent.change(firstEligibleInput, { target: { value: "2026-12-18T24:00:00+02:00" } });
    fireEvent.click(publishBtn);
    expect(await screen.findByText(/First eligible timestamp contains an invalid calendar date or time/i)).toBeInTheDocument();
    expect(harness.mutateCalls).toHaveLength(0);

    // Invalid First eligible offset (+24:00)
    fireEvent.change(firstEligibleInput, { target: { value: "2026-12-18T10:00:00+24:00" } });
    fireEvent.click(publishBtn);
    expect(await screen.findByText(/First eligible timestamp contains an invalid UTC offset/i)).toBeInTheDocument();
    expect(harness.mutateCalls).toHaveLength(0);

    // Valid First eligible, invalid Until with numeric offset (Feb 30 -05:00)
    fireEvent.change(firstEligibleInput, { target: { value: "2026-12-18T10:30:00+02:30" } });
    fireEvent.change(untilInput, { target: { value: "2026-02-30T10:00:00-05:00" } });
    fireEvent.click(publishBtn);
    expect(await screen.findByText(/Until timestamp contains an invalid calendar date or time/i)).toBeInTheDocument();
    expect(harness.mutateCalls).toHaveLength(0);

    // Invalid Until non-leap Feb 29 with numeric offset
    fireEvent.change(untilInput, { target: { value: "2027-02-29T12:00:00+09:00" } });
    fireEvent.click(publishBtn);
    expect(await screen.findByText(/Until timestamp contains an invalid calendar date or time/i)).toBeInTheDocument();
    expect(harness.mutateCalls).toHaveLength(0);

    // Invalid Until offset (-05:60)
    fireEvent.change(untilInput, { target: { value: "2027-01-18T03:00:00-05:60" } });
    fireEvent.click(publishBtn);
    expect(await screen.findByText(/Until timestamp contains an invalid UTC offset/i)).toBeInTheDocument();
    expect(harness.mutateCalls).toHaveLength(0);

    // Valid numeric offsets for BOTH First eligible (+02:30) and Until (-05:00) save once with exact UTC Unix seconds
    fireEvent.change(untilInput, { target: { value: "2027-01-18T03:00:00-05:00" } });
    fireEvent.click(publishBtn);

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    expect(harness.mutateCalls).toHaveLength(1);
    expect(harness.mutateCalls[0].mutation.body).toEqual({
      kind: "recurrence",
      recurrence: {
        cadence: "daily",
        interval: 1,
        timezone: "UTC",
        hour: 9,
        minute: 0,
        first_eligible_at: 1797580800,
        until_at: 1800259200,
        missed_policy: "skip",
        edit_effect: "next-period",
      },
      reason: "Validate offset timestamp boundaries",
    });

    // Reopen at rev 5 and confirm exact UTC ISO read-back and round-trip save
    fireEvent.click(await screen.findByRole("button", { name: "Configure schedule" }));
    await screen.findByText("Expected revision: 5");
    expect(screen.getByLabelText(/First eligible/i)).toHaveValue("2026-12-18T08:00:00Z");
    expect(screen.getByLabelText(/Until/i)).toHaveValue("2027-01-18T08:00:00Z");

    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
      target: { value: "Confirm offset round-trip save" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    expect(harness.mutateCalls).toHaveLength(2);
    expect((harness.mutateCalls[1].mutation.body as JSONObject).recurrence).toEqual({
      cadence: "daily",
      interval: 1,
      timezone: "UTC",
      hour: 9,
      minute: 0,
      first_eligible_at: 1797580800,
      until_at: 1800259200,
      missed_policy: "skip",
      edit_effect: "next-period",
    });
  }, 15_000);

  it("keeps recurrence editor free of false Manual-mode alerts while saving and retains edits on draft-save failure", async () => {
    const initialRule: JSONObject = {
      cadence: "daily",
      interval: 1,
      timezone: "UTC",
      hour: 9,
      minute: 0,
      first_eligible_at: 1797580800,
      until_at: 1800259200,
      missed_policy: "skip",
      edit_effect: "next-period",
      revision: 1,
    };
    const harness = createConnectedHarness(initialRule);

    render(<App />);
    await openRecurringTaskScheduleModal();

    // Edit local time & reason, then fail local draft storage on Keep draft & close
    fireEvent.change(screen.getByLabelText("Local time (24h HH:MM)"), { target: { value: "11:30" } });
    fireEvent.change(screen.getByLabelText(/Non-secret reason/i), {
      target: { value: "Shift daily run to 11:30 UTC" },
    });
    harness.failNextDraftSave = "disk full while saving draft";
    fireEvent.click(screen.getByRole("button", { name: /Keep draft & close/i }));

    // Editor stays open with edits preserved and offers Retry saving draft
    expect(await screen.findByText(/Could not save your local draft/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Local time (24h HH:MM)")).toHaveValue("11:30");
    expect(screen.getByLabelText(/Until/i)).toHaveValue("2027-01-18T08:00:00Z");
    expect(screen.getByLabelText(/Non-secret reason/i)).toHaveValue("Shift daily run to 11:30 UTC");

    // Retry saving draft succeeds and stores the revision-checked draft
    fireEvent.click(screen.getByRole("button", { name: "Retry saving draft" }));
    expect(await screen.findByText(/Private draft saved locally/i)).toBeInTheDocument();
    const savedDraft = harness.drafts[`taskRecurrence:${TASK_ID}`] as JSONObject;
    expect(savedDraft.originalRevision).toBe(4);
    expect(savedDraft.originalTaskId).toBe(TASK_ID);
    expect((savedDraft.recurrenceForm as JSONObject).localTime).toBe("11:30");
    expect((savedDraft.recurrenceForm as JSONObject).untilAt).toBe("2027-01-18T08:00:00Z");

    // Publish with delayed mutation: no false Manual-mode banner, aria-busy set, double-click deduplicated, until_at preserved
    harness.delayNextMutateMs = 80;
    const publishBtn = screen.getByRole("button", { name: "Publish" });
    fireEvent.click(publishBtn);
    fireEvent.click(publishBtn);

    const busyBtn = await screen.findByRole("button", { name: "Publishing..." });
    expect(busyBtn).toBeDisabled();
    expect(busyBtn).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText(/requires connected Manual mode/i)).not.toBeInTheDocument();

    await waitFor(() => {
      expect(screen.queryByText(/Configure recurring schedule/i)).not.toBeInTheDocument();
    });
    expect(harness.mutateCalls).toHaveLength(1);
    expect((harness.mutateCalls[0].mutation.body as JSONObject).recurrence).toEqual({
      cadence: "daily",
      interval: 1,
      timezone: "UTC",
      hour: 11,
      minute: 30,
      first_eligible_at: 1797580800,
      until_at: 1800259200,
      missed_policy: "skip",
      edit_effect: "next-period",
    });
  }, 15_000);
});
