import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  parseStudioThreadStateUpdate, type StudioThreadState, type StudioThreadStateUpdateResult, type StudioThreadSubgraphState
} from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { JsonEditor } from "../fork/JsonEditor.js";
import { parseEdited } from "../fork/fork-words.js";
import { useRoute } from "../router/useRoute.js";
import { HistoryValue } from "./HistoryValue.js";
import { readableValue } from "./history-value.js";
import { humanNode } from "./history-words.js";
import { withState, type RecordedChild } from "./recorded-children.js";
import { storedChildState } from "./stored-child.js";
import { tabStops, tabTarget } from "../app/useModalFocus.js";
import "./subgraph-state.css";

/** What a child's Edit state needs: whether the drawer is still open. */
export interface SubgraphEdit { readonly mounted: { readonly current: boolean } }

/**
 * The subgraph state one saved checkpoint recorded: the child graphs that ran to their end, from the saved point's own
 * run record (`recorded`, recorded-children.ts), and the ones the run stopped in (`GET .../state?checkpointId=…&subgraphs=true`),
 * read when opened. With `edit` (a bridge entry on an idle thread), a child that has a next step takes Edit state on its own namespace.
 */
export function SubgraphState({ threadId, checkpointId, edit, recorded = [] }: {
  readonly threadId: string; readonly checkpointId: string; readonly edit: SubgraphEdit | undefined; readonly recorded?: readonly RecordedChild[];
}): ReactElement {
  const finished = recorded.length > 0 && <section data-testid="subgraph-recorded" aria-label="Nested graphs that ran">
    <p className="receipt-who">Nested graphs that ran by this checkpoint, as the run recorded them.</p>
    <ul className="subgraph-list subgraph-top">{recorded.map((child, index) => <RecordedRow key={index} child={child} threadId={threadId} level={1} />)}</ul>
  </section>;
  return <>{finished}<StoppedChildren threadId={threadId} checkpointId={checkpointId} edit={edit} quiet={recorded.length > 0} /></>;
}

/**
 * The nested graph state of one saved point, over the page and as wide as it allows (not in the history's narrow
 * column): Esc, Close or a click outside closes it and gives focus back to what opened it.
 */
