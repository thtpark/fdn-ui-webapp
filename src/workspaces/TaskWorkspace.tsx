import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bookmark,
  CheckCircle2,
  Clock,
  FolderKanban,
  List,
  MessageSquare,
  Plus,
  RefreshCw,
  Repeat,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { JSONObject, ReadQuery } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
import { normalizeDiscussionItems, taskDiscussionQuery } from "@shared/commands";
import { filterAndSortTasks, taskSummaryQuery } from "@shared/navigation";
import { api } from "../api/client";
import { useApp } from "../state/AppContext";
import { EntityTimestamp, formatRelative, JSONInspector, StateBadge } from "../components/Common";
import { EntityLinkButton } from "../components/EntityLink";
import { MarkdownContent } from "../components/MarkdownContent";

const BOARD_LANES: Array<{ id: string; label: string; statuses: string[] }> = [
  { id: "backlog", label: "Backlog", statuses: ["backlog", "backlogged", "draft"] },
  { id: "todo", label: "To Do", statuses: ["todo"] },
  { id: "in-progress", label: "In Progress", statuses: ["in-progress", "in_progress", "paused"] },
  { id: "completed", label: "Awaiting Verification", statuses: ["completed"] },
  { id: "done", label: "Done", statuses: ["done"] },
  { id: "closed", label: "Closed", statuses: ["cancelled", "wont-do"] },
];

