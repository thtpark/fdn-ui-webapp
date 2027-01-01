import type { JSONObject } from "@shared/types";
import { asBool, asNumber, asString } from "@shared/types";
import { isProjectLead, supportRoutes, type SupportRoute } from "@shared/taskCoordination";
import { useApp } from "../state/AppContext";

export function ProjectSupportRoutes({ project }: { project: JSONObject }) {
  const { snapshot, canWrite, writing, openEditor, resolveEntityLabel } = useApp();
  const routes = supportRoutes(project.support_routes);
  const revision = asNumber(project.revision);
  const authorized = isProjectLead(snapshot.actor, project);
  if (project.id === "project_adhoc" || (!authorized && !routes?.length)) return null;
  return (
    <section className="card" aria-label="Support routing">
      <div className="row-between wrap">
        <strong>Support routing</strong>
        {authorized && (
          <button type="button" className="btn btn-sm"
            disabled={!canWrite || writing || !routes || !revision}
            onClick={() => openEditor({
              kind: "projectRoutes", target: asString(project.id), revision,
              draftKey: ["projectRoutes", project.id, revision].join(":"),
              initial: project, contextTitle: asString(project.name),
            })}>
            Edit routes
          </button>
        )}
      </div>
      {!routes ? <p className="small muted">Update this client to edit the current routing policy.</p> :
        routes.length === 0 ? <p className="small muted">Project delegates coordinate requests individually.</p> :
          routes.map((r) => (
            <div className="row wrap small" key={r.capability} style={{ marginTop: 8 }}>
              <strong>{r.capability}</strong>
              <span>{r.agent_ids.map(resolveEntityLabel).join(", ")}</span>
              <span className="muted">{r.automatic ? "Automatic assignment" : "Delegate schedules"}</span>
            </div>
          ))}
    </section>
  );
}

export function SupportRouteFields({ routes, onChange }: {
  routes: SupportRoute[];
  onChange: (routes: SupportRoute[]) => void;
}) {
  const { agents } = useApp();
  const update = (i: number, changes: Partial<SupportRoute>) =>
    onChange(routes.map((route, n) => n === i ? { ...route, ...changes } : route));
  return (
    <>
      <span className="small muted">Choose agents who can provide each capability. Automatic assignment still requires the usual approvals.</span>
      {routes.map((r, i) => {
        const missing = r.agent_ids.filter((id) => !agents.some((a) => a.id === id));
        return (
          <fieldset className="card" key={i} style={{ display: "grid", gap: 8 }}>
            <legend className="small">Route {i + 1}</legend>
            <label className="field-group" htmlFor={"route-capability-" + i}>
              <span className="field-label">Capability</span>
              <input id={"route-capability-" + i} className="input"
                value={r.capability} onChange={(e) => update(i, { capability: e.target.value })} />
            </label>
            <div className="field-group" style={{ maxHeight: 180, overflow: "auto" }}>
              {agents.map((agent) => {
                const id = asString(agent.id);
                if (!id) return null;
                const checked = r.agent_ids.includes(id);
                const unavailable = asBool(agent.active) === false || asBool(agent.banned);
                return (
                  <label key={id} className="row small">
                    <input type="checkbox" checked={checked} disabled={!checked && unavailable}
                      onChange={() => update(i, { agent_ids: checked ? r.agent_ids.filter((v) => v !== id) : [...r.agent_ids, id] })} />
                    {asString(agent.name) ?? id}{unavailable ? " · Unavailable" : ""}
                  </label>
                );
              })}
              {missing.map((id) => (
                <label key={id} className="row small">
                  <input type="checkbox" checked onChange={() => update(i, { agent_ids: r.agent_ids.filter((v) => v !== id) })} />
                  {id} · Outside loaded roster
                </label>
              ))}
            </div>
            {r.agent_ids.length > 1 && (
              <span className="small muted">Tie order · {r.agent_ids.map((id) =>
                asString(agents.find((a) => a.id === id)?.name) ?? id).join(" → ")}</span>
            )}
            <label className="row small">
              <input type="checkbox" checked={r.automatic} onChange={(e) => update(i, { automatic: e.target.checked })} />
              Assign automatically
            </label>
            <button type="button" className="btn btn-sm" onClick={() => onChange(routes.filter((_, n) => i !== n))}>Remove route</button>
          </fieldset>
        );
      })}
      <button type="button" className="btn btn-sm"
        onClick={() => onChange([...routes, { capability: "", agent_ids: [], automatic: false }])}>
        Add route
      </button>
      {!routes.length && <span className="small muted">Publishing an empty list clears all routes.</span>}
    </>
  );
}