export function NestedStateSheet({ title, close, children }: { readonly title: string; readonly close: () => void; readonly children: ReactNode }): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const shut = useRef(close);
  shut.current = close;
  useEffect(() => {
    if (typeof window === "undefined" || typeof HTMLElement === "undefined") return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    root.current?.querySelector<HTMLButtonElement>("button")?.focus();
    // Ahead of the history's own Esc and Tab (on the document), so Esc closes only this and Tab stays in it.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); shut.current(); return; }
      if (event.key !== "Tab" || root.current === null) return;
      event.stopImmediatePropagation();
      const target = tabTarget(tabStops(root.current), document.activeElement as HTMLElement | null, event.shiftKey);
      if (target !== undefined) { event.preventDefault(); target.focus(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => { window.removeEventListener("keydown", onKey, true); if (opener?.isConnected === true) opener.focus(); };
  }, []);
  const sheet = <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet nested-state-sheet" role="dialog" aria-modal="true" aria-label={title} data-testid="nested-state-sheet"
      onClick={(event) => event.stopPropagation()}>
      <header className="nested-state-head"><h2 className="sheet-title">{title}</h2>
        <button type="button" className="button" data-variant="secondary" data-testid="nested-state-close" onClick={close}>Close</button></header>
      {children}
    </div>
  </div>;
  // Over the page, outside the history's column; where there is no page (a server render) it stays in place.
  return typeof document !== "undefined" && typeof HTMLElement !== "undefined" && document.body instanceof HTMLElement ? createPortal(sheet, document.body) : sheet;
}

/** Nested graphs and state keys this many levels in start open; deeper ones start folded. */
const OPEN_LEVELS = 2;
const count = (size: number, one: string, many: string): string => `${size} ${size === 1 ? one : many}`;
/** How many fields a value lays out as ("2 state keys"), or nothing for a plain value. */
function fieldCount(value: unknown, what: "" | "state " = ""): string | undefined {
  const readable = readableValue(value);
  if (readable.kind !== "fields") return undefined;
  return Array.isArray(value) ? count(readable.fields.length, "item", "items") : count(readable.fields.length, `${what}key`, `${what}keys`);
}
const summary = (parts: readonly (string | undefined | false)[]): string => parts.filter((part): part is string => typeof part === "string").join(" · ");

/** The button that opens or folds one node of the nested state; folded, the count of what it holds follows it. */
function FoldButton({ name, open, toggle, folded }: { readonly name: string; readonly open: boolean; readonly toggle: () => void; readonly folded: string }): ReactElement {
  return <><button type="button" className="subgraph-fold" data-testid="nested-fold" data-name={name} aria-expanded={open} onClick={toggle}>{name}</button>
    {!open && folded !== "" && <span className="muted subgraph-folded"> · {folded}</span>}</>;
}

/**
 * A state value with each key that holds more fields folding on its own: keys past OPEN_LEVELS start folded, so a value
 * repeated deep in a child's state reads as one line until it is opened. Plain values read as in the Details (HistoryValue).
 */
function StateTree({ value, label, level = 1 }: { readonly value: unknown; readonly label: string; readonly level?: number }): ReactElement {
  const readable = readableValue(value);
  if (readable.kind !== "fields") return <HistoryValue value={value} label={label} />;
  return <dl className="history-value-fields" data-testid="history-value-fields">
    {readable.fields.map((field, index) => <StateField key={`${index}:${field.label}`} name={field.label} value={field.value} of={label} level={level} />)}
  </dl>;
}

function StateField({ name, value, of, level }: { readonly name: string; readonly value: unknown; readonly of: string; readonly level: number }): ReactElement {
  const [open, setOpen] = useState(level <= OPEN_LEVELS);
  const label = /^Item \d+$/.test(name) ? `${name.toLowerCase()} in ${of}` : `${name} of ${of}`;
  const folded = fieldCount(value);
  if (folded === undefined) return <><dt>{name}</dt><dd><HistoryValue value={value} label={label} /></dd></>;
  return <><dt><FoldButton name={name} open={open} toggle={() => setOpen(!open)} folded={folded} /></dt>
    <dd>{open && <StateTree value={value} label={label} level={level + 1} />}</dd></>;
}

/** One child run the saved point recorded: where it ran, each of its steps with the map's word, the state it ended with. */
function RecordedRow({ child: recorded, threadId, level }: { readonly child: RecordedChild; readonly threadId: string; readonly level: number }): ReactElement {
  const child = useStoredState(recorded, threadId);
  const [open, setOpen] = useState(level <= OPEN_LEVELS);
  const name = humanNode(child.node) + (child.index === undefined ? "" : ` item ${child.index + 1}`);
  const how = child.status === "succeeded" ? "finished" : child.status;
  const hasValues = child.values !== undefined && Object.keys(child.values).length > 0;
  const folded = summary([child.steps.length > 0 && count(child.steps.length, "step", "steps"), hasValues && fieldCount(child.values, "state "),
    child.children.length > 0 && count(child.children.length, "nested graph", "nested graphs")]);
  return <li data-testid="subgraph-recorded-row" data-node={child.node}>
    <p className="subgraph-head"><FoldButton name={name} open={open} toggle={() => setOpen(!open)} folded={folded} /> · {how}{child.superstep === undefined ? "" : ` in step ${child.superstep + 1}`}</p>
    {open && <>
      {child.steps.length > 0 && <ol aria-label={`Steps inside ${name}`}>
        {child.steps.map((step, index) => <li key={index} data-testid="subgraph-recorded-step">{humanNode(step.nodeId)} · {step.word}</li>)}</ol>}
      {hasValues && <StateTree value={child.values} label={`${name} state`} />}
      {child.output !== undefined && <><p className="receipt-who">Output</p><StateTree value={child.output} label={`${name} output`} /></>}
      {child.children.length > 0 && <ul className="subgraph-list">{child.children.map((nested, index) =>
        <RecordedRow key={index} child={nested} threadId={threadId} level={level + 1} />)}</ul>}
    </>}
  </li>;
}

/**
 * A grandchild (or deeper) whose parent kept only its steps' statuses: its state and full steps from its own saved
 * points (stored-child.ts), once read; until then, and when none was kept, the child as recorded.
 */
function useStoredState(child: RecordedChild, threadId: string): RecordedChild {
  const { connection, epoch } = useConnection();
  const [stored, setStored] = useState<RecordedChild>();
  const latest = useRef(child);
  latest.current = child;
  const wanted = child.values === undefined && child.namespace.includes(":");
  const { namespace, runId } = child;
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    void connection.call((api) => storedChildState(api, threadId, namespace, runId)).then(
      (state) => { if (active && state !== undefined) setStored(withState(latest.current, state)); }, () => undefined);
    return () => { active = false; };
  }, [connection, epoch, threadId, namespace, runId, wanted]);
  return wanted && stored !== undefined ? stored : child;
}

