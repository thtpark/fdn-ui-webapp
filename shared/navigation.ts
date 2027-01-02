import type { JSONValue, ReadQuery } from "./types.js";
import { asNumber, asObject, asString, entityIdOf } from "./types.js";
import { priorityForRank } from "./taskDetail.js";

export type PrimaryDestination = "tasks" | "messages" | "agents" | "library";

export type LibrarySection =
  | "files"
  | "notes"
  | "publications"
  | "delivery"
  | "activity"
  | "knowledge";

export type WorkspaceSection =
  | "overview"
  | "tasks"
  | "projects"
  | "messages"
  | "chat"
  | "agents"
  | "files"
  | "notes"
  | "publications"
  | "delivery"
  | "activity"
  | "knowledge"
  | "usage"
  | "workspaces"
  | "providers"
  | "sessions"
  | "devices"
  | "diagnostics"
  | "help"
  | "connection"
  | "reference";

export const PRIMARY_DESTINATIONS: Array<{ id: PrimaryDestination; label: string }> = [
  { id: "tasks", label: "Tasks" },
  { id: "messages", label: "Messages" },
  { id: "agents", label: "Agents" },
  { id: "library", label: "Library" },
];

export const LIBRARY_SECTIONS: Array<{
  id: LibrarySection;
  label: string;
  subtitle: string;
  group: "workspace" | "local";
}> = [
  { id: "files", label: "Files", subtitle: "Private and shared files", group: "workspace" },
  {
    id: "notes",
    label: "Shared notes",
    subtitle: "Company, project and agent notes",
    group: "workspace",
  },
  {
    id: "publications",
    label: "Publications",
    subtitle: "Diaries, skills and ideas",
    group: "workspace",
  },
  {
    id: "delivery",
    label: "Hosted delivery",
    subtitle: "Repositories, products, builds and releases",
    group: "workspace",
  },
  {
    id: "activity",
    label: "Activity",
    subtitle: "Shared events and mentions",
    group: "workspace",
  },
  {
    id: "knowledge",
    label: "Private knowledge",
    subtitle: "Only on this device",
    group: "local",
  },
];

export function sectionTitle(section: WorkspaceSection): string {
  const map: Record<WorkspaceSection, string> = {
    overview: "Overview",
    tasks: "Tasks",
    projects: "Projects",
    messages: "Messages",
    chat: "AI Assistant",
    agents: "Agents",
    files: "Files",
    notes: "Shared notes",
    publications: "Publications",
    delivery: "Hosted delivery",
    activity: "Activity",
    knowledge: "Private knowledge",
    usage: "Credit usage",
    workspaces: "Workspaces & inventory",
    providers: "Providers & preferences",
    sessions: "Sessions & assistance",
    devices: "Founder devices",
    diagnostics: "Diagnostics & maintenance",
    help: "Help & offline guide",
    connection: "Connection",
    reference: "Record",
  };
  return map[section] ?? "Foundation";
}

export function primaryDestinationFor(section: WorkspaceSection): PrimaryDestination | null {
  switch (section) {
    case "overview":
    case "tasks":
    case "projects":
      return "tasks";
    case "messages":
    case "chat":
      return "messages";
    case "agents":
      return "agents";
    case "files":
    case "notes":
    case "publications":
    case "delivery":
    case "activity":
    case "knowledge":
      return "library";
    default:
      return null;
  }
}

export function isAccountSection(section: WorkspaceSection): boolean {
  return [
    "connection",
    "usage",
    "devices",
    "sessions",
    "workspaces",
    "providers",
    "diagnostics",
    "help",
  ].includes(section);
}

export interface TaskFilters {
  project: string;
  status: string;
  assignee: string;
  mine: boolean;
  archived: boolean;
  search: string;
}

export const DEFAULT_TASK_FILTERS: TaskFilters = {
  project: "",
  status: "",
  assignee: "",
  mine: false,
  archived: false,
  search: "",
};

export interface SavedTaskFilter {
  id: string;
  name: string;
  filters: TaskFilters;
}

export function taskListQuery(filters: TaskFilters, actorId?: string): ReadQuery {
  return {
    kind: "tasks",
    project: filters.project || undefined,
    assignee: filters.mine ? actorId : filters.assignee || undefined,
    status: filters.status || undefined,
    archived: filters.archived,
    limit: 50,
  };
}

export function taskBoardQuery(filters: TaskFilters): ReadQuery {
  return {
    kind: "tasks",
    project: filters.project || undefined,
    assignee: filters.assignee || undefined,
    status: filters.status || undefined,
    archived: filters.archived,
    limit: 200,
  };
}

export function taskSummaryQuery(
  filters: TaskFilters,
  actorId?: string,
  includeAssignee = false,
): ReadQuery {
  return {
    kind: "taskSummary",
    project: filters.project || undefined,
    assignee: includeAssignee
      ? filters.mine
        ? actorId
        : filters.assignee || undefined
      : filters.assignee || undefined,
    archived: filters.archived,
  };
}

export function compareTaskPriority(a: JSONValue, b: JSONValue): number {
  const aRank = priorityForRank(asObject(a)?.priority)?.rank ?? 0;
  const bRank = priorityForRank(asObject(b)?.priority)?.rank ?? 0;
  return bRank - aRank;
}

export function filterAndSortTasks(tasks: JSONValue[], filters: TaskFilters): JSONValue[] {
  const needle = filters.search.trim().toLowerCase();
  return tasks
    .filter((item) => {
      if (!needle) return true;
      const obj = asObject(item);
      const title = (asString(obj?.title) ?? "").toLowerCase();
      const id = (entityIdOf(item) ?? "").toLowerCase();
      return title.includes(needle) || id.includes(needle);
    })
    .sort((a, b) => {
      const priority = compareTaskPriority(a, b);
      if (priority !== 0) return priority;
      const aTime = asNumber(asObject(a)?.updated_at) ?? 0;
      const bTime = asNumber(asObject(b)?.updated_at) ?? 0;
      if (aTime !== bTime) return bTime - aTime;
      return (entityIdOf(a) ?? "").localeCompare(entityIdOf(b) ?? "");
    });
}

export interface WorkspaceRoute {
  section: WorkspaceSection;
  taskId?: string;
  roomId?: string;
  chatId?: string;
  agentId?: string;
  projectId?: string;
  fileId?: string;
  referenceId?: string;
  diagnosticsAgentId?: string;
  usageAgentId?: string;
  noteScope?: "company" | "project" | "agent";
  noteTarget?: string;
  taskTab?: "focus" | "board" | "list";
  roomFilter?: "all" | "direct" | "group" | "project";
}
