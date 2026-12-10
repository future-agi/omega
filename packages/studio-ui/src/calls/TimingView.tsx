// Timing (STUDIO-10X §6.14, G9): an alternate view of the map pane, and the turn's trace a LangSmith user would call
// complete. `[Map | Timing]` in the map's header (MapTimingToggle.tsx), Shift+T, or the answer's ⋯ > Timing swaps the
// right column from the map to the turn's waterfall; nothing overlays the canvas, which stays drawn out of sight so its
// pan and zoom are kept, and the same toggle (or Esc) swaps it back. The header line says the turn's wall-clock time,
// its agent time and a person's time apart, its calls, tokens and cost. Each row is a step, a wait for a person, or a
// model or tool call inside a step (indented), its bar at its real start; one row opens in place with everything it
// recorded (TraceDetails.tsx). The rows are one tree: one tab stop, arrows move, Enter opens (a trace tree is a tree,
// and it adds one control to the page, as the map it replaces does). Steps are named as the story names them; no run
// id and no file path is said (calm rule 9). A fork or replay's trace holds only what it executed: a line above the
// rows says which steps came from the run it came from, whose Timing holds them.

import { createElement, Fragment, useEffect, useRef, useState, type ComponentProps, type ComponentType, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import type { StudioGraphDocument, StudioTraceTree } from "@omega/studio-protocol/client";
import { traceLineageWords } from "../fork/lineage.js";
import { useParentRun } from "../fork/useParentRun.js";
import { Icon } from "../icons/icons.js";
import type { RunModel } from "../run/run-model.js";
import { nodeTitle } from "../story/step-rows.js";
import type { TraceActions, TraceDetails as TraceDetailsView } from "./TraceDetails.js";
import { filterTraceRows, isProblemRow, traceTreeRows, type DecisionActors, type TraceRow } from "./trace-rows.js";
import { useRunTrace, type LoadedTrace, type ReloadableTrace } from "./useRunTrace.js";
import "./calls.css";

// An opened row's details (TraceDetails.tsx, with the price and provider views it reads) are a separate chunk, outside the
// page's initial load size (build/budgets.mjs): a row opens only after Timing is shown and a person asks, and the import
// starts when this module loads, so it is there first. While it loads an opened row shows no details. A chunk that does
// not load says so in the opened row, and opening the row again reads the chunk again.
type DetailsProps = ComponentProps<typeof TraceDetailsView>;
let loadedDetails: ComponentType<DetailsProps> | undefined;
let detailsLoad: Promise<ComponentType<DetailsProps>> | undefined;
const loadDetails = (): Promise<ComponentType<DetailsProps>> => detailsLoad ??= import("./TraceDetails.js").then(
  (module) => (loadedDetails = module.TraceDetails), (error: unknown) => { detailsLoad = undefined; throw error; });
loadDetails().catch(() => undefined);

/** An opened row's details: nothing while the chunk loads, and a line that says so when it does not load (`false`). */
function TraceDetails(props: DetailsProps): ReactElement | null {
  const [view, setView] = useState<ComponentType<DetailsProps> | false | undefined>(() => loadedDetails);
  useEffect(() => {
    let on = true;
    if (view === undefined) loadDetails().then((loaded) => on && setView(() => loaded), () => on && setView(false));
    return () => { on = false; };
  }, [view]);
  return view ? createElement(view, props)
    : view === false ? <p className="trace-details muted" role="status" data-testid="trace-details-failed">Details did not load. Close the row and open it again.</p> : null;
}

export interface TimingViewProps {
  readonly runId: string | undefined;
  readonly run: RunModel | undefined;
  readonly graph: StudioGraphDocument | undefined;
  /** Back to the map (Esc). */
  readonly close: () => void;
  readonly actions?: TraceActions;
}

export function TimingView({ runId, run, graph, close, actions = {} }: TimingViewProps): ReactElement {
  const loaded = useRunTrace(runId, run);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape" && !event.defaultPrevented) close(); };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [close]);
  return (
    <section className="timing-view" aria-label="Timing" data-testid="timing-view">
      <div className="timing-body">
        <TimingBody loaded={loaded} run={run} runId={runId} title={(nodeId) => nodeTitle(graph, nodeId)} actions={actions} />
      </div>
    </section>
  );
}

/**
 * What a turn's Timing shows, wherever it is drawn (this pane, or the trace drawer of a screen with no map). A trace
 * that can be read again gives its rows `refresh` (a price set or removed in a row reads it again).
 */
export function TimingBody({ loaded, run, runId, title, actions = {} }: {
  readonly loaded: LoadedTrace | ReloadableTrace; readonly run: RunModel | undefined; readonly runId: string | undefined; readonly title: (nodeId: string) => string;
  readonly actions?: TraceActions;
}): ReactElement {
  const ours = run !== undefined && run.runId === runId ? run : undefined;
  const parent = useParentRun(ours);
  const taken = traceLineageWords(ours?.view?.lineage, parent);
  if (runId === undefined) return <p className="muted">No turn is selected.</p>;
  if (loaded.state === "loading") return <p className="muted" role="status">Reading the timing…</p>;
  if (loaded.state === "failed") return (
    <>
      <p className="problem" role="alert">Couldn't read this turn's timing: {loaded.message}</p>
      <p className="muted">Close and reopen Timing to read it again.</p>
    </>
  );
  return (
    <>
      {taken !== undefined && <p className="muted calls-note" data-testid="trace-lineage">{taken}</p>}
      {loaded.tree.nodes.length === 0 && !loaded.tree.live ? <p className="muted">No timing was kept for this turn.</p>
        : <TraceTree tree={loaded.tree} actors={loaded.actors} title={title}
          actions={Object.hasOwn(loaded, "reload") ? { ...actions, refresh: (loaded as ReloadableTrace).reload } : actions} />}
    </>
  );
}

const ICON = { run: "dot", step: "dot", model: "agent", tool: "tool", wait: "hand" } as const;

function TraceTree({ tree, actors, title, actions }: {
  readonly tree: StudioTraceTree; readonly actors: DecisionActors | undefined; readonly title: (nodeId: string) => string; readonly actions: TraceActions;
}): ReactElement {
  const { rows: every, summary, hasWaits } = traceTreeRows(tree, title, actors);
  const [text, setText] = useState("");
  const [onlyProblems, setOnlyProblems] = useState(false);
  const find = useRef<HTMLInputElement>(null);
  const anyProblem = every.some((row) => row.kind !== "run" && isProblemRow(row));
  const rows = filterTraceRows(every, { text, problemsOnly: onlyProblems && anyProblem });
  const filtering = text.trim() !== "" || (onlyProblems && anyProblem);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState<string | undefined>();
  const at = Math.min(active, rows.length - 1);
  const focusRow = (index: number) => {
    setActive(index);
    document.querySelector<HTMLElement>(`[data-testid="trace-span"][data-row="${index}"]`)?.focus();
  };
  const toggle = (row: TraceRow) => setOpen((current) => (current === row.id ? undefined : row.id));
  const onKey = (event: ReactKeyboardEvent<HTMLElement>, index: number) => {
    // Keys of the tree only when a row has focus (a button inside an open row keeps its own Enter).
    if (event.target !== event.currentTarget) return;
    const moves: Record<string, number> = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: rows.length - 1 };
    if (event.key in moves) { event.preventDefault(); focusRow(Math.max(0, Math.min(rows.length - 1, moves[event.key]!))); return; }
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggle(rows[index]!); return; }
    if (event.key === "ArrowRight" && open !== rows[index]!.id) { event.preventDefault(); setOpen(rows[index]!.id); return; }
    if (event.key === "ArrowLeft" && open === rows[index]!.id) { event.preventDefault(); setOpen(undefined); }
  };
  return (
    <>
      <p className="timing-summary" data-testid="trace-count">{summary}</p>
      {hasWaits && <p className="muted calls-note" data-testid="trace-hatch-note">Hatched bars are time a person took; they are not agent time.</p>}
      <div className="trace-filter" data-testid="trace-filter">
        <input ref={find} type="search" className="trace-find" placeholder="Find in this turn" aria-label="Find in this turn" value={text}
          onChange={(event) => setText(event.target.value)} />
        {anyProblem && (
          <label className="trace-problems">
            <input type="checkbox" checked={onlyProblems} onChange={(event) => setOnlyProblems(event.target.checked)} />
            Only problems
          </label>
        )}
      </div>
      <p className="muted calls-note" role="status" data-testid="trace-filter-empty" hidden={!(filtering && rows.length === 1)}>
        {filtering && rows.length === 1 && (
          <>
            Nothing in this turn matches{" "}
            <button type="button" className="link-button" data-testid="trace-filter-clear"
              onClick={() => { setText(""); setOnlyProblems(false); find.current?.focus(); }}>Clear</button>
          </>
        )}
      </p>
      <ol className="trace-list" role="tree" aria-label="The turn's trace: steps, waits and the calls inside each step">
        {rows.map((row, index) => (
          <li key={row.id} className="trace-span" role="treeitem" aria-level={row.depth + 1} aria-selected={open === row.id} tabIndex={index === at ? 0 : -1}
            data-testid="trace-span" data-row={index} data-kind={row.kind} data-name={row.name} data-status={row.ask === undefined ? row.status : row.ask === "done" ? "succeeded" : row.ask === "failed" ? "failed" : "waiting"} data-node={row.nodeId ?? ""}
            data-depth={row.depth} data-open={open === row.id} data-hatched={row.hatched}
            onClick={(event) => { if ((event.target as HTMLElement).closest(".trace-details") === null) { setActive(index); toggle(row); } }}
            onKeyDown={(event) => onKey(event, index)}>
            <span className="trace-label" title={row.title}>
              {row.kind !== "run" && <Icon name={ICON[row.kind]} size={12} />}
              <span className="trace-name"><Words text={row.label} /></span>
            </span>
            <span className="trace-meta"><Words text={row.meta} /></span>
            <span className="trace-track" aria-hidden="true">
              <span className="trace-bar" data-hatched={row.hatched} style={{ left: `${row.left}%`, width: `${row.width}%` }} />
            </span>
            {open === row.id && <TraceDetails node={row.node} tree={tree} actions={actions} actors={actors} />}
          </li>
        ))}
      </ol>
    </>
  );
}

/**
 * `text` as words that each stay whole: a row's name or times break only at a space, never inside a word, as a browser
 * otherwise may at some punctuation (a tool argument's opening quote left at a line's end, `review: "` over `{\"verdict`;
 * STUDIO-R12). A word wider than its row ends in an ellipsis; the row's title and its details hold it whole.
 */
export function Words({ text }: { readonly text: string }): ReactElement {
  return <>{text.split(/(\s+)/).map((part, index) => part === "" ? null : /^\s/.test(part)
    ? <Fragment key={index}>{part}</Fragment>
    : <span key={index} className="trace-word">{part}</span>)}</>;
}
