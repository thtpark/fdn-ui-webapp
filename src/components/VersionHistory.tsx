import { useEffect, useId, useState } from "react";
import { ArrowUpCircle, ChevronDown, ChevronRight, History, RefreshCw } from "lucide-react";
import {
  historyArguments, historyPage, historyPrefix, historyVersion, historyViews,
  type HistoryEntry, type HistoryPage, type HistoryView,
} from "@shared/versionHistory";
import type { ReadQuery, ResourceState } from "@shared/types";

type Props = { loadResource: (query: ReadQuery) => Promise<ResourceState> };
type Source = "serverHistory" | "foundationHistory";
type Request = { view: HistoryView; start: string; end: string; cursors: string[]; source?: Source };
type Result = { request: Request; page: HistoryPage; source: Source; cachedAt?: number };
const initial: Request = { view: "releases", start: "", end: "", cursors: [] };

export function VersionHistory({ loadResource }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <section className="card" aria-label="Foundation versions">
      <button type="button" className="btn btn-ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
        <History size={16} /> Version history
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {open && <HistoryBrowser loadResource={loadResource} />}
    </section>
  );
}

function HistoryBrowser({ loadResource }: Props) {
  const [request, setRequest] = useState<Request>(initial);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const current = result?.request === request ? result : undefined;
  const source = current?.source ?? request.source;
  const page = current?.page;
  const { view, cursors } = request;

  useEffect(() => {
    let active = true;
    setError("");
    void (async () => {
      // Choose one source on open. Never send a server cursor to the local
      // subset, nor silently switch timelines during a comparison.
      const sources: Source[] = request.source ? [request.source] : ["serverHistory", "foundationHistory"];
      for (const kind of sources) {
        const query: ReadQuery = { kind, view: request.view, limit: 50,
          start: request.start || undefined, end: request.end || undefined, cursor: request.cursors.at(-1) };
        try {
          const state = await loadResource(query);
          if (!active) return;
          if (state.failure) {
            if (request.source || state.failureCode === "invalid" || state.failureCode === "permission-denied") {
              setError(state.failure);
              return;
            }
            continue;
          }
          const page = historyPage(state.value, query);
          setResult({ request, page, source: kind, cachedAt: state.historyCachedAt });
          return;
        } catch {
          if (!active) return;
        }
      }
      setError("Version history is unavailable. Check the connection and update the local agent-cli if needed.");
    })();
    return () => { active = false; };
  }, [loadResource, request]);

  function change(update: Partial<Request>) {
    setError("");
    setRequest({ ...request, source, cursors: [], ...update });
  }

  function compare() {
    try {
      const from = historyVersion(start.trim());
      const to = historyVersion(end.trim());
      historyArguments({ kind: source ?? "serverHistory", start: from, end: to });
      change({ start: from, end: to });
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const label = current?.cachedAt
    ? "Saved server page · " + new Date(current.cachedAt).toLocaleString()
    : source === "serverHistory" ? "Foundation server" : source ? "Local CLI" : "";

  return (
    <div className="version-browser">
      <div className="row-between wrap">
        <div role="group" className="segmented wrap" aria-label="History view">
          {(Object.keys(historyViews) as HistoryView[]).map((item) => (
            <button key={item} type="button" aria-pressed={item === view} className={item === view ? "active" : ""}
              onClick={() => change({ view: item })}>{historyViews[item]}</button>
          ))}
        </div>
        <div className="row small muted">
          {label}
          <button type="button" className="btn btn-ghost btn-sm" aria-label="Reload version history"
            onClick={() => change({ source: undefined })}><RefreshCw size={13} /></button>
        </div>
      </div>
      {page?.partial && <p className="small muted">Recent history only · {page.earliest} – {page.latest}</p>}
      <form className="row wrap version-range" onSubmit={(event) => { event.preventDefault(); compare(); }}>
        <VersionField label="After" placeholder="Beginning" value={start} setValue={setStart}
          source={source} loadResource={loadResource} />
        <VersionField label="Through" placeholder="Latest" value={end} setValue={setEnd}
          source={source} loadResource={loadResource} />
        <button className="btn btn-primary" type="submit">Compare</button>
        {(start || end || request.start || request.end) && (
          <button className="btn btn-ghost" type="button" onClick={() => {
            setStart(""); setEnd(""); change({ start: "", end: "" });
          }}>Reset range</button>
        )}
      </form>
      {error && <p role="alert">{error}</p>}
      {!page && !error && <p role="status" className="muted">Loading version history…</p>}
      <div className="row-between wrap small muted">
        {page && <span role="status">{page.summary}</span>}
        {(cursors.length > 0 || page?.next_cursor) && (
          <div className="row">
            <button type="button" className="btn btn-sm" disabled={!cursors.length}
              onClick={() => change({ cursors: cursors.slice(0, -1) })}>Newer</button>
            <span>Page {cursors.length + 1}</span>
            <button type="button" className="btn btn-sm" disabled={!page?.next_cursor}
              onClick={() => page?.next_cursor && change({ cursors: [...cursors, page.next_cursor] })}>Older</button>
          </div>
        )}
      </div>
      {page && !page.entries.length && request.start !== request.end && (
        <p className="muted">No matching changes.</p>
      )}
      {page && <Entries entries={page.entries} />}
    </div>
  );
}

type FieldProps = Props & {
  label: string;
  placeholder: string;
  value: string;
  setValue: (value: string) => void;
  source?: Source;
};

function VersionField({ label, placeholder, value, setValue, source, loadResource }: FieldProps) {
  const id = useId();
  const [focused, setFocused] = useState(false);
  const [options, setOptions] = useState<string[]>([]);
  useEffect(() => {
    setOptions([]);
    if (!value || !focused || !source) return;
    let search: string;
    try { search = historyPrefix(value.trim()); } catch { return; }
    if (!search) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const query: ReadQuery = { kind: source, view: "releases", search, limit: 8 };
        const state = await loadResource(query);
        if (active && !state.failure) setOptions(historyPage(state.value, query).entries.map((e) => e.version));
      } catch { /* Exact version entry works without suggestions. */ }
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [focused, value, source, loadResource]);

  return (
    <label className="field-group">
      <span className="field-label">{label}</span>
      <input type="text" className="input" placeholder={placeholder} list={id} maxLength={64} value={value}
        autoComplete="off" spellCheck={false} onChange={(e) => setValue(e.target.value)}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} />
      <datalist id={id}>{options.map((v) => <option key={v} value={v} />)}</datalist>
    </label>
  );
}

function Entries({ entries }: { entries: HistoryEntry[] }) {
  return (
    <div className="version-changes">
      {entries.map((item) => (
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
  );
}
