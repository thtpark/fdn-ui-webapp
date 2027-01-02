import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Bookmark,
  CheckCircle2,
  Clock,
  FolderKanban,
  List,
  MessageSquare,
  Plus,
  Repeat,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { JSONObject, ReadQuery } from "@shared/types";
import { asArray, asBool, asNumber, asObject, asString, extractItems } from "@shared/types";
import {
  getReplyableCommentId,
  indexDiscussionEntriesById,
  resolveDiscussionParent,
  type DiscussionParentContext,
} from "@shared/discussion";
import { compareTaskPriority, filterAndSortTasks, taskSummaryQuery } from "@shared/navigation";
import {
  extractSubmittedResult,
  extractTaskDetailMetadata,
  formatTaskPriority,
  resolveSelectedTask,
  sanitizeTaskForTechnicalDetails,
  sanitizeTaskHistoryForDetails,
} from "@shared/taskDetail";
import { useApp } from "../state/AppContext";
import {
  EntityTimestamp,
  ErrorNotice,
  formatRelative,
  JSONInspector,
  StateBadge,
} from "../components/Common";
import { EntityLinkButton } from "../components/EntityLink";
import { MarkdownContent } from "../components/MarkdownContent";
import { TaskCoordination } from "../components/TaskCoordination";
import { isProjectLead, pendingSupport, taskBadge } from "@shared/taskCoordination";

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
    openEntityReference,
    navigate,
    executeMutation,
    canWrite,
    resolveEntityLabel,
  } = useApp();

  const [activityFilter, setActivityFilter] = useState<"all" | "comment" | "worklog" | "run">("all");
  const [newFilterName, setNewFilterName] = useState("");
  const [showSaveFilter, setShowSaveFilter] = useState(false);
  const [highlightedEntryId, setHighlightedEntryId] = useState<string | null>(null);
  const entryRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const highlightTimerRef = useRef<number | null>(null);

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
      return [...(cached.length > 0 ? cached : rawTasks)].sort(compareTaskPriority);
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
  const supportQueue = useMemo(() => {
    const managed = new Set(projects.filter((p) => isProjectLead(snapshot.actor, p)).map((p) => p.id));
    return allTasks
      .filter((task) => managed.has(task.project_id))
      .flatMap((task) => pendingSupport(task)
        .filter((s) => s.task_id && (s.escalation || !s.assignee_id || ["draft", "backlogged", "paused"].includes(asString(s.status) ?? "")))
        .map((request) => ({ parent: task, request })))
      .sort((a, b) => compareTaskPriority(a.request, b.request));
  }, [allTasks, projects, snapshot.actor]);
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
      const first = taskTab === "list" ? visibleTasks[0] : awaitingVerification[0] ?? supportQueue[0]?.parent ?? assignedToMe[0] ?? visibleTasks[0];
      if (first) setSelectedTaskId(asString(first.id));
    }
  }, [taskTab, selectedTaskId, awaitingVerification, supportQueue, assignedToMe, visibleTasks, setSelectedTaskId]);

  const selectedTaskResource = selectedTaskId
    ? getResource({ kind: "task", id: selectedTaskId })
    : undefined;

  const selectedTask = useMemo(
    () => resolveSelectedTask(selectedTaskId, selectedTaskResource?.value, allTasks, rawTasks),
    [selectedTaskId, selectedTaskResource?.value, allTasks, rawTasks],
  );

  useEffect(() => {
    setHighlightedEntryId(null);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (!selectedTaskId) return;
    void loadResource({ kind: "task", id: selectedTaskId });
    void loadResource({ kind: "discussion", id: selectedTaskId, limit: 50 });
    void loadResource({ kind: "runs", id: selectedTaskId });
    void loadResource({ kind: "taskHistory", id: selectedTaskId });
    void loadResource({ kind: "taskRecurrence", id: selectedTaskId });
    void loadResource({ kind: "taskOccurrences", id: selectedTaskId });
  }, [selectedTaskId]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    };
  }, []);

  const discussionItems = useMemo(
    () =>
      selectedTaskId
        ? extractItems(getResource({ kind: "discussion", id: selectedTaskId, limit: 50 }).value)
        : [],
    [selectedTaskId, getResource],
  );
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
      const rawKind = asString(d.kind)?.trim();
      const rawId = asString(d.id)?.trim();
      const k =
        rawKind === "worklog" || (rawId !== undefined && rawId.startsWith("worklog_"))
          ? "worklog"
          : "comment";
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
    return items.sort((a, b) => b.ts - a.ts);
  }, [discussionItems, runItems, activityFilter]);

  const loadedDiscussionById = useMemo(
    () => indexDiscussionEntriesById(discussionItems, selectedTaskId),
    [discussionItems, selectedTaskId],
  );
  const visibleActivity = useMemo(() => combinedActivity.slice(0, 30), [combinedActivity]);
  const visibleEntryIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of visibleActivity) {
      if (item.kind !== "run") {
        const entryId = asString(item.data.id)?.trim();
        if (entryId) ids.add(entryId);
      }
    }
    return ids;
  }, [visibleActivity]);

  const handleOpenParent = (parent: DiscussionParentContext) => {
    if (parent.inTimeline) {
      const targetEl = entryRefs.current.get(parent.parentId);
      if (targetEl) {
        targetEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
        setHighlightedEntryId(parent.parentId);
        if (highlightTimerRef.current !== null) {
          window.clearTimeout(highlightTimerRef.current);
        }
        highlightTimerRef.current = window.setTimeout(() => {
          setHighlightedEntryId((cur) => (cur === parent.parentId ? null : cur));
          highlightTimerRef.current = null;
        }, 2400);
        return;
      }
    }
    if (parent.reference) {
      openEntityReference(parent.reference);
    }
  };

  const renderTaskRow = (task: JSONObject) => {
    const id = asString(task.id) ?? "";
    const status = asString(task.status) ?? "todo";
    const priorityInfo = formatTaskPriority(task.priority);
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
          <span className="small muted">{priorityInfo.isEmpty ? "P—" : priorityInfo.label}</span>
        </div>
        <div className="row wrap small muted">
          <StateBadge text={status === "completed" ? "Awaiting verification" : status} />
          {taskBadge(task) && <span>{taskBadge(task)}</span>}
          <span>{resolveEntityLabel(asString(task.project_id) ?? "")}</span>
          <span>· {resolveEntityLabel(asString(task.assignee_id) ?? "")}</span>
          <span style={{ marginLeft: "auto" }}>{formatRelative(asNumber(task.updated_at))}</span>
        </div>
      </button>
    );
  };

  const renderTaskDetail = () => {
    if (!selectedTask) {
      if (selectedTaskId && selectedTaskResource?.failure) {
        return (
          <div className="scroll-page" style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
            <ErrorNotice message={selectedTaskResource.failure} />
          </div>
        );
      }
      if (selectedTaskId && selectedTaskResource?.loading) {
        return (
          <div className="scroll-page" style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
            <div className="muted">Loading task details...</div>
          </div>
        );
      }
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
    const verificationObj = asObject(selectedTask.verification);
    const projectId = asString(selectedTask.project_id)?.trim() ?? "";
    const assigneeId = asString(selectedTask.assignee_id)?.trim() ?? "";
    const submittedResult = extractSubmittedResult(selectedTask);
    const metadata = extractTaskDetailMetadata(selectedTask);
    const technicalDetails = sanitizeTaskForTechnicalDetails(selectedTask);
    const safeHistoryItems = sanitizeTaskHistoryForDetails(historyItems);
    const pinnedPubs = (asArray(selectedTask.pinned_publications) as JSONObject[]) ?? [];
    const canSchedule = !selectedTask.support_for || (isProjectLead(snapshot.actor, projects.find((p) => p.id === projectId)) &&
      !selectedTask.active_run && !["completed", "done", "cancelled", "wont-do"].includes(status));

    return (
      <div key={tid} className="split-detail">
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
                disabled={!canWrite}
                onClick={() =>
                  openEditor({
                    kind: "taskVerify",
                    target: tid,
                    revision: rev,
                    initial: selectedTask,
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
              disabled={!canWrite || !canSchedule}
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
              disabled={!canWrite}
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
              disabled={!canWrite || !canSchedule || selectedTask.completion_mode === "finish-it"}
              title={selectedTask.completion_mode === "finish-it" ? "Use Change mode to manage ownership" : undefined}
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
              disabled={!canWrite}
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
                disabled={!canWrite}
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
              disabled={!canWrite}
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

              <TaskCoordination task={selectedTask} />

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

              {submittedResult.present && (
                <div
                  className="card"
                  data-testid="task-submitted-result"
                  style={{ borderColor: "var(--accent)" }}
                >
                  <div className="card-title">
                    <span>Submitted result</span>
                    <span className="small muted">
                      Spec v{asNumber(resultObj?.spec_generation) ?? asNumber(selectedTask.spec_generation) ?? 1} · Result v{asNumber(selectedTask.result_generation) ?? 0}
                    </span>
                  </div>
                  {submittedResult.summary ? (
                    <p
                      data-testid="task-result-summary"
                      style={{ margin: "0 0 10px", whiteSpace: "pre-wrap" }}
                    >
                      {submittedResult.summary}
                    </p>
                  ) : (
                    <p
                      className="small muted"
                      data-testid="task-result-summary"
                      style={{ margin: "0 0 10px" }}
                    >
                      No result summary provided.
                    </p>
                  )}
                  <div className="field-group">
                    <span className="field-label">
                      Evidence
                      {submittedResult.evidence.length > 0
                        ? ` (${submittedResult.evidence.length})`
                        : ""}
                    </span>
                    {submittedResult.evidence.length > 0 ? (
                      <ol
                        data-testid="task-result-evidence"
                        style={{
                          margin: 0,
                          paddingLeft: 20,
                          display: "flex",
                          flexDirection: "column",
                          gap: 6,
                        }}
                      >
                        {submittedResult.evidence.map((entry, idx) => (
                          <li key={idx}>
                            <div
                              className="code-block"
                              style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                            >
                              {entry}
                            </div>
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <span className="small muted" data-testid="task-result-evidence-empty">
                        No evidence submitted.
                      </span>
                    )}
                  </div>
                </div>
              )}

              {asBool(recurrenceObj?.configured) && (
                <div className="card">
                  <div className="card-title">
                    <span>Recurring schedule</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!canWrite}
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
                      disabled={!canWrite}
                      onClick={() => openEditor({ kind: "commentAdd", target: tid })}
                    >
                      <MessageSquare size={12} /> Add comment
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={!canWrite}
                      onClick={() => openEditor({ kind: "worklogAdd", target: tid })}
                    >
                      <Clock size={12} /> Add worklog
                    </button>
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {visibleActivity.map((item) => {
                    const id = asString(item.data.id) ?? String(item.ts);
                    if (item.kind === "run") {
                      return (
                        <div
                          key={id}
                          data-run-id={id}
                          style={{ padding: 10, borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg-elevated)" }}
                        >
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
                    const reviewObj = asObject(item.data.review);
                    const reviewDecision = asString(reviewObj?.decision);
                    const reviewResultGen = asNumber(reviewObj?.result_generation);
                    const replyTargetId =
                      item.kind === "comment" ? getReplyableCommentId(item.data) : undefined;
                    const canEditComment = isMine && item.kind === "comment";
                    const parentContext = resolveDiscussionParent(
                      item.data,
                      loadedDiscussionById,
                      visibleEntryIds,
                    );
                    const isHighlighted = highlightedEntryId === id;
                    return (
                      <div
                        key={id}
                        data-entry-id={id}
                        data-entry-kind={item.kind}
                        data-highlighted={isHighlighted ? "true" : undefined}
                        ref={(el) => {
                          if (el) entryRefs.current.set(id, el);
                          else entryRefs.current.delete(id);
                        }}
                        style={{
                          padding: 10,
                          borderRadius: 8,
                          border: isHighlighted
                            ? "1px solid var(--accent)"
                            : "1px solid var(--border)",
                          boxShadow: isHighlighted ? "0 0 0 2px var(--accent-soft)" : undefined,
                        }}
                      >
                        <div className="row-between">
                          <div className="row wrap">
                            <strong>{resolveEntityLabel(authorId)}</strong>
                            <StateBadge text={item.kind} />
                            {reviewDecision && (
                              <StateBadge
                                text={
                                  reviewResultGen
                                    ? `${reviewDecision} · result v${reviewResultGen}`
                                    : reviewDecision
                                }
                              />
                            )}
                            <EntityTimestamp seconds={item.ts} />
                            {asNumber(item.data.edited_at) && <span className="small muted">(edited)</span>}
                          </div>
                          {(replyTargetId || canEditComment) && (
                            <div className="row">
                              {replyTargetId && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  disabled={!canWrite}
                                  onClick={() =>
                                    openEditor({
                                      kind: "commentAdd",
                                      target: tid,
                                      draftKey: `commentReply:${tid}:${replyTargetId}`,
                                      initial: { parent_id: replyTargetId, parent_kind: "comment" },
                                      contextTitle: "Reply",
                                    })
                                  }
                                >
                                  Reply
                                </button>
                              )}
                              {canEditComment && (
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  disabled={!canWrite}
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
                          )}
                        </div>
                        {parentContext && (
                          <div
                            className="small muted row wrap"
                            data-parent-id={parentContext.parentId}
                            style={{ marginTop: 4, gap: 6 }}
                          >
                            <span>In reply to</span>
                            {parentContext.inTimeline || parentContext.reference ? (
                              <button
                                type="button"
                                className="entity-link mono"
                                title={
                                  parentContext.inTimeline
                                    ? `Jump to parent comment ${parentContext.parentId}`
                                    : `Open parent comment ${parentContext.parentId}`
                                }
                                aria-label={
                                  parentContext.inTimeline
                                    ? `Jump to parent comment ${parentContext.parentId}`
                                    : `Open parent comment ${parentContext.parentId}`
                                }
                                onClick={() => handleOpenParent(parentContext)}
                              >
                                {parentContext.shortId}
                              </button>
                            ) : (
                              <code className="inline-code" title={parentContext.parentId}>
                                {parentContext.shortId}
                              </code>
                            )}
                            {parentContext.inLoadedPage ? (
                              <>
                                {parentContext.authorId && (
                                  <span>· {resolveEntityLabel(parentContext.authorId)}</span>
                                )}
                                {parentContext.excerpt && (
                                  <span
                                    style={{
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                      maxWidth: "100%",
                                    }}
                                  >
                                    &ldquo;{parentContext.excerpt}&rdquo;
                                  </span>
                                )}
                              </>
                            ) : (
                              <span>(outside loaded page)</span>
                            )}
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
                </div>
              </div>

              <JSONInspector value={{ items: safeHistoryItems }} title={`Revision history (${safeHistoryItems.length})`} />
              <JSONInspector value={technicalDetails} title="Technical details" />
            </div>

            {/* Metadata Inspector */}
            <div className="card" data-testid="task-detail-metadata" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="card-title">Details</div>
              <div className="field-group">
                <span className="field-label">Project</span>
                {projectId ? (
                  <EntityLinkButton reference={{ kind: "project", id: projectId }} />
                ) : (
                  <span className="small muted">Not set</span>
                )}
              </div>
              <div className="field-group">
                <span className="field-label">Assignee</span>
                {assigneeId ? (
                  <EntityLinkButton reference={{ kind: "agent", id: assigneeId }} />
                ) : (
                  <span className="small muted">Unassigned</span>
                )}
              </div>
              <div className="field-group">
                <span className="field-label">Priority</span>
                <span
                  data-testid="task-detail-priority"
                  className={metadata.priority.isEmpty ? "small muted" : undefined}
                >
                  {metadata.priority.label}
                </span>
              </div>
              <div className="field-group">
                <span className="field-label">Importance</span>
                <span
                  data-testid="task-detail-importance"
                  className={metadata.importance.isEmpty ? "small muted" : undefined}
                >
                  {metadata.importance.label}
                </span>
              </div>
              <div className="field-group">
                <span className="field-label">Provider &amp; Model</span>
                <span className="mono small">
                  {asString(selectedTask.provider) || "Worker default"} / {asString(selectedTask.model) || "session default"}
                </span>
              </div>
              <div className="field-group">
                <span className="field-label">Workspace</span>
                {metadata.workspaceRef ? (
                  <span
                    className="mono small"
                    data-testid="task-detail-workspace"
                    style={{ overflowWrap: "anywhere" }}
                  >
                    {metadata.workspaceRef}
                  </span>
                ) : (
                  <span className="small muted" data-testid="task-detail-workspace">
                    Not bound
                  </span>
                )}
              </div>
              <div className="field-group">
                <span className="field-label">Generations</span>
                <span className="small muted">
                  Spec v{asNumber(selectedTask.spec_generation) ?? 1} · Result v{asNumber(selectedTask.result_generation) ?? 0} · Rev {rev}
                </span>
              </div>
              {verificationObj && (
                <div className="field-group">
                  <span className="field-label">Verification</span>
                  <span className="small">
                    Accepted by {resolveEntityLabel(asString(verificationObj.actor_id) ?? "")}
                  </span>
                  <span className="small muted">
                    Spec v{asNumber(verificationObj.spec_generation) ?? asNumber(selectedTask.spec_generation) ?? 1} · Result v{asNumber(verificationObj.result_generation) ?? asNumber(selectedTask.result_generation) ?? 0}
                  </span>
                </div>
              )}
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
            disabled={!canWrite}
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
          disabled={!canWrite}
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

              {supportQueue.length > 0 && (
                <div>
                  <div className="field-label" style={{ marginBottom: 6 }}>SUPPORT TO COORDINATE ({supportQueue.length})</div>
                  {supportQueue.map(({ parent, request }) => (
                    <button
                      type="button"
                      className={`list-row ${selectedTaskId === request.task_id ? "active" : ""}`}
                      key={asString(request.task_id)}
                      onClick={() => openEntityReference({ kind: "task", id: String(request.task_id) })}
                    >
                      <div className="row-between small">
                        <strong>{asString(request.capability)}</strong>
                        <span>{formatTaskPriority(request.priority).label}</span>
                      </div>
                      <div className="small">{asString(request.outcome)}</div>
                      <span className="small muted">{asString(parent.title)}</span>
                    </button>
                  ))}
                </div>
              )}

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
                          disabled={!canWrite}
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
                        const cardPriority = formatTaskPriority(t.priority);
                        return (
                          <button
                            key={tid}
                            type="button"
                            className={`kanban-card ${selectedTaskId === tid ? "active" : ""}`}
                            onClick={() => setSelectedTaskId(tid)}
                          >
                            <strong style={{ fontSize: 13 }}>{asString(t.title)}</strong>
                            {taskBadge(t) && <div className="small muted">{taskBadge(t)}</div>}
                            <div className="row-between small muted">
                              <span>{resolveEntityLabel(asString(t.project_id) ?? "")}</span>
                              <span>{cardPriority.isEmpty ? "P—" : cardPriority.label}</span>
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
