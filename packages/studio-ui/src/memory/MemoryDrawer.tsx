import { useEffect, useRef, useState, type ReactElement } from "react";
import type { StudioMemoryCreate, StudioMemoryRecord, StudioMemorySearchMode, StudioMemoryUpdate, StudioMemoryWriteScope, StudioRunMemory, StudioRunMemoryQuery } from "@omega/studio-protocol/client";
import type { DrawerProps } from "../app/registry.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { isRefusalWords, refusedOnAttempt, refusedReason, serverRefusedWords } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { Icon } from "../icons/icons.js";
import { isRunExecuting } from "../run/status.js";
import { filterMemories, memoryScopes } from "./memory-filter.js";
import { StoreBrowser, type StoreReads } from "./StoreBrowser.js";
import { useDrawerEscape } from "../app/chunk-frame.js";
import { DrawerLine, MEMORY_LOADING, MemoryAbout, MemoryFrame, MemoryNoRun } from "./memory-frame.js";
import "../receipts/receipts.css";
import "./memory.css";

function InlineMemoryEditor({ record, onUpdate, gate, close }: {
  readonly record: StudioMemoryRecord;
  readonly onUpdate: UpdateMemory;
  readonly gate: MemoryWriteGate;
  readonly close: () => void;
}): ReactElement {
  const [content, setContent] = useState(record.content);
  const [tagText, setTagText] = useState(record.tags.join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [refusal, setRefusal] = useState<string>();
  const saving = useRef(false);
  const tags = tagText === record.tags.join(", ") ? record.tags : tagText.split(",").map((tag) => tag.trim()).filter(Boolean);
  const invalid = content.trim().length < 1 || content.length > 10000 || tags.length > 20 || tags.some((tag) => tag.length > 64);
  const save = async () => {
    if (saving.current || invalid || gate.refused !== null) return;
    saving.current = true; setBusy(true); setError(undefined); setRefusal(undefined);
    try { await onUpdate(record.id, { content, tags }); close(); }
    catch (failure) { const said = gate.said(failure); if (said !== undefined) setRefusal(said); else setError("Could not save this memory. Try again."); }
    finally { saving.current = false; setBusy(false); }
  };
  return <div className="memory-edit memory-inline-edit" data-testid="memory-inline-edit" data-local-escape="">
    <label>Edit memory content<textarea aria-label="Edit memory content" value={content} maxLength={10000} disabled={busy} autoFocus onChange={(event) => setContent(event.target.value)} /></label>
    <label>Edit memory tags<input aria-label="Edit memory tags" value={tagText} disabled={busy} placeholder="Comma-separated tags" onChange={(event) => setTagText(event.target.value)} /></label>
    <div className="memory-inline-actions">
      <button type="button" data-testid="memory-inline-save" disabled={busy || invalid} onClick={() => { void save(); }}>Save</button>
      <button type="button" data-testid="memory-inline-cancel" disabled={busy} onClick={close}>Cancel</button>
    </div>
    {refusal !== undefined && <p role="status"><RefusedNote reason={refusal} /></p>}
    {error !== undefined && <p role="status">{error}</p>}
  </div>;
}

export function MemoryList({ memory, query = "", scope = "", prefiltered = false, onOpen, onUpdate, gate = OPEN_GATE }: {
  readonly memory: StudioRunMemory; readonly query?: string; readonly scope?: string; readonly prefiltered?: boolean;
  readonly onOpen?: (record: StudioMemoryRecord) => void;
  readonly onUpdate?: UpdateMemory | undefined;
  readonly gate?: MemoryWriteGate;
}): ReactElement {
  const [editingId, setEditingId] = useState<string>();
  if (!memory.available) return <p>{memory.reason}</p>;
  const records = prefiltered ? memory.records : filterMemories(memory.records, query, scope);
  const summary = prefiltered && memory.searchMode !== undefined
    ? `${memory.searchMode === "semantic" ? "Semantic search" : "Word search"} · ${records.length} ${records.length === 1 ? "match" : "matches"}`
    : `${records.length} of ${memory.records.length}`;
  return <><p className="receipt-who" role="status" data-testid="memory-count">{summary}</p>
    {records.length === 0 ? <p>{query.trim() !== "" || scope !== "" || memory.records.length > 0 ? "No memories match." : "No memories for this conversation yet."}</p> :
      <ul className="receipts">{records.map((record) => {
        const changeable = !Object.hasOwn(record, "changeable") || record.changeable !== false;
        const inlineEditing = editingId === record.id && changeable && onUpdate !== undefined;
        return <li className="receipt" key={record.id}>
          {inlineEditing ? <InlineMemoryEditor record={record} onUpdate={onUpdate} gate={gate} close={() => setEditingId(undefined)} /> : <>
            <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{record.content}</p>
            <p className="receipt-who">Scope: {Object.hasOwn(record, "scope") ? record.scope : ""}</p>
            <p className="receipt-why" style={{ overflowWrap: "anywhere" }}>{record.tags.join(" · ")}</p>
            <time className="receipt-why" dateTime={record.createdAt}>{record.createdAt}</time>
            <div className="memory-card-actions">
              {onOpen !== undefined && <button type="button" className="link-button memory-open" onClick={() => onOpen(record)}>View details</button>}
              {changeable && onUpdate !== undefined && <button type="button" className="link-button memory-quick-edit" data-testid="memory-inline-edit-open"
                disabled={gate.refused !== null} data-refused={gate.refused === null ? undefined : true} title={gate.refused ?? undefined}
                onClick={() => { if (gate.refused === null) setEditingId(record.id); }}>Quick edit</button>}
            </div>
          </>}
        </li>;
      })}</ul>}
  </>;
}

/**
 * What this caller's role says about writing memories ("memory:write", caller-may.ts): `refused` is why Add, Edit and Delete are off
 * (null: they are live), and `said` words a refusal still met on an attempt (undefined for any other failure).
 */
export interface MemoryWriteGate {
  readonly refused: string | null;
  readonly said: (error: unknown) => string | undefined;
}
const OPEN_GATE: MemoryWriteGate = { refused: null, said: () => undefined };

type DeleteMemory = (recordId: string) => Promise<void>;
type UpdateMemory = (recordId: string, patch: StudioMemoryUpdate) => Promise<StudioMemoryRecord>;
export function MemoryDetail({ record, close, onDelete, onUpdate, gate = OPEN_GATE }: { readonly record: StudioMemoryRecord; readonly close: () => void; readonly onDelete?: DeleteMemory | undefined; readonly onUpdate?: UpdateMemory | undefined; readonly gate?: MemoryWriteGate }): ReactElement {
  const [confirm, setConfirm] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState<string>(), [refusal, setRefusal] = useState<string>();
  const refused = gate.refused;
  const [editing, setEditing] = useState(false), [content, setContent] = useState(record.content), [tagText, setTagText] = useState(record.tags.join(", "));
  const tags = tagText === record.tags.join(", ") ? record.tags : tagText.split(",").map((tag) => tag.trim()).filter(Boolean);
  const changeable = !Object.hasOwn(record, "changeable") || record.changeable !== false;
  const scope = Object.hasOwn(record, "scope") ? record.scope : undefined;
  const shared = scope === "global" || (scope === "session" && Object.hasOwn(record, "shared") && record.shared === true);
  const permitted = useRef(changeable); permitted.current = changeable;
  useEffect(() => { if (!changeable) { setEditing(false); setConfirm(false); setError(undefined); } }, [changeable]);
  useEffect(() => { permitted.current = changeable; return () => { permitted.current = false; }; }, [changeable]);
  const deleting = useRef(false);
  const save = async () => {
    if (!permitted.current || onUpdate === undefined || deleting.current) return;
    deleting.current = true; setBusy(true); setError(undefined); setRefusal(undefined);
    try { await onUpdate(record.id, { content, tags }); setEditing(false); }
    catch (failure) { const said = gate.said(failure); if (said !== undefined) setRefusal(said); else setError("Could not save this memory. Try again."); }
    finally { deleting.current = false; setBusy(false); }
  };
  const remove = async () => {
    if (!permitted.current || onDelete === undefined || deleting.current) return;
    deleting.current = true; setBusy(true); setError(undefined); setRefusal(undefined);
    try { await onDelete(record.id); setConfirm(false); }
    catch (failure) { const said = gate.said(failure); if (said !== undefined) { setRefusal(said); setConfirm(false); } else setError("Could not delete this memory. Try again."); }
    finally { deleting.current = false; setBusy(false); }
  };
  const button = useRef<HTMLButtonElement>(null), keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { (confirm ? keep.current : button.current)?.focus(); }, [confirm]);
  return <section className="memory-detail" aria-label="Memory detail">
    <header className="memory-detail-head"><h3>Memory detail</h3>
      <button ref={button} type="button" className="icon-button" aria-label="Close memory detail" onClick={close}><Icon name="cross" /></button></header>
    <p className="memory-content">{record.content}</p>
    <dl className="receipt-chain"><dt>Scope</dt><dd>{record.scope}</dd>
      <dt>Tags</dt><dd>{record.tags.length === 0 ? "None" : record.tags.join(" · ")}</dd>
      <dt>Created</dt><dd><time dateTime={record.createdAt}>{record.createdAt}</time></dd></dl>
    <h4>Metadata</h4><pre className="memory-content">{JSON.stringify(record.metadata ?? {}, null, 2)}</pre>
    {!changeable && shared && <p>Shared memory: only an administrator can change it.</p>}
    {changeable && (editing ? <div className="memory-edit">
      <label>Memory content<textarea aria-label="Memory content" value={content} maxLength={10000} disabled={busy} autoFocus onChange={(event) => setContent(event.target.value)} /></label>
      <label>Memory tags<input aria-label="Memory tags" value={tagText} disabled={busy} placeholder="Comma-separated tags" onChange={(event) => setTagText(event.target.value)} /></label>
      <button type="button" disabled={busy || onUpdate === undefined || content.length < 1 || content.length > 10000 || tags.length > 20 || tags.some((tag) => tag.length > 64)} onClick={() => { void save(); }}>Save</button>
      <button type="button" disabled={busy} onClick={() => { setEditing(false); setError(undefined); }}>Cancel</button></div> :
      onUpdate !== undefined && !confirm && <button type="button" disabled={refused !== null} data-refused={refused === null ? undefined : true} title={refused ?? undefined}
        aria-describedby={refused === null ? undefined : "memory-detail-why"} onClick={() => { if (!permitted.current || refused !== null) return; setRefusal(undefined); setContent(record.content); setTagText(record.tags.join(", ")); setError(undefined); setEditing(true); }}>Edit</button>)}
    {changeable && !editing && onDelete !== undefined && (confirm ? <div role="group" aria-label="Delete memory confirmation"><p>Delete this memory? This can't be undone.</p>
      <button type="button" disabled={busy} onClick={() => { void remove(); }}>Delete</button>
      <button ref={keep} type="button" disabled={busy} onClick={() => { setConfirm(false); setError(undefined); }}>Keep</button></div> :
      <button type="button" disabled={refused !== null} data-refused={refused === null ? undefined : true} title={refused ?? undefined}
        aria-describedby={refused === null ? undefined : "memory-detail-why"} onClick={() => { if (permitted.current && refused === null) { setRefusal(undefined); setConfirm(true); } }}>Delete</button>)}
    {changeable && !editing && !confirm && (onUpdate !== undefined || onDelete !== undefined) && <RefusedNote reason={refused} id="memory-detail-why" className="refused-line" />}
    {refusal !== undefined && <p role="status"><RefusedNote reason={refusal} /></p>}
    {error !== undefined && <p role="status">{error}</p>}
  </section>;
}