/** The children the run stopped in at this saved point (waiting or failed), read with `subgraphs=true`; `quiet` when others are shown. */
function StoppedChildren({ threadId, checkpointId, edit, quiet }: {
  readonly threadId: string; readonly checkpointId: string; readonly edit: SubgraphEdit | undefined; readonly quiet: boolean;
}): ReactElement | null {
  const { connection, epoch } = useConnection();
  const [loaded, setLoaded] = useState<{ readonly state?: StudioThreadState; readonly error?: true }>();
  // A saved change is read back in place: what stands here goes on standing until then.
  const [saves, setSaves] = useState(0), shown = useRef("");
  useEffect(() => {
    let active = true;
    const what = `${epoch}:${threadId}:${checkpointId}`;
    if (shown.current !== what) { shown.current = what; setLoaded(undefined); setSaves(0); }
    void connection.call((api) => api.threadState(threadId, { checkpointId, subgraphs: true })).then(
      (state) => { if (active) setLoaded({ state }); },
      () => { if (active) setLoaded({ error: true }); });
    return () => { active = false; };
  }, [connection, epoch, threadId, checkpointId, saves]);
  if (loaded === undefined) return quiet ? null : <p role="status">Reading nested graph state…</p>;
  if (loaded.error === true || loaded.state === undefined) return <p role="alert">{quiet ? "Could not check whether the run stopped inside a nested graph here." : "Could not read the nested graph state of this saved point."}</p>;
  const { subgraphs, subgraphsUnavailable } = loaded.state;
  if (subgraphsUnavailable !== undefined) return <p className="muted" data-testid="subgraph-unavailable">What nested steps held is not available for this checkpoint.</p>;
  if (subgraphs === undefined || subgraphs.length === 0) return quiet ? null : <p className="muted" data-testid="subgraph-none">No nested graph ran by this checkpoint.</p>;
  return <>{quiet && <p className="receipt-who">Nested graphs the run stopped in at this checkpoint.</p>}
    {saves > 0 && <p role="status" data-testid="subgraph-saved">Saved.{waitsForAnswer(loaded.state) ? " The question that waits was asked before this change: when you answer it, the agent asks once more with the new values." : ""}</p>}
    <ul className="subgraph-list subgraph-top" data-testid="subgraph-list">{subgraphs.map((child) =>
      <SubgraphRow key={child.namespace} child={child} threadId={threadId} checkpointId={checkpointId} edit={edit} level={1}
        waiting={{ runId: loaded.state!.runId, saved: () => setSaves((count) => count + 1) }} />)}</ul></>;
}

/** Whether the run stands at a question of its own, not at a pause point that Continue passes. */
function waitsForAnswer(state: StudioThreadState): boolean {
  const pause = own(own(state.state?.values, "bridge"), "pause");
  return state.state?.status === "waiting" && own(pause, "kind") !== "breakpoint";
}
const own = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/** The run that waits at this saved point, and what to do once a change of a nested graph is saved. */
interface WaitingRun { readonly runId: string | null; readonly saved: () => void }

