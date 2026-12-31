import { useEffect, useState } from "react";
import { ArrowUpCircle, ChevronDown, ChevronRight, History, RefreshCw } from "lucide-react";
import { historyEntries, historyRange, type HistoryEntry } from "@shared/versionHistory";
import type { ReadQuery, ResourceState } from "@shared/types";

type Props = { loadResource: (query: ReadQuery) => Promise<ResourceState> };
type Catalog = { entries: HistoryEntry[]; local: boolean };

export function VersionHistory({ loadResource }: Props) {
  const [open, setOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [catalog, setCatalog] = useState<Catalog | null>();

  useEffect(() => {
    if (!open) return;
    let active = true;
    setCatalog(undefined);
    void (async () => {
      // A server can predate history support even when the local CLI has it.
      for (const kind of ["serverHistory", "foundationHistory"] as const) {
        try {
          const state = await loadResource({ kind });
          if (!active) return;
          if (state.failure) continue;
          const entries = historyEntries(state.value);
          setCatalog({ entries, local: kind === "foundationHistory" });
          return;
        } catch {
          if (!active) return;
        }
      }
      setCatalog(null);
    })();
    return () => { active = false; };
  }, [open, loadResource, reload]);

  return (
    <section className="card" aria-label="Foundation versions">
      <div className="row-between wrap">
        <button type="button" className="btn btn-ghost" aria-expanded={open}
          onClick={() => setOpen(!open)}>
          <History size={16} /> Version history
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        {open && catalog !== undefined && (
          <div className="row small muted">
            {catalog && (catalog.local ? "Local CLI" : "Foundation server")}
            <button type="button" className="btn btn-ghost btn-sm" aria-label="Reload version history"
              onClick={() => setReload((v) => v + 1)}>
              <RefreshCw size={13} />
            </button>
          </div>
        )}
      </div>
      {open && (catalog === undefined ? (
        <p role="status" className="muted">Loading version history…</p>
      ) : catalog === null ? (
        <p role="status" className="muted">
          Version history is unavailable. Check the connection and update the local agent-cli if needed.
        </p>
      ) : <Comparison entries={catalog.entries} />)}
    </section>
  );
}

function Comparison({ entries }: { entries: HistoryEntry[] }) {
  const releases = entries.filter((e) => ["tagged", "published"].includes(e.status));
  const [after, setAfter] = useState(releases.at(-2)?.version ?? "");
  const [through, setThrough] = useState(releases.at(-1)?.version ?? entries[entries.length - 1].version);
  const options = entries.slice().reverse().map((item) =>
    <option key={item.version} value={item.version}>{item.version}</option>);
  const reversed = entries.findIndex((e) => e.version === after) >
    entries.findIndex((e) => e.version === through);
  const changes = reversed ? [] : historyRange(entries, after, through).reverse();
  return (
    <>
      <div className="row wrap version-range">
        <label className="field-group">
          <span className="field-label">After</span>
          <select className="select" value={after} onChange={(event) => setAfter(event.target.value)}>
            <option value="">Beginning</option>
            {options}
          </select>
        </label>
        <label className="field-group">
          <span className="field-label">Through</span>
          <select className="select" value={through} onChange={(event) => setThrough(event.target.value)}>
            {options}
          </select>
        </label>
      </div>
      {!changes.length ? (
        <p role="status" className="muted">
          {reversed ? "Choose an ending version after the starting version." : "No changes between identical versions."}
        </p>
      ) : (
        <div className="version-changes" key={after + "/" + through}>
          {changes.map((item) => (
            <article key={item.version}>
              <div className="row">
                <strong>{item.version}</strong>
                <span className="badge badge-neutral">{item.status}</span>
              </div>
              <p>{item.summary}</p>
              {!!item.migrations?.length && (
                <>
                  <strong className="row small"><ArrowUpCircle size={14} /> Upgrade guidance</strong>
                  {item.migrations.map((note, i) => <p className="muted" key={i}>{note}</p>)}
                </>
              )}
            </article>
          ))}
        </div>
      )}
    </>
  );
}