type CreateMemory = (draft: StudioMemoryCreate) => Promise<StudioMemoryRecord>;
function MemoryCreate({ scopes, onCreate, close, gate }: { readonly scopes: readonly StudioMemoryWriteScope[]; readonly onCreate: CreateMemory; readonly close: () => void; readonly gate: MemoryWriteGate }): ReactElement {
  const [content, setContent] = useState(""), [tagText, setTagText] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState<string>(), [refusal, setRefusal] = useState<string>();
  const [scope, setScope] = useState<StudioMemoryWriteScope>(scopes.includes("session") ? "session" : scopes[0] ?? "session");
  const saving = useRef(false), tags = tagText.split(",").map((tag) => tag.trim()).filter(Boolean);
  const invalid = content.trim().length < 1 || content.length > 10000 || tags.length > 20 || tags.some((tag) => tag.length > 64) || !scopes.includes(scope);
  const save = async () => {
    if (saving.current || invalid || gate.refused !== null) return;
    saving.current = true; setBusy(true); setError(undefined); setRefusal(undefined);
    try { await onCreate({ content: content.trim(), tags, scope }); close(); }
    catch (failure) { const said = gate.said(failure); if (said !== undefined) setRefusal(said); else setError("Could not save this memory. Try again."); }
    finally { saving.current = false; setBusy(false); }
  };
  return <form className="memory-edit" aria-label="Add memory" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <label>Memory content<textarea aria-label="Memory content" required maxLength={10000} value={content} disabled={busy} autoFocus onChange={(event) => setContent(event.target.value)} /></label>
    <label>Memory tags<input aria-label="Memory tags" value={tagText} disabled={busy} placeholder="Comma-separated tags (optional)" onChange={(event) => setTagText(event.target.value)} /></label>
    <label>Memory scope<select aria-label="Memory scope" className="select" value={scope} disabled={busy} onChange={(event) => { const selected = scopes.find((value) => value === event.target.value); if (selected !== undefined) setScope(selected); }}>
      {scopes.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
    <button type="button" disabled={busy || invalid} onClick={() => { void save(); }}>Save</button>
    <button type="button" disabled={busy} onClick={close}>Cancel</button>{error !== undefined && <p role="status">{error}</p>}
    {refusal !== undefined && <p role="status"><RefusedNote reason={refusal} /></p>}
  </form>;
}

type SearchMemory = (query: StudioRunMemoryQuery & { readonly q: string; readonly mode: StudioMemorySearchMode }) => Promise<StudioRunMemory>;
type BrowserSearchMode = "filter" | "search";

export function MemoryBrowser({ memory, onDelete, onUpdate, onCreate, onSearch, gate = OPEN_GATE }: {
  readonly memory: StudioRunMemory; readonly onDelete?: DeleteMemory | undefined; readonly onUpdate?: UpdateMemory | undefined;
  readonly onCreate?: CreateMemory | undefined; readonly onSearch?: SearchMemory | undefined; readonly gate?: MemoryWriteGate;
}): ReactElement {
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("");
  const [searchMode, setSearchMode] = useState<BrowserSearchMode>("filter");
  const [semanticState, setSemanticState] = useState<{ readonly key: string; readonly loading: boolean; readonly result?: StudioRunMemory; readonly error?: string }>();
  const [selectedId, setSelectedId] = useState<string>();
  const search = useRef<HTMLInputElement>(null);
  const searchFn = useRef(onSearch);
  searchFn.current = onSearch;
  const searchSeq = useRef(0);
  const trimmedQuery = query.trim();
  // Search asks the store: by meaning where it can compare meanings, else by words, and the choice says which.
  const byMeaning = memory.available && Object.hasOwn(memory, "semanticSearch") && memory.semanticSearch === true;
  const storeMode: StudioMemorySearchMode = byMeaning ? "semantic" : "lexical";
  const semanticActive = searchMode === "search" && onSearch !== undefined && trimmedQuery !== "";
  const semanticKey = semanticActive ? `${trimmedQuery}\0${scope}` : "";
  useEffect(() => {
    const runSearch = searchFn.current;
    if (!semanticActive || runSearch === undefined) return;
    const id = ++searchSeq.current;
    let active = true;
    const key = semanticKey;
    setSemanticState({ key, loading: true });
    const scoped = scope === "" ? undefined : scope as StudioMemoryRecord["scope"];
    void runSearch({ q: trimmedQuery, mode: storeMode, ...(scoped === undefined ? {} : { scope: scoped }) }).then(
      (result) => { if (active && id === searchSeq.current) setSemanticState({ key, loading: false, result }); },
      (error: unknown) => { if (active && id === searchSeq.current) setSemanticState({ key, loading: false, error: serverRefusedWords(error) ?? "Could not search memories. Try again." }); }
    );
    return () => { active = false; };
  }, [semanticActive, semanticKey, trimmedQuery, scope, memory, storeMode]);
  const activeSemantic = semanticActive && semanticState?.key === semanticKey ? semanticState : undefined;
  const shownMemory = semanticActive && activeSemantic?.result !== undefined ? activeSemantic.result : memory;
  const selected = shownMemory.available ? shownMemory.records.find((record) => record.id === selectedId) : undefined;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // A modal over the drawer (the shortcuts sheet) owns the keys: leave them to it.
      if (event.defaultPrevented || event.isComposing || document.querySelector('[aria-modal="true"]') !== null) return;
      if (event.key === "Escape" && selected !== undefined) {
        event.preventDefault(); event.stopPropagation(); setSelectedId(undefined); search.current?.focus(); return;
      }
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || search.current === null) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])") !== null) return;
      event.preventDefault(); event.stopPropagation(); search.current.focus();
    };
    // Capture before the page's shortcuts: Escape dismisses detail, not the whole drawer.
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [selected]);
  if (!memory.available) return <MemoryList memory={memory} />;
  const scopes = Object.hasOwn(memory, "writableScopes") ? memory.writableScopes ?? [] : [];
  if (adding && onCreate !== undefined && scopes.length > 0 && gate.refused === null) return <MemoryCreate scopes={scopes} gate={gate} close={() => { setAdding(false); search.current?.focus(); }}
    onCreate={async (draft) => { const record = await onCreate(draft); setQuery(""); setScope(""); setSelectedId(undefined); return record; }} />;
  return <>
    {onCreate !== undefined && scopes.length > 0 && <span className="refused-control">
      <button type="button" disabled={gate.refused !== null} data-refused={gate.refused === null ? undefined : true} title={gate.refused ?? undefined}
        aria-describedby={gate.refused === null ? undefined : "memory-add-why"} onClick={() => { if (gate.refused === null) setAdding(true); }}>Add memory</button>
      <RefusedNote reason={gate.refused} id="memory-add-why" className="refused-line" /></span>}
    <div className={onSearch !== undefined ? "memory-controls memory-controls-search" : "memory-controls"}>
      <label>Search memories<input ref={search} className="filter" type="search" value={query} placeholder={searchMode === "filter" ? "Search content and tags" : byMeaning ? "Search by meaning" : "Search by words"}
        title="Search memories ( / )" aria-keyshortcuts="/" onChange={(event) => { setQuery(event.target.value); setSelectedId(undefined); }} /></label>
      {onSearch !== undefined && <label>Search mode<select aria-label="Search mode" data-testid="memory-search-mode" className="select" value={searchMode === "filter" ? "filter" : storeMode}
        onChange={(event) => { setSearchMode(event.target.value === "filter" ? "filter" : "search"); setSelectedId(undefined); }}>
        <option value="filter">Filter</option>
        <option value={storeMode}>{byMeaning ? "Semantic" : "Words"}</option>
      </select></label>}
      <label>Scope<select className="select" value={scope} onChange={(event) => { setScope(event.target.value); setSelectedId(undefined); }}>
        <option value="">All</option>{memoryScopes(memory.records).map((value) => <option key={value} value={value}>{value}</option>)}
      </select></label>
    </div>
    {selected === undefined ? (
      semanticActive && activeSemantic?.loading ? <p className="receipt-who" role="status" data-testid="memory-searching">Searching memories…</p>
        : semanticActive && activeSemantic?.error !== undefined ? <p role="status">{activeSemantic.error}</p>
        : <MemoryList memory={shownMemory} query={query} scope={scope} prefiltered={semanticActive && activeSemantic?.result !== undefined}
            onOpen={(record) => setSelectedId(record.id)} onUpdate={onUpdate} gate={gate} />
    ) :
      <MemoryDetail key={selected.id} record={selected} onDelete={onDelete} gate={gate} close={() => { setSelectedId(undefined); search.current?.focus(); }}
        onUpdate={onUpdate === undefined ? undefined : async (id, patch) => { const edited = await onUpdate(id, patch); setSelectedId(edited.id); return edited; }} />}
  </>;
}
export function MemoryDrawer({ close, runId, run }: DrawerProps): ReactElement {
  const { connection, epoch, gate } = useConnection();
  const [refresh, setRefresh] = useState(0);
  const [loaded, setLoaded] = useState<{ connection: typeof connection; epoch: number; runId: string; memory?: StudioRunMemory; error?: string }>();
  const status = run !== undefined && Object.hasOwn(run, "status") ? run.status : undefined;
  // While the run executes the drawer only reads: its memory may still be changing under it.
  const writable = runId !== undefined && gate.kind === "ready" && (status === undefined || !isRunExecuting(status));
  // Adding, editing and deleting a memory is the server's "memory:write": a caller whose role leaves it out finds them off.
  const info = connection.info;
  const writeGate: MemoryWriteGate = { refused: refusedReason(info, "memory:write"), said: (error) => refusedOnAttempt(error, "memory:write", info) };
  useEffect(() => {
    if (runId === undefined) return;
    let active = true;
    const apply = (result: { memory?: StudioRunMemory; error?: string }) => { if (active) setLoaded({ connection, epoch, runId, ...result }); };
    void connection.call((api) => api.getRunMemory(runId)).then((memory) => apply({ memory }),
      (error: unknown) => apply({ error: serverRefusedWords(error) ?? "Could not read memories. Reopen Memory to try again." }));
    return () => { active = false; };
  }, [connection, epoch, runId, status, refresh]);
  useDrawerEscape(close);
  const remove: DeleteMemory | undefined = !writable || runId === undefined ? undefined : async (recordId) => {
    await connection.call((api) => api.deleteRunMemory(runId, recordId));
    setLoaded((before) => before?.connection === connection && before.epoch === epoch && before.runId === runId ? undefined : before);
    setRefresh((value) => value + 1);
  };
  const update: UpdateMemory | undefined = !writable || runId === undefined ? undefined : async (id, patch) => {
    const { record } = await connection.call((api) => api.updateRunMemory(runId, id, patch));
    setLoaded((before) => before?.connection === connection && before.epoch === epoch && before.runId === runId && before.memory?.available ?
      { ...before, memory: { ...before.memory, records: before.memory.records.map((item) => item.id === id ? record : item) } } : before);
    setRefresh((value) => value + 1); return record;
  };
  const create: CreateMemory | undefined = !writable || runId === undefined ? undefined : async (draft) => {
    const { record } = await connection.call((api) => api.createRunMemory(runId, draft));
    // Mutation responses from older servers lack permissions; display only the refreshed listing.
    setLoaded((before) => before?.connection === connection && before.epoch === epoch && before.runId === runId ? undefined : before);
    setRefresh((value) => value + 1); return record;
  };
  const searchMemories: SearchMemory | undefined = runId === undefined || gate.kind !== "ready" ? undefined
    : (query) => connection.call((api) => api.getRunMemory(runId, query));
  const current = loaded?.connection === connection && loaded.epoch === epoch && loaded.runId === runId ? loaded : undefined;
  const memory = current?.memory;
  // A LangGraph bridge entry has no Omega memory; when the server says it has a Store, browse that read-only instead.
  const store = memory !== undefined && !memory.available && Object.hasOwn(memory, "entryStore") && memory.entryStore === true;
  const reads: StoreReads | undefined = runId === undefined ? undefined : {
    namespaces: () => connection.call((api) => api.listRunStoreNamespaces(runId)),
    search: (search) => connection.call((api) => api.searchRunStore(runId, search)),
    item: (namespace, key) => connection.call((api) => api.getRunStoreItem(runId, namespace, key))
  };
  return <MemoryFrame close={close} busy={runId !== undefined && current === undefined}>
    <MemoryAbout />
    {runId === undefined ? <MemoryNoRun /> : store && reads !== undefined ? <StoreBrowser key={`${runId}:${epoch}`} scope={`${runId}:${String(epoch)}`} reads={reads} />
      : current?.memory !== undefined ? <MemoryBrowser key={`${runId}:${epoch}`} memory={current.memory} onDelete={remove} onUpdate={update} onCreate={create} onSearch={searchMemories} gate={writeGate} />
      : current?.error === undefined ? <DrawerLine text={MEMORY_LOADING} />
      : isRefusalWords(current.error) ? <p role="status"><RefusedNote reason={current.error} /></p> : <p>{current.error}</p>}
  </MemoryFrame>;
}