function SubgraphRow({ child, threadId, checkpointId, edit, level, waiting }: {
  readonly waiting?: WaitingRun | undefined; readonly child: StudioThreadSubgraphState; readonly threadId: string; readonly checkpointId: string; readonly edit: SubgraphEdit | undefined; readonly level: number;
}): ReactElement {
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(level <= OPEN_LEVELS);
  // An open editor keeps the go-ahead it opened with: while its change is stored the conversation counts as busy, and an editor taken
  // away then would lose what the server answers.
  const opened = useRef(edit);
  if (edit !== undefined) opened.current = edit;
  const usable = editing ? opened.current : edit;
  const next = child.state.next;
  const folded = summary([fieldCount(child.state.values, "state "), child.subgraphs.length > 0 && count(child.subgraphs.length, "nested graph", "nested graphs")]);
  return <li data-testid="subgraph-row">
    <p className="subgraph-head"><FoldButton name={child.node} open={open} toggle={() => setOpen(!open)} folded={folded} /> · <code>{child.namespace}</code> · {next.length > 0 ? `next: ${next.join(", ")}` : "finished"}{child.cut ? " · graphs nested deeper are not shown" : ""}</p>
    {open && <>
      <StateTree value={child.state.values} label={`${child.node} state`} />
      {usable !== undefined && waiting !== undefined && next.length > 0 && (editing
        ? <SubgraphEditor threadId={threadId} checkpointId={checkpointId} child={child} edit={usable} waiting={waiting} cancel={() => setEditing(false)} />
        : <button type="button" className="text-button" data-testid="subgraph-edit-state" onClick={() => setEditing(true)}>Edit nested graph state</button>)}
      {child.subgraphs.length > 0 && <ul className="subgraph-list">{child.subgraphs.map((nested) =>
        <SubgraphRow key={nested.namespace} child={nested} threadId={threadId} checkpointId={checkpointId} edit={undefined} level={level + 1} />)}</ul>}
    </>}
  </li>;
}

/**
 * Writes values into one subgraph's own checkpoint (`checkpointNs`); the parent's state does not change. The server records the
 * edit as a run of its own, which nothing goes on from: the page stays with the run that waits, and the change is read back here.
 */
function SubgraphEditor({ threadId, checkpointId, child, edit, waiting, cancel }: {
  readonly waiting: WaitingRun; readonly threadId: string; readonly checkpointId: string; readonly child: StudioThreadSubgraphState; readonly edit: SubgraphEdit; readonly cancel: () => void;
}): ReactElement {
  const { connection } = useConnection();
  const [route, navigate] = useRoute();
  const [text, setText] = useState("{}");
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState<string>();
  const pending = useRef(false), active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const save = async () => {
    if (pending.current) return;
    setProblem(undefined);
    try {
      const edited = parseEdited(text);
      if ("problem" in edited) { setProblem(edited.problem); return; }
      const request = parseStudioThreadStateUpdate({ checkpointId, checkpointNs: child.namespace, values: edited.value });
      pending.current = true; setBusy(true);
      // A page that shows the conversation's newest run would move on to the edit's own: it is told which run it shows.
      const pinned = (route.kind === "thread" || route.kind === "entry") && route.runId !== undefined;
      if (!pinned && waiting.runId !== null) navigate(route.kind === "thread" ? { ...route, runId: waiting.runId } : { kind: "thread", threadId, runId: waiting.runId, xray: 0 }, { replace: true });
      await connection.call((api) => api.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(threadId)}/state`, request));
      if (!edit.mounted.current) return;
      waiting.saved();
      if (active.current) cancel();
    } catch (error) {
      if (active.current) setProblem(`Could not save nested graph state: ${error instanceof Error ? error.message : String(error)}`);
    } finally { pending.current = false; if (active.current) setBusy(false); }
  };
  return <section className="fork-stage" aria-label="Nested graph state values">
    <p className="muted">Values are merged into {child.node}'s own state; omitted keys stay unchanged. The parent's state does not change. The turn that waits goes on with them.</p>
    <JsonEditor initial={text} label={`${child.node} state values`} onChange={setText} />
    {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
    <div className="fork-actions">
      <button type="button" className="button" data-variant="secondary" aria-busy={busy} disabled={busy} data-testid="subgraph-save" onClick={() => { void save(); }}>{busy ? "Saving…" : "Save"}</button>
      <button type="button" className="button" data-variant="secondary" onClick={cancel}>Cancel</button>
    </div>
  </section>;
}