export const TaskWorkspace: React.FC = () => {
  const {
    snapshot,
    agents,
    projects,
    taskTab,
    setTaskTab,
    taskFilters,
    setTaskFilters,
    savedFilters,
    saveTaskFilter,
    deleteTaskFilter,
    selectedTaskId,
    setSelectedTaskId,
    getResource,
    loadResource,
    openEditor,
    navigate,
    executeMutation,
    manualAvailable,
    resolveEntityLabel,
  } = useApp();

  const [activityFilter, setActivityFilter] = useState<"all" | "comment" | "worklog" | "run">("all");
  const [newFilterName, setNewFilterName] = useState("");
  const [showSaveFilter, setShowSaveFilter] = useState(false);
  const [extraDiscussion, setExtraDiscussion] = useState<{
    taskId: string;
    items: JSONObject[];
    nextCursor: string;
    loadedPages: number;
    loading: boolean;
    error: string | null;
  }>({ taskId: "", items: [], nextCursor: "", loadedPages: 0, loading: false, error: null });
  const activeTaskIdRef = useRef<string | undefined>(selectedTaskId);
  activeTaskIdRef.current = selectedTaskId;

  const tasksQuery: ReadQuery = {
    kind: "tasks",
    project: taskFilters.project || undefined,
    assignee: taskFilters.mine ? snapshot.actor?.id : taskFilters.assignee || undefined,
    status: taskFilters.status || undefined,
    archived: taskFilters.archived,
    limit: 200,
  };
  const summaryQ = taskSummaryQuery(taskFilters, snapshot.actor?.id, false);
  const mentionsQ: ReadQuery = { kind: "mentions" };

  useEffect(() => {
    void loadResource(tasksQuery);
    void loadResource(summaryQ);
    void loadResource(mentionsQ);
  }, [
    taskFilters.project,
    taskFilters.assignee,
    taskFilters.mine,
    taskFilters.status,
    taskFilters.archived,
  ]);

  const rawTasks = useMemo(
    () => extractItems(getResource(tasksQuery).value),
    [getResource, tasksQuery],
  );
  const allTasks = useMemo(
    () => {
      const cached = extractItems(getResource({ kind: "tasks", limit: 200 }).value);
      return cached.length > 0 ? cached : rawTasks;
    },
    [getResource, rawTasks],
  );
  const visibleTasks = useMemo(
    () => filterAndSortTasks(rawTasks, taskFilters) as JSONObject[],
    [rawTasks, taskFilters],
  );
  const summaryObj = asObject(getResource(summaryQ).value);
  const summaryCounts: Record<string, number> = (() => {
    const nested = asObject(summaryObj?.counts) ?? asObject(summaryObj?.by_status);
    return {
      backlog:
        asNumber(summaryObj?.backlog) ??
        ((asNumber(nested?.backlog) ?? 0) + (asNumber(nested?.backlogged) ?? 0) + (asNumber(nested?.draft) ?? 0)),
      todo: asNumber(summaryObj?.todo) ?? asNumber(nested?.todo) ?? 0,
      "in-progress":
        asNumber(summaryObj?.in_progress) ??
        ((asNumber(nested?.["in-progress"]) ?? 0) + (asNumber(nested?.paused) ?? 0)),
      completed: asNumber(summaryObj?.awaiting_verification) ?? asNumber(nested?.completed) ?? 0,
      done: asNumber(summaryObj?.done) ?? asNumber(nested?.done) ?? 0,
    };
  })();
  const mentions = extractItems(getResource(mentionsQ).value).filter((m) =>
    asString(m.state) ? asString(m.state) === "pending" : !asBool(m.handled),
  );

  const awaitingVerification = useMemo(
    () => allTasks.filter((t) => asString(t.status) === "completed"),
    [allTasks],
  );
  const assignedToMe = useMemo(
    () =>
      allTasks.filter(
        (t) =>
          asString(t.assignee_id) === snapshot.actor?.id &&
          !["done", "cancelled", "wont-do", "completed"].includes(asString(t.status) ?? ""),
      ),
    [allTasks, snapshot.actor?.id],
  );

  // Auto-select first task when in Focus or List
  useEffect(() => {
    if (!selectedTaskId && (taskTab === "focus" || taskTab === "list")) {
      const first = awaitingVerification[0] ?? assignedToMe[0] ?? visibleTasks[0];
      if (first) setSelectedTaskId(asString(first.id));
    }
  }, [taskTab, selectedTaskId, awaitingVerification, assignedToMe, visibleTasks, setSelectedTaskId]);

  const selectedTask = useMemo(() => {
    if (!selectedTaskId) return undefined;
    const fromDetail = asObject(getResource({ kind: "task", id: selectedTaskId }).value);
    return fromDetail ?? allTasks.find((t) => asString(t.id) === selectedTaskId);
  }, [selectedTaskId, getResource, allTasks]);

  useEffect(() => {
    setExtraDiscussion({
      taskId: selectedTaskId ?? "",
      items: [],
      nextCursor: "",
      loadedPages: 0,
      loading: false,
      error: null,
    });
    if (!selectedTaskId) return;
    void loadResource({ kind: "task", id: selectedTaskId });
    void loadResource(taskDiscussionQuery(selectedTaskId));
    void loadResource({ kind: "runs", id: selectedTaskId });
    void loadResource({ kind: "taskHistory", id: selectedTaskId });
    void loadResource({ kind: "taskRecurrence", id: selectedTaskId });
    void loadResource({ kind: "taskOccurrences", id: selectedTaskId });
  }, [selectedTaskId, loadResource]);

  const discussionQuery = useMemo(
    () => (selectedTaskId ? taskDiscussionQuery(selectedTaskId) : undefined),
    [selectedTaskId],
  );
  const discussionState = discussionQuery ? getResource(discussionQuery) : undefined;
  const page1DiscussionItems = useMemo(
    () => extractItems(discussionState?.value),
    [discussionState?.value],
  );
  const page1NextCursor = asString(asObject(discussionState?.value)?.next_cursor) ?? "";
  const extraForCurrentTask = extraDiscussion.taskId === selectedTaskId ? extraDiscussion : null;
  const effectiveNextCursor =
    extraForCurrentTask && extraForCurrentTask.loadedPages > 0
      ? extraForCurrentTask.nextCursor
      : page1NextCursor;

  const discussionItems = useMemo(
    () =>
      selectedTaskId
        ? normalizeDiscussionItems(
            [...page1DiscussionItems, ...(extraForCurrentTask?.items ?? [])],
            selectedTaskId,
          )
        : [],
    [selectedTaskId, page1DiscussionItems, extraForCurrentTask?.items],
  );

  const handleRefreshDiscussion = (tid: string) => {
    setExtraDiscussion({
      taskId: tid,
      items: [],
      nextCursor: "",
      loadedPages: 0,
      loading: false,
      error: null,
    });
    void loadResource({ kind: "task", id: tid });
    void loadResource(taskDiscussionQuery(tid));
    void loadResource({ kind: "runs", id: tid });
  };

  const handleLoadMoreDiscussion = async (tid: string, cursor: string) => {
    if (!tid || !cursor) return;
    setExtraDiscussion((prev) => ({
      taskId: tid,
      items: prev.taskId === tid ? prev.items : [],
      nextCursor: cursor,
      loadedPages: prev.taskId === tid ? prev.loadedPages : 0,
      loading: true,
      error: null,
    }));
    try {
      const { response } = await api.query(taskDiscussionQuery(tid, cursor));
      if (activeTaskIdRef.current !== tid) return;
      const nextItems = extractItems(response.data);
      const nextCursor = asString(asObject(response.data)?.next_cursor) ?? "";
      setExtraDiscussion((prev) => {
        if (prev.taskId !== tid) return prev;
        return {
          taskId: tid,
          items: normalizeDiscussionItems([...prev.items, ...nextItems], tid),
          nextCursor,
          loadedPages: prev.loadedPages + 1,
          loading: false,
          error: null,
        };
      });
    } catch (err) {
      if (activeTaskIdRef.current !== tid) return;
      const message = err instanceof Error ? err.message : String(err);
      setExtraDiscussion((prev) =>
        prev.taskId === tid ? { ...prev, loading: false, error: message } : prev,
      );
    }
  };
  const runItems = useMemo(
    () => (selectedTaskId ? extractItems(getResource({ kind: "runs", id: selectedTaskId }).value) : []),
    [selectedTaskId, getResource],
  );
  const historyItems = useMemo(
    () =>
      selectedTaskId
        ? extractItems(getResource({ kind: "taskHistory", id: selectedTaskId }).value)
        : [],
    [selectedTaskId, getResource],
  );
  const recurrenceObj = selectedTaskId
    ? asObject(getResource({ kind: "taskRecurrence", id: selectedTaskId }).value)
    : undefined;
  const occurrences = selectedTaskId
    ? extractItems(getResource({ kind: "taskOccurrences", id: selectedTaskId }).value)
    : [];

  const combinedActivity = useMemo(() => {
    const items: Array<{ kind: "comment" | "worklog" | "run"; ts: number; data: JSONObject }> = [];
    for (const d of discussionItems) {
      const k = asString(d.kind) === "worklog" ? "worklog" : "comment";
      if (activityFilter === "all" || activityFilter === k) {
        items.push({ kind: k, ts: asNumber(d.created_at) ?? 0, data: d });
      }
    }
    for (const r of runItems) {
      if (activityFilter === "all" || activityFilter === "run") {
        items.push({
          kind: "run",
          ts: asNumber(r.completed_at) ?? asNumber(r.started_at) ?? 0,
          data: r,
        });
      }
    }
    return items.sort((a, b) => {
      if (b.ts !== a.ts) return b.ts - a.ts;
      const ub = asNumber(b.data.updated_at) ?? asNumber(b.data.edited_at) ?? 0;
      const ua = asNumber(a.data.updated_at) ?? asNumber(a.data.edited_at) ?? 0;
      if (ub !== ua) return ub - ua;
      return (asString(b.data.id) ?? "").localeCompare(asString(a.data.id) ?? "");
    });
  }, [discussionItems, runItems, activityFilter]);

  const renderTaskRow = (task: JSONObject) => {
    const id = asString(task.id) ?? "";
    const status = asString(task.status) ?? "todo";
    return (
      <button
        key={id}
        type="button"
        className={`list-row ${selectedTaskId === id ? "active" : ""}`}
        onClick={() => setSelectedTaskId(id)}
      >
        <div className="row-between">
          <strong style={{ fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {asString(task.title)}
          </strong>
          <span className="small muted">P{asNumber(task.priority) ?? 3}</span>
        </div>
        <div className="row wrap small muted">
          <StateBadge text={status === "completed" ? "Awaiting verification" : status} />
          <span>{resolveEntityLabel(asString(task.project_id) ?? "")}</span>
          <span>· {resolveEntityLabel(asString(task.assignee_id) ?? "")}</span>
          <span style={{ marginLeft: "auto" }}>{formatRelative(asNumber(task.updated_at))}</span>
        </div>
      </button>
    );
  };

  const renderTaskDetail = () => {
    if (!selectedTask) {
      return (
        <div className="scroll-page" style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
          <div className="muted">Select a task to inspect specification, metadata, and activity timeline.</div>
        </div>
      );
    }

    const tid = asString(selectedTask.id) ?? "";
    const status = asString(selectedTask.status) ?? "todo";
    const rev = asNumber(selectedTask.revision) ?? 1;
    const resultObj = asObject(selectedTask.result);
    const pinnedPubs = (asArray(selectedTask.pinned_publications) as JSONObject[]) ?? [];

    return (
      <div className="split-detail">
        {/* Pinned Task Status Banner */}
        <div
          className="row-between wrap"
          style={{
            padding: "10px 20px",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg-card)",
          }}
        >
          <div className="row wrap">
            <StateBadge text={status === "completed" ? "Awaiting verification" : status} />
            <EntityTimestamp seconds={asNumber(selectedTask.updated_at)} label="Updated" />
            {asBool(selectedTask.repetitive) && (
              <span className="badge badge-neutral">
                <Repeat size={11} /> Recurring
              </span>
            )}
          </div>
          <div className="row wrap">
            {status === "completed" && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!manualAvailable}
                onClick={() =>
                  openEditor({
                    kind: "taskVerify",
                    target: tid,
                    revision: rev,
                    contextTitle: asString(selectedTask.title),
                  })
                }
              >
                <CheckCircle2 size={14} /> Review &amp; Verify
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={!manualAvailable}
              onClick={() =>
                openEditor({
                  kind: "taskEdit",
                  target: tid,
                  revision: rev,
                  initial: selectedTask,
                  contextTitle: asString(selectedTask.title),
                })
              }
            >
              Edit
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!manualAvailable}
              onClick={() =>
                openEditor({
                  kind: "taskStatus",
                  target: tid,
                  revision: rev,
                  initial: selectedTask,
                  contextTitle: asString(selectedTask.title),
                })
              }
            >
              Status
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!manualAvailable}
              onClick={() =>
                openEditor({
                  kind: "taskAssign",
                  target: tid,
                  revision: rev,
                  initial: selectedTask,
                })
              }
            >
              Assign
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!manualAvailable}
              onClick={() =>
                openEditor({
                  kind: "taskProvider",
                  target: tid,
                  revision: rev,
                  initial: selectedTask,
                })
              }
            >
              Provider/Model
            </button>
            {status !== "done" && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={!manualAvailable}
                onClick={() =>
                  openEditor({ kind: "taskStop", target: tid, revision: rev, initial: selectedTask })
                }
              >
                Stop
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={!manualAvailable}
              onClick={() =>
                openEditor({
                  kind: "taskArchive",
                  target: tid,
                  revision: rev,
                  initial: selectedTask,
                })
              }
            >
              Archive
            </button>
            {taskTab === "board" && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                title="Close task detail"
                aria-label="Close task detail"
                onClick={() => setSelectedTaskId(undefined)}
              >
                <X size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Scrollable Detail Content + Side Metadata Inspector */}
        <div style={{ flex: 1, overflowY: "auto", padding: 20 }}>
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 260px", gap: 18, alignItems: "start" }}>
            {/* Main Column */}
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 22 }}>{asString(selectedTask.title)}</h2>
                <div className="small muted mono" style={{ marginTop: 4 }}>{tid}</div>
              </div>

              <div className="card">
                <div className="card-title">Description</div>
                <MarkdownContent text={asString(selectedTask.description) || "No description supplied."} />
              </div>

              <div className="card">
                <div className="card-title">Acceptance criteria</div>
                <MarkdownContent text={asString(selectedTask.acceptance_criteria) || "Not supplied."} />
              </div>

              {pinnedPubs.length > 0 && (
                <div className="card">
                  <div className="card-title">Pinned publications</div>
                  <div className="row wrap">
                    {pinnedPubs.map((p, idx) => (
                      <EntityLinkButton
                        key={idx}
                        reference={{ kind: "publication", id: asString(p.publication_id) ?? "" }}
                        label={asString(p.title)}
                      />
                    ))}
                  </div>
                </div>
              )}

              {resultObj && (
                <div className="card" style={{ borderColor: "var(--accent)" }}>
                  <div className="card-title">Submitted result</div>
                  <p style={{ margin: "0 0 8px" }}>{asString(resultObj.summary)}</p>
                  {asString(resultObj.evidence) && (
                    <div className="code-block">{asString(resultObj.evidence)}</div>
                  )}
                </div>
              )}

              {asBool(recurrenceObj?.configured) && (
                <div className="card">
                  <div className="card-title">
                    <span>Recurring schedule</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!manualAvailable}
                      onClick={() => openEditor({ kind: "taskRecurrence", target: tid, revision: rev })}
                    >
                      Configure schedule
                    </button>
                  </div>
                  <div className="row wrap small muted">
                    <span>Cadence: <strong>{asString(recurrenceObj?.cadence)}</strong></span>
                    <span>Local time: <strong>{asString(recurrenceObj?.local_time)} ({asString(recurrenceObj?.timezone)})</strong></span>
                    <span>Generated: <strong>{asNumber(recurrenceObj?.generated_count) ?? 0}</strong></span>
                  </div>
                  {occurrences.length > 0 && (
                    <table className="data-table" style={{ marginTop: 10 }}>
                      <thead>
                        <tr>
                          <th>Period</th>
                          <th>Status</th>
                          <th>Lag</th>
                        </tr>
                      </thead>
                      <tbody>
                        {occurrences.map((occ) => (
                          <tr key={asString(occ.id)}>
                            <td className="mono">{asString(occ.period)}</td>
                            <td><StateBadge text={asString(occ.status) ?? "scheduled"} /></td>
                            <td className="small muted">{asNumber(occ.lag_seconds) ?? 0}s</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {/* Activity Timeline */}
              <div className="card">
                <div className="row-between wrap" style={{ marginBottom: 12 }}>
                  <div className="row">
                    <strong>Activity timeline</strong>
                    <span className="small muted">({combinedActivity.length} loaded)</span>
                  </div>
                  <div className="row wrap">
                    <div className="segmented">
                      {(["all", "comment", "worklog", "run"] as const).map((f) => (
                        <button
                          key={f}
                          type="button"
                          className={activityFilter === f ? "active" : ""}
                          onClick={() => setActivityFilter(f)}
                        >
                          {f === "all" ? "All" : f === "comment" ? "Comments" : f === "worklog" ? "Worklogs" : "Runs"}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!snapshot.connected}
                      onClick={() => handleRefreshDiscussion(tid)}
                    >
                      <RefreshCw size={12} /> Refresh
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!manualAvailable}
                      onClick={() => openEditor({ kind: "commentAdd", target: tid })}
                    >
                      <MessageSquare size={12} /> Add comment
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!manualAvailable}
                      onClick={() => openEditor({ kind: "worklogAdd", target: tid })}
                    >
                      <Clock size={12} /> Add worklog
                    </button>
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {combinedActivity.map((item) => {
                    const id = asString(item.data.id) ?? String(item.ts);
                    if (item.kind === "run") {
                      return (
                        <div key={`run:${id}`} style={{ padding: 10, borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg-elevated)" }}>
                          <div className="row-between">
                            <div className="row">
                              <StateBadge text={`Run · ${asString(item.data.state) ?? "completed"}`} />
                              <span className="small mono">{asString(item.data.provider)}/{asString(item.data.model)}</span>
                            </div>
                            <EntityTimestamp seconds={item.ts} />
                          </div>
                          <p style={{ margin: "6px 0 0", fontSize: 13 }}>{asString(item.data.summary)}</p>
                        </div>
                      );
                    }
                    const authorId = asString(item.data.author_id) ?? "";
                    const isMine = authorId === snapshot.actor?.id;
                    const isEdited =
                      Boolean(asNumber(item.data.edited_at)) ||
                      (asNumber(item.data.revision) ?? 1) > 1;
                    const replyParentId =
                      asString(item.data.parent_id) ?? asString(item.data.reply_to_id);
                    return (
                      <div
                        key={`${item.kind}:${id}`}
                        data-testid="discussion-entry"
                        data-entry-id={id}
                        data-task-id={tid}
                        style={{ padding: 10, borderRadius: 8, border: "1px solid var(--border)" }}
                      >
                        <div className="row-between">
                          <div className="row">
                            <strong>{resolveEntityLabel(authorId)}</strong>
                            <StateBadge text={item.kind} />
                            <EntityTimestamp seconds={item.ts} />
                            {isEdited && <span className="small muted">(edited)</span>}
                          </div>
                          <div className="row">
                            {item.kind === "comment" && (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={!manualAvailable}
                                onClick={() =>
                                  openEditor({
                                    kind: "commentAdd",
                                    target: tid,
                                    draftKey: `commentAdd:${tid}:${id}`,
                                    initial: { parent_id: id },
                                    contextTitle: "Reply",
                                  })
                                }
                              >
                                Reply
                              </button>
                            )}
                            {isMine && item.kind === "comment" && (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={!manualAvailable}
                                onClick={() =>
                                  openEditor({
                                    kind: "commentEdit",
                                    target: id,
                                    revision: asNumber(item.data.revision) ?? 1,
                                    initial: { body: asString(item.data.body) ?? "", task_id: tid },
                                  })
                                }
                              >
                                Edit
                              </button>
                            )}
                          </div>
                        </div>
                        {replyParentId && (
                          <div className="small muted" style={{ marginTop: 4 }}>
                            In reply to <code className="inline-code">{replyParentId.slice(0, 14)}</code>
                          </div>
                        )}
                        <div style={{ marginTop: 6 }}>
                          <MarkdownContent
                            text={asString(item.data.body) ?? ""}
                            attachments={(asArray(item.data.attachments) ?? []).map((a) => asString(a) ?? "")}
                          />
                        </div>
                      </div>
                    );
                  })}
                  {effectiveNextCursor && activityFilter !== "run" && (
                    <div className="row-between" style={{ paddingTop: 4 }}>
                      <span className="small muted">
                        Showing {discussionItems.length} discussion entries (more available)
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={!snapshot.connected || Boolean(extraForCurrentTask?.loading)}
                        onClick={() => void handleLoadMoreDiscussion(tid, effectiveNextCursor)}
                      >
                        {extraForCurrentTask?.loading ? "Loading..." : "Load more"}
                      </button>
                    </div>
                  )}
                  {extraForCurrentTask?.error && (
                    <div className="small" style={{ color: "var(--red)" }}>
                      Failed to load more discussion: {extraForCurrentTask.error}
                    </div>
                  )}
                </div>
              </div>

              <JSONInspector value={{ items: historyItems }} title={`Revision history (${historyItems.length})`} />
              <JSONInspector value={selectedTask} title="Technical details" />
            </div>

            {/* Metadata Inspector */}
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="card-title">Details</div>
              <div className="field-group">
                <span className="field-label">Project</span>
                <EntityLinkButton reference={{ kind: "project", id: asString(selectedTask.project_id) ?? "" }} />
              </div>
              <div className="field-group">
                <span className="field-label">Assignee</span>
                <EntityLinkButton reference={{ kind: "agent", id: asString(selectedTask.assignee_id) ?? "" }} />
              </div>
              <div className="field-group">
                <span className="field-label">Priority / Importance</span>
                <span>P{asNumber(selectedTask.priority) ?? 3} · {asString(selectedTask.importance) ?? "normal"}</span>
              </div>
              <div className="field-group">
                <span className="field-label">Provider &amp; Model</span>
                <span className="mono small">
                  {asString(selectedTask.provider) || "Worker default"} / {asString(selectedTask.model) || "session default"}
                </span>
              </div>
              {asString(selectedTask.workspace) && (
                <div className="field-group">
                  <span className="field-label">Workspace</span>
                  <span className="mono small">{asString(selectedTask.workspace)}</span>
                </div>
              )}
              <div className="field-group">
                <span className="field-label">Generations</span>
                <span className="small muted">
                  Spec v{asNumber(selectedTask.spec_generation) ?? 1} · Result v{asNumber(selectedTask.result_generation) ?? 0} · Rev {rev}
                </span>
              </div>
              <div className="field-group">
                <span className="field-label">Created</span>
                <EntityTimestamp seconds={asNumber(selectedTask.created_at)} />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      {/* Tasks Header Bar */}
      <div
        className="row-between wrap"
        style={{ padding: "10px 16px", borderBottom: "1px solid var(--border)", background: "var(--bg-card)" }}
      >
        <div className="row wrap">
          <select
            className="select"
            style={{ width: 180 }}
            value={taskFilters.project}
            onChange={(e) => setTaskFilters((f) => ({ ...f, project: e.target.value }))}
          >
            <option value="">All projects</option>
            {projects.map((p) => (
              <option key={asString(p.id)} value={asString(p.id)}>
                {asString(p.name)}
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-sm" onClick={() => navigate("projects")}>
            Manage projects...
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!manualAvailable}
            onClick={() => openEditor({ kind: "projectCreate" })}
          >
            New project...
          </button>
        </div>

        <div className="segmented">
          <button
            type="button"
            className={taskTab === "focus" ? "active" : ""}
            onClick={() => setTaskTab("focus")}
          >
            <Sparkles size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />
            Focus
          </button>
          <button
            type="button"
            className={taskTab === "board" ? "active" : ""}
            onClick={() => setTaskTab("board")}
          >
            <FolderKanban size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />
            Board
          </button>
          <button
            type="button"
            className={taskTab === "list" ? "active" : ""}
            onClick={() => setTaskTab("list")}
          >
            <List size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />
            List
          </button>
        </div>

        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!manualAvailable}
          onClick={() => openEditor({ kind: "taskCreate" })}
        >
          <Plus size={14} /> New task
        </button>
      </div>

      {/* Status Summary Strip (Board & List) */}
      {(taskTab === "board" || taskTab === "list") && (
        <div className="summary-strip">
          {[
            ["backlog", "Backlog"],
            ["todo", "To Do"],
            ["in-progress", "In Progress"],
            ["completed", "Awaiting Verification"],
            ["done", "Done"],
          ].map(([st, label]) => (
            <button
              key={st}
              type="button"
              className={`summary-pill ${taskFilters.status === st ? "active" : ""}`}
              onClick={() => {
                setTaskFilters((f) => ({ ...f, status: f.status === st ? "" : st }));
                if (taskTab === "board") setTaskTab("list");
              }}
            >
              <span>{label}</span>
              <strong>{summaryCounts[st] ?? 0}</strong>
            </button>
          ))}
          <span className="small muted" style={{ marginLeft: "auto" }}>
            {visibleTasks.length} loaded
          </span>
        </div>
      )}

      {/* FOCUS TAB */}
      {taskTab === "focus" && (
        <div className="split-pane">
          <div className="split-list" style={{ width: 340 }}>
            <div className="split-list-body" style={{ gap: 14, padding: 12 }}>
              <div>
                <div className="row-between" style={{ marginBottom: 6 }}>
                  <span className="field-label">AWAITING VERIFICATION ({awaitingVerification.length})</span>
                </div>
                {awaitingVerification.length === 0 ? (
                  <div className="small muted">Nothing awaiting verification.</div>
                ) : (
                  awaitingVerification.map(renderTaskRow)
                )}
              </div>

              <div>
                <div className="row-between" style={{ marginBottom: 6 }}>
                  <span className="field-label">PENDING MENTIONS ({mentions.length})</span>
                </div>
                {mentions.length === 0 ? (
                  <div className="small muted">No pending mentions.</div>
                ) : (
                  mentions.map((m) => {
                    const mid = asString(m.id) ?? asString(m.entry_id) ?? "";
                    const mTaskId = asString(m.task_id);
                    const excerpt =
                      asString(m.excerpt) ??
                      (mTaskId ? `Mention in ${resolveEntityLabel(mTaskId)}` : `Mention ${mid}`);
                    return (
                    <div key={mid} className="card" style={{ padding: 10, marginBottom: 6 }}>
                      <div className="small">
                        <MarkdownContent text={excerpt} />
                      </div>
                      <div className="row-between" style={{ marginTop: 6 }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => {
                            if (mTaskId) setSelectedTaskId(mTaskId);
                            else if (asString(m.room_id)) navigate("messages", { roomId: asString(m.room_id) });
                          }}
                        >
                          Open
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={!manualAvailable}
                          onClick={() =>
                            void executeMutation(
                              { kind: "mentionAcknowledge", target: mid },
                              { refreshQueries: [{ kind: "mentions" }] },
                            )
                          }
                        >
                          Handle
                        </button>
                      </div>
                    </div>
                  );})
                )}
              </div>

              <div>
                <div className="row-between" style={{ marginBottom: 6 }}>
                  <span className="field-label">ASSIGNED TO ME ({assignedToMe.length})</span>
                </div>
                {assignedToMe.length === 0 ? (
                  <div className="small muted">No active tasks assigned directly to you.</div>
                ) : (
                  assignedToMe.map(renderTaskRow)
                )}
              </div>
            </div>
          </div>
          {renderTaskDetail()}
        </div>
      )}

      {/* BOARD TAB */}
      {taskTab === "board" && (
        <div className="split-pane">
          <div className="kanban-board">
            {BOARD_LANES.map((lane) => {
              const items = visibleTasks.filter((t) => lane.statuses.includes(asString(t.status) ?? ""));
              if (lane.id === "closed" && items.length === 0) return null;
              return (
                <div key={lane.id} className="kanban-lane">
                  <div className="kanban-lane-header">
                    <span>{lane.label}</span>
                    <span className="badge badge-neutral">{items.length}</span>
                  </div>
                  <div className="kanban-lane-body">
                    {items.length === 0 ? (
                      <div className="small muted" style={{ padding: 8 }}>No tasks</div>
                    ) : (
                      items.map((t) => {
                        const tid = asString(t.id) ?? "";
                        return (
                          <button
                            key={tid}
                            type="button"
                            className={`kanban-card ${selectedTaskId === tid ? "active" : ""}`}
                            onClick={() => setSelectedTaskId(tid)}
                          >
                            <strong style={{ fontSize: 13 }}>{asString(t.title)}</strong>
                            <div className="row-between small muted">
                              <span>{resolveEntityLabel(asString(t.project_id) ?? "")}</span>
                              <span>P{asNumber(t.priority) ?? 3}</span>
                            </div>
                            <div className="row-between small muted">
                              <span>{resolveEntityLabel(asString(t.assignee_id) ?? "")}</span>
                              <span>{formatRelative(asNumber(t.updated_at))}</span>
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          {selectedTaskId && (
            <div style={{ width: 520, borderLeft: "1px solid var(--border)", display: "flex", flexDirection: "column" }}>
              {renderTaskDetail()}
            </div>
          )}
        </div>
      )}

      {/* LIST TAB */}
      {taskTab === "list" && (
        <div className="split-pane">
          <div className="split-list" style={{ width: 360 }}>
            <div className="split-list-header">
              <div className="row">
                <Search size={14} className="muted" />
                <input
                  className="input"
                  placeholder="Search loaded tasks..."
                  value={taskFilters.search}
                  onChange={(e) => setTaskFilters((f) => ({ ...f, search: e.target.value }))}
                />
              </div>
              <div className="row wrap">
                <select
                  className="select"
                  style={{ flex: 1 }}
                  value={taskFilters.mine ? "__me__" : taskFilters.assignee}
                  onChange={(e) =>
                    setTaskFilters((f) =>
                      e.target.value === "__me__"
                        ? { ...f, mine: true, assignee: "" }
                        : { ...f, mine: false, assignee: e.target.value },
                    )
                  }
                >
                  <option value="">All assignees</option>
                  <option value="__me__">Me</option>
                  {agents.map((a) => (
                    <option key={asString(a.id)} value={asString(a.id)}>
                      {asString(a.name)}
                    </option>
                  ))}
                </select>
                <select
                  className="select"
                  style={{ flex: 1 }}
                  value={taskFilters.status}
                  onChange={(e) => setTaskFilters((f) => ({ ...f, status: e.target.value }))}
                >
                  <option value="">All statuses</option>
                  <option value="backlog">Backlog</option>
                  <option value="todo">To Do</option>
                  <option value="in-progress">In Progress</option>
                  <option value="paused">Paused</option>
                  <option value="completed">Awaiting Verification</option>
                  <option value="done">Done</option>
                  <option value="cancelled">Cancelled</option>
                </select>
              </div>
              <div className="row-between wrap small">
                <label className="row">
                  <input
                    type="checkbox"
                    checked={taskFilters.archived}
                    onChange={(e) => setTaskFilters((f) => ({ ...f, archived: e.target.checked }))}
                  />
                  Include archived
                </label>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setShowSaveFilter((s) => !s)}
                >
                  <Bookmark size={12} /> Save filter
                </button>
              </div>
              {showSaveFilter && (
                <div className="row">
                  <input
                    className="input"
                    placeholder="Filter name"
                    value={newFilterName}
                    onChange={(e) => setNewFilterName(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => {
                      if (!newFilterName.trim()) return;
                      void saveTaskFilter(newFilterName.trim(), taskFilters);
                      setNewFilterName("");
                      setShowSaveFilter(false);
                    }}
                  >
                    Save
                  </button>
                </div>
              )}
              {savedFilters.length > 0 && (
                <div className="row wrap">
                  {savedFilters.map((sf) => (
                    <span key={sf.id} className="badge badge-accent">
                      <button
                        type="button"
                        style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "inherit" }}
                        onClick={() => setTaskFilters(sf.filters)}
                      >
                        {sf.name}
                      </button>
                      <button
                        type="button"
                        style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "inherit" }}
                        onClick={() => void deleteTaskFilter(sf.id)}
                      >
                        <Trash2 size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div className="split-list-body">
              {visibleTasks.length === 0 ? (
                <div className="small muted" style={{ padding: 12 }}>No tasks match current filters.</div>
              ) : (
                visibleTasks.map(renderTaskRow)
              )}
            </div>
          </div>
          {renderTaskDetail()}
        </div>
      )}
    </div>
  );
};
