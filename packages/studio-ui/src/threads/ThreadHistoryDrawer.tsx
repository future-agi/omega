import { Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactElement } from "react";
import { flushSync } from "react-dom";
import type { StudioCheckpoint, StudioCheckpointState, StudioGraphNode, StudioHistoryPage, StudioRunView } from "@omega/studio-protocol/client";
import type { DrawerProps } from "../app/registry.js";
import { ModalDrawerFrame } from "../app/chunk-frame.js";
import { ownsModalFocus } from "../app/modal-stack.js";
import { THREAD_HISTORY_FRAME, historyOpener, noteHistoryOpener } from "./thread-history-frame.js";
import { tabStops, tabTarget } from "../app/useModalFocus.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { LARGE_VALUE_BYTES } from "../render/SafeText.js";
import { ValueView } from "../state/ValueView.js";
import { ComparePanel } from "../compare/ComparePanel.js";
import { useLoad } from "../app/hooks.js";
import type { StudioEntryStateChannel } from "@omega/studio-protocol/client";
import { GraphStateValues, graphStepChoices, NO_GRAPH_STATE, StateValues, refusedNodeWords, refusedStateNodes, stateNodeChoices, stateWritable, useStateEditGate } from "../run-options/EditStateDrawer.js";
import { threadIdle } from "../run-options/menu-items.js";
import { useProject } from "../changes/ProjectProvider.js";
import { NestedStateSheet, SubgraphState } from "./SubgraphState.js";
import { HistoryValue } from "./HistoryValue.js";
import { mayHoldChildren, recordedChildren } from "./recorded-children.js";
import { stateKeys } from "./history-value.js";
import { graphPoints } from "./graph-points.js";
import { writeLink } from "../compare/write-link.js";
import { DrawerFollow } from "../app/drawer-follow.js";
import { isGraphRoute, parseRoute, routeHash } from "../router/routes.js";
import { stepCheckpoints } from "../run/run-model.js";
import { stepNumber } from "../graph/map-moment.js";
import { railTurnRows } from "./rail-turns.js";
import { nodeName } from "../graph/node-words.js";
import { turnBranchWords, useBranchNames } from "../fork/useBranchNames.js";
import { savedPointTitle } from "./saved-point-title.js";
import { forkPoints } from "../fork/StateChanged.js";
import { forkEdits } from "../fork/fork-edits.js";
import { EndedStepBefore } from "./EndedStepBefore.js";
import type { StepBefore } from "../fork/fork-words.js";
import { checkpointWords, clockTime, humanNode, editReason, exactTime, newlyCompleted, relativeTime, savedAtWords, turnNumbers } from "./history-words.js";
import "../fork/fork.css";
import "../receipts/receipts.css";
import "../state/inspect.css";
import "./threads.css";
import "./history-edit-sheet.css";

type HistoryChoice = { key: string; runId: string; checkpointId: string; label: string; timestamp: number; position: number; state: StudioCheckpoint["state"] };
type HistoryJson = { readonly text: string | undefined; readonly large: boolean };

/**
 * Compare's picks of each thread, kept while History opens afresh for another of its runs (a host that keys the drawer
 * by the run the page shows): `seen` is the run the map showed when History last rendered. A History that opens on the
 * same run again (closed and reopened) starts with no picks; Close drops them.
 */
const keptPicks = new Map<string, { connection: unknown; epoch: number; items: readonly HistoryChoice[]; reversed: boolean; seen: string | undefined }>();
const routeRun = (): string | undefined => {
  const route = parseRoute(typeof window === "undefined" ? "" : window.location?.hash ?? "") as { runId?: unknown };
  return typeof route.runId === "string" ? route.runId : undefined;
};

/** A saved point's step words as its title starts them: "Saved", else capitalized ("After Output"). */
function stepTitle(words: string): string {
  return words === "saved" ? "Saved" : words.charAt(0).toUpperCase() + words.slice(1);
}

function nodeIdsOf(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ids: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const id: unknown = Object.hasOwn(value, index) ? value[index] : undefined;
    if (typeof id !== "string" || id.trim() === "") return undefined;
    ids.push(id);
  }
  return ids;
}

/**
 * Where a fork's edit was applied, as History marks it: its saved point at the step it was forked from (the parent's
 * point's step), keyed as History keys its rows, with "Edited content" (the fields the edit changed, read against the
 * run it came from; an edited step's own name is left off the field). Undefined for a run that is not a fork.
 */
async function editedPoint(read: (runId: string) => Promise<StudioRunView>, runId: string): Promise<readonly [string, string] | undefined> {
  const view = await read(runId);
  const lineage = Object.hasOwn(view, "lineage") ? view.lineage : undefined;
  if (lineage === undefined || lineage === null || lineage.relation !== "fork") return undefined;
  const parent = await read(lineage.parentRunId).catch(() => undefined);
  const checkpoints = Array.isArray(view.checkpoints) ? view.checkpoints : [];
  const point = (parent === undefined ? undefined : forkPoints({ ...view, checkpoints }, parent)?.after) ??
    (typeof lineage.parentStep === "number" ? checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === lineage.parentStep! - 1) : undefined);
  if (point === undefined) return undefined;
  const field = (key: string) => { const step = lineage.editedNodeIds.find((id) => key.startsWith(`${id}.`)); return step === undefined ? key : key.slice(step.length + 1); };
  const fields = [...new Set(forkEdits({ ...view, checkpoints }, parent).map((edit) => field(edit.key)))];
  return [JSON.stringify([runId, point.id]), fields.length === 0 ? "Edited" : `Edited ${fields.slice(0, 2).join(", ")}${fields.length > 2 ? ` and ${fields.length - 2} more` : ""}`];
}

const runOf = (item: StudioCheckpointState | undefined) => item !== undefined && Object.hasOwn(item, "runId") ? item.runId : undefined;

/**
 * One page of history that ends at a turn's edge, so a turn's saved points, its count and each point's previous point
 * are on one page. The server's `before` names a checkpoint and the next page starts just after it (answerThreadHistory
 * in packages/studio/src/routes/history.ts; StudioHistoryPage in packages/studio-protocol/src/history.ts), so a page can
 * end after any item. When a page ends inside a run with that checkpoint as its cursor, the next reads add the rest of
 * the run; the remainder of the last read comes back as `rest`, the next older page. A page that ends on a
 * run's first saved point (superstep -1, the initial boundary in packages/studio-protocol/src/checkpoint.ts) is whole.
 * An opaque cursor is passed through to Older without reading ahead.
 * When a read fails or the reads run out, the page is `partial`: its last turn goes on under Older saved points.
 */
async function wholeTurns(read: (before: string | undefined) => Promise<StudioHistoryPage>, cursor: string | undefined,
  kept: StudioHistoryPage | undefined): Promise<{ page: StudioHistoryPage; rest?: StudioHistoryPage; partial?: true }> {
  const first = kept ?? await read(cursor);
  const items = [...(Object.hasOwn(first, "items") ? first.items : [])];
  let before = Object.hasOwn(first, "before") ? first.before : null;
  for (let reads = 0; typeof before === "string" && before !== ""; reads += 1) {
    const last = items.at(-1);
    if (last === undefined || !Object.hasOwn(last, "runId") || !Object.hasOwn(last, "checkpoint") ||
      !Object.hasOwn(last.checkpoint, "id") || last.checkpoint.id !== before ||
      Object.hasOwn(last.checkpoint, "superstep") && last.checkpoint.superstep === -1) break;
    const runId = last.runId;
    let next: StudioHistoryPage;
    try { if (reads === 10) throw new Error("reads"); next = await read(before); } catch { return { page: { ...first, items, before }, partial: true }; }
    const more = Object.hasOwn(next, "items") ? next.items : [];
    const cut = more.findIndex((item) => runOf(item) !== runId);
    if (cut < 0) { items.push(...more); before = Object.hasOwn(next, "before") ? next.before : null; continue; }
    const end = cut === 0 ? undefined : more[cut - 1]!;
    if (end !== undefined && !(Object.hasOwn(end, "checkpoint") && Object.hasOwn(end.checkpoint, "id"))) return { page: { ...first, items, before }, partial: true };
    items.push(...more.slice(0, cut));
    if (end !== undefined) before = end.checkpoint.id;
    return { page: { ...first, items, before }, rest: { ...next, items: more.slice(cut) } };
  }
  return { page: { ...first, items, before } };
}

export function ThreadHistoryDrawer(props: DrawerProps): ReactElement {
  const run = Object.hasOwn(props, "run") ? props.run : undefined;
  const view = run !== undefined && Object.hasOwn(run, "view") ? run.view : undefined;
  const threadId = (Object.hasOwn(props, "threadId") ? props.threadId : undefined) ??
    (view !== undefined && Object.hasOwn(view, "threadId") && typeof view.threadId === "string" ? view.threadId : undefined);
  const close = () => { if (threadId !== undefined) keptPicks.delete(threadId); props.close(); };
  const [reading, setReading] = useState(true);
  const hasThread = threadId !== undefined && threadId !== "";
  // Edit state on a saved checkpoint: update_state takes one of any run in the thread while the thread is idle. The
  // page checks (width, connection, the entry) run only for an idle thread, in a probe beside the list, so the list
  // keeps its page and selection when the thread starts or stops a run.
  const { project } = useProject();
  const thread = threadId === undefined ? undefined : project.threads[threadId];
  const idle = threadIdle(thread?.lastRunStatus) && typeof thread?.lastRunId === "string";
  const [gate, setGate] = useState<Gate>({ writable: false, bridge: false, channels: [], takesState: false });
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const canEdit = idle && gate.writable;
  // The thread's own turn names, as the conversations list gives them, so a label holds across history pages.
  const known = useMemo(() => new Map(railTurnRows(thread !== undefined && Object.hasOwn(thread, "runs") ? thread.runs : []).map((row) => [row.id, row.label] as const)), [thread]);
  const statuses = useMemo(() => new Map((thread !== undefined && Object.hasOwn(thread, "runs") ? thread.runs : []).map((item) => [item.id, String(item.status)] as const)), [thread]);
  useHistoryFocus();
  return <ModalDrawerFrame {...THREAD_HISTORY_FRAME} close={close} busy={hasThread && reading}>
    {!hasThread ? <p>Select a run with a thread to browse its history.</p> :
      <>{idle && <StateEditProbe entryId={props.entryId} threadId={threadId} report={setGate} />}
        <ThreadHistory key={threadId} close={close} entryId={props.entryId} threadId={threadId} run={run} busy={!idle} reportReading={setReading} known={known} statuses={statuses} edit={canEdit ? { close, mounted, bridge: gate.bridge, channels: gate.channels, takesState: gate.takesState, graph: props.graph } : undefined} /></>}
  </ModalDrawerFrame>;
}

/** How long the history keeps placing focus as it opens (on Close) and as it closes (on its opener), while the page settles. */
const SETTLE_MS = 400;

/**
 * Focus as the history opens and closes, at every width: Close takes it once the history shows (below 1024 px the
 * history takes the map's place a render after it mounts), and Close or Esc give it back to the control the history
 * opened from ("More for this turn"), once that is shown again, even when the page moves focus elsewhere as the history
 * closes (the Story choice below 1280 px). A key or a click of the person's own stops either. The returned focus shows
 * its ring after a click as well (threads.css, [data-focus-return]).
 */
function useHistoryFocus(): void {
  const [opener] = useState(noteHistoryOpener);
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined" || typeof window.addEventListener !== "function" || typeof setTimeout !== "function") return undefined;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined, acted = false;
    const stop = () => { acted = true; };
    const settle = (place: () => boolean) => {
      const step = () => { if (acted || place() || Date.now() - started > SETTLE_MS) return; timer = setTimeout(step, 25); };
      step();
    };
    const close = () => document.querySelector<HTMLElement>(`.${THREAD_HISTORY_FRAME.className} [data-testid="${THREAD_HISTORY_FRAME.closeTestId}"]`);
    window.addEventListener("pointerdown", stop, true);
    window.addEventListener("keydown", stop, true);
    // On open: Close, unless focus is already in the history.
    timer = setTimeout(() => settle(() => {
      const button = close(), active = document.activeElement;
      if (button === null) return false;
      if (active !== null && active !== document.body && active !== opener && active.isConnected && button.closest("aside")?.contains(active) === true) return true;
      if (!ownsModalFocus(button)) return false;
      button.focus();
      return false;
    }), 0);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", stop, true);
      window.removeEventListener("keydown", stop, true);
      historyOpener.element = null;
      if (opener === null) return;
      const back = Date.now();
      let moved = false;
      const own = () => { moved = true; };
      window.addEventListener("pointerdown", own, true);
      window.addEventListener("keydown", own, true);
      const step = () => {
        const done = moved || !opener.isConnected || Date.now() - back > SETTLE_MS ||
          // Another sheet took focus (it opened as the history closed): it keeps it.
          document.activeElement?.closest('[aria-modal="true"]') != null;
        if (done) { window.removeEventListener("pointerdown", own, true); window.removeEventListener("keydown", own, true); return; }
        if (document.activeElement !== opener) {
          opener.setAttribute("data-focus-return", "");
          opener.addEventListener("blur", () => opener.removeAttribute("data-focus-return"), { once: true });
          opener.focus({ preventScroll: true });
        }
        setTimeout(step, 25);
      };
      setTimeout(step, 0);
    };
    // Once, as the history opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** Moves focus among the checkpoints of the list (every turn's), from `from`: ArrowUp, ArrowDown, Home and End. */
function moveInHistory(from: HTMLElement, key: string): boolean {
  const all = [...(from.closest(".drawer-body") ?? document).querySelectorAll<HTMLElement>('[data-testid="thread-history-checkpoint"] > summary')];
  const at = all.indexOf(from);
  const to = key === "Home" ? 0 : key === "End" ? all.length - 1 : key === "ArrowDown" ? Math.min(at + 1, all.length - 1) : key === "ArrowUp" ? Math.max(at - 1, 0) : -1;
  if (to < 0 || at < 0) return false;
  all[to]!.focus();
  return true;
}

/** Reports whether this page may write the thread's state now; renders nothing. Unmounting reports false. */
function StateEditProbe({ entryId, threadId, report }: {
  readonly entryId: string; readonly threadId: string; readonly report: (gate: Gate) => void;
}): null {
  const { writable, bridge, channels, takesState } = useStateEditGate(entryId, threadId);
  const latest = useRef(report);
  latest.current = report;
  useEffect(() => { latest.current({ writable, bridge, channels, takesState }); }, [writable, bridge, channels, takesState]);
  useEffect(() => () => { latest.current({ writable: false, bridge: false, channels: [], takesState: false }); }, []);
  return null;
}

/** What a history row needs to edit state: closing the drawer after Save, and whether it is still open. */
interface HistoryEdit { readonly close: () => void; readonly mounted: { readonly current: boolean }; readonly bridge: boolean; readonly takesState: boolean; readonly channels: readonly StudioEntryStateChannel[]; readonly graph?: DrawerProps["graph"] }
/** What the page may do with the thread's state: whether it can write, the entry's kind, and its declared channels. */
interface Gate { readonly writable: boolean; readonly bridge: boolean; readonly takesState: boolean; readonly channels: readonly StudioEntryStateChannel[] }

function ThreadHistory({ close, entryId, threadId, run, edit, busy, reportReading, known, statuses }: { readonly close: () => void; readonly entryId: string; readonly known: ReadonlyMap<string, string>; readonly statuses: ReadonlyMap<string, string>; readonly threadId: string; readonly run: DrawerProps["run"]; readonly busy: boolean; readonly reportReading: (reading: boolean) => void; readonly edit: HistoryEdit | undefined }): ReactElement {
  const { connection, epoch } = useConnection();
  // Steps are named as the map labels them ("Output", not the id "final"); by their id, humanized, until the graph is read.
  const [labels, setLabels] = useState<ReadonlyMap<string, string>>(new Map());
  // Each step's kind on the map, so the step before a Finished point is not a Wait's or an Approval's answer to edit.
  const [kinds, setKinds] = useState<ReadonlyMap<string, StudioGraphNode["kind"]>>(new Map());
  useEffect(() => {
    let live = true;
    // A graph that cannot be read, or reads without its steps, keeps the humanized ids.
    Promise.resolve().then(() => connection.call((api) => api.entryGraph(entryId)))
      .then((graph) => {
        if (!live) return;
        setLabels(new Map(graph.nodes.map((node) => [node.id, nodeName(node)] as const)));
        setKinds(new Map(graph.nodes.map((node) => [node.id, node.kind] as const)));
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, [connection, epoch, entryId]);
  const name = (id: string) => labels.get(id) ?? humanNode(id);
  const kindOf = (id: string) => kinds.get(id) ?? "unknown";
  // A Finished point's step before it (Edit Support at step 2): the fork takeover there, on the map, with History closed.
  const openStepBefore = (runId: string, before: StepBefore) => {
    const route = parseRoute(window.location.hash);
    if (isGraphRoute(route)) {
      const { subagent: _subagent, compare: _compare, ...kept } = route;
      window.location.hash = routeHash({ ...kept, runId, step: before.step, nodeId: before.nodeId, tab: "fork", view: "graph" });
    }
    close();
  };
  // The points opened to their details: a Finished point reads its run for the step before it only once it is opened.
  const [openedPoints, setOpenedPoints] = useState<ReadonlySet<string>>(new Set());
  // Opening a saved point moves the map to its turn, at its step, while this drawer stays open (DrawerFollow).
  const follow = useContext(DrawerFollow);
  const moveMap = (runId: string, step: number | undefined) => {
    const route = parseRoute(window.location.hash);
    if (!isGraphRoute(route) || (route.runId === runId && route.step === step)) return;
    // The history is kept on its run before the address moves the map: the route's change can render first (a sync
    // update, while a point's step read from the server lands outside any event), and the history would open afresh.
    if (route.runId !== runId && follow) flushSync(() => follow(runId));
    const { subagent: _subagent, ...kept } = route;
    window.location.hash = routeHash({ ...kept, runId, step, nodeId: undefined, tab: undefined });
  };
  // Its step on the map is its place among the run's saved points other than the finished one, oldest first, read from
  // the run itself: a history page may hold only the newest of a run's points. The finished point is the run's end.
  const opening = useRef(0);
  const showPoint = (runId: string, checkpointId: string | undefined, finished: boolean) => {
    const token = ++opening.current;
    const go = (step: number | undefined) => { if (token === opening.current) moveMap(runId, step); };
    if (finished || checkpointId === undefined) { go(undefined); return; }
    const place = (checkpoints: readonly StudioCheckpoint[]) => {
      const at = stepCheckpoints({ checkpoints }).findIndex((checkpoint) => checkpoint.id === checkpointId);
      return at < 0 ? undefined : at + 1;
    };
    const shown = run !== undefined && run.runId === runId && Object.hasOwn(run, "checkpoints") ? place(run.checkpoints) : undefined;
    if (shown !== undefined) { go(shown); return; }
    void connection.call((api) => api.getRun(runId)).then((view) => go(place(view.checkpoints)), () => go(undefined));
  };
  // The map's run and step, read from the address on each render: the page renders the history again on each move.
  const mapAt = parseRoute(typeof window === "undefined" ? "" : window.location?.hash ?? "");
  const [editing, setEditing] = useState<string>();
  // An open Edit state keeps the go-ahead it opened with while the thread turns busy: the fork it makes is a new run of
  // the thread, whose stream can say so before the fork's answer comes back. Taking the editor away then lost the fork's
  // result (Continue, Open run) and sent the page to the fork with the history closed. The server still refuses a busy thread.
  const opened = useRef(edit);
  if (edit !== undefined) opened.current = edit;
  const [subgraphs, setSubgraphs] = useState<string>();
  const [cursor, setCursor] = useState<string>();
  // Older pages remain snapshots, even while their request is pending.
  const refresh = cursor === undefined ? JSON.stringify([
    run !== undefined && Object.hasOwn(run, "checkpoints") ? run.checkpoints.length : undefined,
    run !== undefined && Object.hasOwn(run, "status") ? run.status : undefined
  ]) : undefined;
  const [pageOffset, setPageOffset] = useState(0);
  // Picks made before History opened afresh for another run of this thread (the map moved to another branch) hold.
  const [restored] = useState(() => { const kept = keptPicks.get(threadId); return kept !== undefined && kept.seen !== routeRun() && kept.connection === connection && kept.epoch === epoch ? kept : undefined; });
  const [selection, setSelection] = useState<{ connection: typeof connection; epoch: number; items: readonly HistoryChoice[] } | undefined>(restored === undefined ? undefined : { connection, epoch, items: restored.items });
  const [reversed, setReversed] = useState(restored?.reversed ?? false);
  // Keep snapshots across pages, but never render a previous connection's selections.
  const choices = selection?.connection === connection && selection.epoch === epoch ? selection.items : [];
  const linked = useRef({ connection, epoch });
  useEffect(() => {
    if (linked.current.connection === connection && linked.current.epoch === epoch) return;
    linked.current = { connection, epoch };
    setSelection(undefined); setReversed(false);
  }, [connection, epoch]);
  useEffect(() => { keptPicks.set(threadId, { connection, epoch, items: choices, reversed, seen: routeRun() }); });
  // History closed by its host (the Map/Timing/History switch, Escape) drops the picks as Close does; only a drawer opened
  // afresh because the map moved to another run (the address names another run than the picks saw) keeps them.
  useEffect(() => () => { const kept = keptPicks.get(threadId); if (kept !== undefined && kept.seen === routeRun()) keptPicks.delete(threadId); }, [threadId]);
  const toggle = (choice: HistoryChoice | undefined) => {
    if (choice === undefined) return;
    const items = choices.some((item) => item.key === choice.key) ? choices.filter((item) => item.key !== choice.key) : [...choices.slice(-1), choice];
    setSelection({ connection, epoch, items }); setReversed(false);
  };
  // Selection order is FIFO; display order is chronological unless explicitly swapped.
  const ordered = [...choices].sort((a, b) => a.timestamp - b.timestamp || b.position - a.position);
  const [from, to] = reversed ? ordered.reverse() : ordered;
  // Two picked: the comparison is in the address, and the entry page opens the checkpoint compare drawer from it.
  useEffect(() => {
    if (from !== undefined && to !== undefined) writeLink({ left: { runId: from.runId, checkpointId: from.checkpointId }, right: { runId: to.runId, checkpointId: to.checkpointId } });
  }, [from?.key, to?.key]);
  const [loaded, setLoaded] = useState<{ connection: typeof connection; epoch: number; cursor: string | undefined; page?: StudioHistoryPage; ahead?: StudioHistoryPage; partial?: true; error?: true }>();
  // The rest of the last read of a page, kept as the next older page so Older does not read it again.
  const ahead = useRef<{ connection: typeof connection; epoch: number; cursor: string; page: StudioHistoryPage }>();
  useEffect(() => {
    let active = true;
    const kept = ahead.current?.connection === connection && ahead.current.epoch === epoch && ahead.current.cursor === cursor ? ahead.current.page : undefined;
    const read = (before: string | undefined) => connection.call((api) => api.threadHistory(threadId, { limit: 20, ...(before === undefined ? {} : { before }) }));
    void wholeTurns(read, cursor, kept).then(
      ({ page, rest, partial }) => {
        if (!active) return;
        setLoaded({ connection, epoch, cursor, page, ...(rest === undefined ? {} : { ahead: rest }), ...(partial === undefined ? {} : { partial }) });
        if (cursor === undefined) {
          const positions = new Map<string, number>();
          const items = page.items;
          for (const [index, item] of items.entries()) {
            if (Object.hasOwn(item, "runId") && Object.hasOwn(item, "checkpoint") && Object.hasOwn(item.checkpoint, "id")) {
              positions.set(JSON.stringify([item.runId, item.checkpoint.id]), index);
            }
          }
          setSelection((previous) => {
            if (previous?.connection !== connection || previous.epoch !== epoch) return previous;
            // Retained endpoints outside this page remain older, in their prior history order.
            previous.items.filter((choice) => !positions.has(choice.key)).sort((a, b) => a.position - b.position)
              .forEach((choice, index) => positions.set(choice.key, items.length + index));
            return { ...previous, items: previous.items.map((choice) => ({ ...choice, position: positions.get(choice.key) ?? choice.position })) };
          });
        }
      },
      () => { if (active) setLoaded({ connection, epoch, cursor, error: true }); }
    );
    return () => { active = false; };
  }, [connection, epoch, threadId, cursor, refresh]);
  const current = loaded?.connection === connection && loaded.epoch === epoch && loaded.cursor === cursor ? loaded : undefined;
  // Keep the frame busy across the chunk swap and update it before a new page is painted.
  const reading = current === undefined;
  useLayoutEffect(() => { reportReading(reading); }, [reading, reportReading]);
  const page = current?.page;
  const items = page !== undefined && Object.hasOwn(page, "items") ? page.items : [];
  const before = page !== undefined && Object.hasOwn(page, "before") ? page.before : null;
  const stateJson = useMemo(() => items.map((item): HistoryJson => {
    const text = Object.hasOwn(item, "checkpoint") && Object.hasOwn(item.checkpoint, "state") ? JSON.stringify(item.checkpoint.state, null, 2) : undefined;
    const native = Object.hasOwn(item, "native") ? JSON.stringify(item.native?.values) : undefined;
    return { text, large: [text, native].some((value) => value !== undefined && new TextEncoder().encode(value).byteLength > LARGE_VALUE_BYTES) };
  }), [items]);
  // A LangGraph chat: the steps and the values as the graph saved them.
  const graphs = useMemo(() => graphPoints(items), [items]);
  const pageTurns = turnNumbers(items.flatMap((item) => Object.hasOwn(item, "runId") ? [item.runId] : []));
  // A turn with branches names each by the one name the conversation gives it ("Turn 1 · Branch 2 · Fork: content changed at Research").
  const places = useBranchNames([threadId], [...known.keys(), ...pageTurns.keys()].join("\n"));
  const turnOf = (runId: string) => { const place = places.get(runId); return place !== undefined ? turnBranchWords(place) : known.get(runId) ?? `Turn ${pageTurns.get(runId) ?? "?"}`; };
  // A fork's edited point, for each branch of a turn on this page: read once a branch is named.
  const forks = [...pageTurns.keys()].filter((id) => (places.get(id)?.branches ?? 1) > 1).sort().join("\n");
  const [edits, setEdits] = useState<{ connection: typeof connection; epoch: number; marks: ReadonlyMap<string, string> }>();
  useEffect(() => {
    if (forks === "") return undefined;
    let live = true;
    const read = (runId: string) => new Promise<StudioRunView>((resolve) => { resolve(connection.call((api) => api.getRun(runId))); });
    void Promise.all(forks.split("\n").map((runId) => editedPoint(read, runId).catch(() => undefined))).then((found) => {
      if (live) setEdits({ connection, epoch, marks: new Map(found.flatMap((entry) => entry === undefined ? [] : [entry])) });
    });
    return () => { live = false; };
  }, [connection, epoch, forks]);
  const editMarks = edits?.connection === connection && edits.epoch === epoch ? edits.marks : undefined;
  const now = Date.now();
  const groups: { key: string; title: string; rows: { item: (typeof items)[number]; index: number }[] }[] = [];
  items.forEach((item, index) => {
    const runId = Object.hasOwn(item, "runId") ? item.runId : "";
    const last = groups[groups.length - 1];
    if (last !== undefined && last.key.startsWith(JSON.stringify(runId) + ":")) last.rows.push({ item, index });
    // Keyed by the run (and which of its runs of rows this is), not by position: a fork made here adds newer points above,
    // and a positional key would remount the group, and an open Edit state with its fork result, under the reader.
    else groups.push({ key: `${JSON.stringify(runId)}:${groups.filter((group) => group.key.startsWith(JSON.stringify(runId) + ":")).length}`, title: turnOf(runId), rows: [{ item, index }] });
  });
  // Each saved point's step on the map, and the turn's count of them: its place among the turn's points other than the
  // finished one, oldest first (stepCheckpoints), on this page, which holds whole turns.
  const mapSteps = new Map<string, { step: number; of: number }>();
  for (const { rows } of groups) {
    const own = rows.flatMap(({ item }) => Object.hasOwn(item, "checkpoint") && Object.hasOwn(item.checkpoint, "id") && item.checkpoint.phase !== "finished" ? [{ key: JSON.stringify([runOf(item), item.checkpoint.id]), phase: item.checkpoint.phase }] : []).reverse();
    // Counted as the map counts (stepNumber): a wait the run then resumed is one step with the step it resumed.
    own.forEach(({ key }, index) => { const place = stepNumber(own, index); mapSteps.set(key, { step: place.step, of: place.count }); });
  }
  const marked = useRef<HTMLElement | null>(null);
  // The checkpoints are one roving list: the one last focused (else the first) is in the Tab order, the arrow keys move.
  const [rover, setRover] = useState<string>();
  const listKeys = groups.flatMap(({ rows }) => rows.flatMap(({ item, index }) => Object.hasOwn(item, "checkpoint")
    ? [JSON.stringify([Object.hasOwn(item, "runId") ? item.runId : "Unknown run", Object.hasOwn(item.checkpoint, "id") ? item.checkpoint.id : index])] : []));
  const tabbable = rover !== undefined && listKeys.includes(rover) ? rover : listKeys[0];
  // It stays on its checkpoint when a live turn adds newer ones above it.
  useEffect(() => { if (tabbable !== undefined && tabbable !== rover) setRover(tabbable); }, [tabbable, rover]);
  const onItemKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      // Opened here, not by the browser's own activation, so Enter and Space act the same everywhere.
      event.preventDefault();
      const details = event.currentTarget.parentElement;
      if (details instanceof HTMLDetailsElement) details.open = !details.open;
      return;
    }
    if (moveInHistory(event.currentTarget, event.key)) event.preventDefault();
  };
  const mapRun = isGraphRoute(mapAt) ? mapAt.runId : undefined, mapStep = isGraphRoute(mapAt) ? mapAt.step : undefined;
  // The marked point's name comes into view, only as far as needed: a point opened in view does not move the list. Once
  // per point the map shows, so a reload of the page (a live turn's new saved point) leaves the reader where they are.
  const shownFor = useRef<string>();
  useEffect(() => {
    const point = `${mapRun}:${mapStep}`;
    if (marked.current === null || shownFor.current === point) return;
    shownFor.current = point;
    marked.current.scrollIntoView?.({ block: "nearest" });
  }, [current, mapRun, mapStep]);
  const navigate = (next: string | undefined) => {
    // Save only the page offset and each choice's position, not every visited page.
    setPageOffset(next === undefined ? 0 : pageOffset + items.length);
    const rest = current?.ahead;
    ahead.current = next !== undefined && next === before && rest !== undefined ? { connection, epoch, cursor: next, page: rest } : undefined;
    setLoaded(undefined); setCursor(next);
  };
  return <>
    <p className="receipt-who">Saved points, newest first, grouped by turn.</p>
    <div role="group" aria-label="Checkpoint comparison" className="history-compare-bar">
      <p className="receipt-who" aria-live="polite" data-testid="history-compare-status">{choices.length === 0 ? "Pick 2 saved points to compare: open each and choose Compare." : `${choices.length} of 2 picked`}</p>
      <button type="button" className="text-button" data-testid="history-compare-clear" onClick={() => { setSelection(undefined); setReversed(false); }}>Clear</button>
      {choices.length === 2 && <button type="button" className="text-button compare-panel-swap" data-testid="history-compare-swap" onClick={() => setReversed(!reversed)}>Swap checkpoints</button>}
    </div>
    {from !== undefined && to !== undefined && <ComparePanel key={JSON.stringify([from.key, to.key])} testPrefix="history-compare" words="checkpoint" before={from.state} after={to.state} stepName={name}
      from={{ label: from.label, attrs: { "data-run": from.runId, "data-checkpoint": from.checkpointId } }}
      to={{ label: to.label, attrs: { "data-run": to.runId, "data-checkpoint": to.checkpointId } }} />}
    {current === undefined ? <p role="status">Loading thread history…</p> : current.error === true ?
      <p role="alert">Could not read thread history. Reopen {THREAD_HISTORY_FRAME.title} to try again.</p> :
      items.length === 0 ? <p>No saved checkpoints on this thread yet.</p> : groups.map((group) => <section key={group.key} aria-label={group.title} className="history-turn">
        <h3 className="receipt-who history-turn-title">{group.title} · {group.rows.length === 1 ? "1 saved point" : `${group.rows.length} saved points`}{current.partial === true && group === groups.at(-1) && " · continues under Older saved points"}</h3>
        {group.rows.map(({ item, index }) => {
        if (!Object.hasOwn(item, "checkpoint")) return null;
        const checkpoint = item.checkpoint;
        const json = stateJson[index]!;
        const runId = Object.hasOwn(item, "runId") ? item.runId : "Unknown run";
        const createdAt = Object.hasOwn(checkpoint, "createdAt") ? checkpoint.createdAt : undefined;
        const phase = Object.hasOwn(checkpoint, "phase") ? checkpoint.phase : undefined;
        const completed = nodeIdsOf(Object.hasOwn(checkpoint, "completedNodeIds") ? checkpoint.completedNodeIds : undefined);
        const next = nodeIdsOf(Object.hasOwn(checkpoint, "nextNodeIds") ? checkpoint.nextNodeIds : undefined);
        const nextLabel = next === undefined ? undefined : next.length > 0 ? next.map(name).join(", ") :
          phase === "after_superstep" ? "nothing (the run ends here)" : undefined;
        const id = Object.hasOwn(checkpoint, "id") ? checkpoint.id : undefined;
        const timestamp = createdAt === undefined ? NaN : Date.parse(createdAt);
        // The run's previous checkpoint is the next one of the same run on this page (newest first).
        const older = items.slice(index + 1).find((other) => Object.hasOwn(other, "runId") && other.runId === runId && Object.hasOwn(other, "checkpoint"));
        const olderCompleted = older === undefined || !Object.hasOwn(older.checkpoint, "completedNodeIds") ? undefined : nodeIdsOf(older.checkpoint.completedNodeIds);
        const graph = graphs[index], ends = phase === "finished" || phase === "waiting" || phase === "failed";
        const at = graph !== undefined && !ends ? { superstep: graph.start ? -1 : 0, phase, completedNodeIds: graph.ran }
          : { superstep: Object.hasOwn(checkpoint, "superstep") ? checkpoint.superstep : 0, phase, completedNodeIds: newlyCompleted(completed, olderCompleted) };
        // What the point shows, and what Compare compares: the graph's own values where it saved them.
        const olderAt = older === undefined ? -1 : items.indexOf(older);
        const recorded = Object.hasOwn(checkpoint, "state") ? checkpoint.state : undefined;
        const shownState = graph?.values ?? recorded;
        const where = checkpointWords(at, name);
        // The title leads with its step as the map labels it ("After Output", not the id's "After Final").
        const named = stepTitle(where) + savedPointTitle({ where: at, state: ends ? recorded : shownState,
          previous: ends || graph?.values === undefined ? older !== undefined && Object.hasOwn(older.checkpoint, "state") ? older.checkpoint.state : undefined : graphs[olderAt]?.values }).slice(stepTitle(checkpointWords(at)).length);
        const turn = turnOf(runId);
        const clock = Number.isFinite(timestamp) ? clockTime(timestamp) : "unknown time";
        const key = JSON.stringify([runId, id ?? index]), label = `${turn} · ${where} · ${clock}`;
        // Its step as the map says it ("Showing the map at step 2 of 3"): "Step 2 of 3 · After Research".
        const place = phase === "finished" ? undefined : mapSteps.get(key);
        const title = place === undefined ? named : `Step ${place.step} of ${place.of} · ${named}`;
        // Its name, by turn and step ("Turn 2, step 3: After Research"); each of its buttons says it acts on this checkpoint.
        const point = place !== undefined ? `${turn}, step ${place.step}` : phase === "finished" ? `${turn}, finished` : `${turn}, ${stepTitle(where).toLowerCase()}`;
        const choice: HistoryChoice | undefined = Object.hasOwn(item, "runId") && id !== undefined && Number.isFinite(timestamp) && Object.hasOwn(checkpoint, "state") ?
          { key, runId, checkpointId: id, label, timestamp, position: pageOffset + index, state: shownState as StudioCheckpoint["state"] } : undefined;
        const rowEdit = editing === key ? edit ?? opened.current : edit;
        // The run ended here (its Finished point, the thread idle): History says so in the fork refusal's notice box and
        // links the step before it.
        const ended = phase === "finished" && !busy && Object.hasOwn(item, "runId");
        const writable = rowEdit !== undefined && Object.hasOwn(item, "runId") && id !== undefined && phase !== undefined && next !== undefined && stateWritable({ phase, nextNodeIds: next, ...(Object.hasOwn(checkpoint, "state") ? { state: checkpoint.state } : {}) }, rowEdit.bridge ? threadId : undefined);
        const here = mapRun === runId && (phase === "finished" ? mapStep === undefined : place !== undefined && place.step === mapStep);
        const picked = choices.some((item) => item.key === key);
        const editedMark = editMarks?.get(key);
        const itemName = [`${point}${phase === "finished" ? "" : `: ${named}`}`, clock, ...(editedMark === undefined ? [] : [editedMark]), ...(here ? ["on the map"] : []), ...(picked ? ["picked"] : [])].join(", ");
        // The turn's Finished point is its end state: said in words, beside the After point of its last step.
        const lastStep = completed !== undefined && completed.length > 0 ? name(completed[completed.length - 1]!) : undefined;
        const sameAsLast = older !== undefined && Object.hasOwn(older.checkpoint, "state") && Object.hasOwn(checkpoint, "state") && JSON.stringify(older.checkpoint.state) === JSON.stringify(checkpoint.state);
        const finishedNote = phase !== "finished" ? undefined : lastStep === undefined ? "The turn's end state."
          : `The turn's end state, saved after ${lastStep}${sameAsLast ? `: the same values as After ${lastStep}` : ""}.`;
        // One line a point (its step, its turn's input, its time); it opens to its actions and details, in its card. The
        // turn is the group's heading, so the line does not say it again. Edit state's sheet sits in the card, outside
        // the point's Details: on a phone it covers the screen while those Details close behind it.
        return <div key={key} role="group" aria-label={label} className="history-point" aria-current={here ? "step" : undefined}>
          <details data-testid="thread-history-checkpoint"
            onToggle={(event) => {
              if (!event.currentTarget.open) return;
              if (!openedPoints.has(key)) setOpenedPoints((points) => new Set(points).add(key));
              if (Object.hasOwn(item, "runId")) showPoint(runId, id, phase === "finished");
            }}>
            {/* The line's whole text on hover: its step and input give way to an ellipsis before the time does. */}
            <summary className="history-point-line" ref={here ? marked : undefined} aria-label={itemName} tabIndex={key === tabbable ? 0 : -1}
              onFocus={() => setRover(key)} onKeyDown={onItemKey}
              title={[title, Number.isFinite(timestamp) ? clock : "unknown time", ...(editedMark === undefined ? [] : [`◆ ${editedMark}`]), ...(here ? ["On the map"] : []), ...(picked ? ["Picked"] : [])].join(" · ")}>
              <span className="history-point-title">{title}</span>
              <span className="history-point-time"> · {Number.isFinite(timestamp) ? <time dateTime={createdAt} title={exactTime(timestamp)}>{clock}</time> : "unknown time"}</span>
              {editedMark !== undefined && <b className="history-point-mark history-point-edited" data-testid="history-point-edited"> · ◆ {editedMark}</b>}
              {here && <b className="history-point-mark"> · On the map</b>}{picked && <b className="history-point-mark"> · Picked</b>}
            </summary>
            <div className="history-point-body">
              {finishedNote !== undefined && <p className="receipt-who" data-testid="history-finished-note">{finishedNote}</p>}
              <div className="history-point-actions">
                <button type="button" className="text-button" data-testid="thread-history-compare" disabled={choice === undefined}
                  aria-label={`Compare ${point}`} aria-pressed={picked} onClick={() => toggle(choice)}>Compare</button>
                {/* Offered where the saved point may hold a nested graph: a workflow state whose steps ran none has none to show. */}
                {id !== undefined && mayHoldChildren(Object.hasOwn(checkpoint, "state") ? checkpoint.state : undefined) && <button type="button" className="text-button"
                  data-testid="thread-history-subgraphs" aria-label={`Inside nested steps of ${point}`} aria-expanded={subgraphs === key} onClick={() => setSubgraphs(subgraphs === key ? undefined : key)}>Inside nested steps</button>}
                {writable && editing !== key && <button type="button" className="text-button" data-testid="thread-history-edit-state" aria-label={`Edit state of ${point}`} onClick={() => setEditing(key)}>Edit state</button>}
              </div>
              {!writable && <p className={ended ? "fork-refusal fork-notice" : "receipt-who"} role={ended ? "status" : undefined} data-testid="thread-history-edit-reason">Edit state is unavailable: {editReason({ threadBusy: busy, phase, next, runStatus: statuses.get(runId) })}.
                {ended && openedPoints.has(key) && <EndedStepBefore runId={runId} shown={run !== undefined && run.runId === runId ? run.view : undefined}
                  kindOf={kindOf} nameOf={name} open={(before) => openStepBefore(runId, before)} />}</p>}
              <HistoryFields point={point} turn={turn} runId={runId} superstep={graph !== undefined && place !== undefined ? place.step - 1 : Object.hasOwn(checkpoint, "superstep") ? checkpoint.superstep : undefined} phase={phase}
                createdAt={Number.isFinite(timestamp) ? createdAt : undefined} timestamp={timestamp} now={now} ago={Number.isFinite(timestamp) ? relativeTime(timestamp, now) : undefined}
                next={nextLabel} state={shownState} {...(graph?.values === undefined ? {} : { records: Object.keys(recorded ?? {}) })} json={json} />
              {id !== undefined && <div className="history-copy"><CopyReference testId="thread-history-copy-checkpoint-id" text={id} words="Copy checkpoint reference" label={`Copy checkpoint reference of ${point}`} /></div>}
            </div>
          </details>
          {json.large && <div className="history-point-body"><ValueView mode="json" value={json.text} testId="thread-history-large-value" /></div>}
          {id !== undefined && subgraphs === key && <NestedStateSheet title={`Inside nested steps · ${turn} · ${where}`} close={() => setSubgraphs(undefined)}>
            <SubgraphState key={key} threadId={threadId} checkpointId={id}
              recorded={recordedChildren(Object.hasOwn(checkpoint, "state") ? checkpoint.state : undefined)}
              edit={edit !== undefined && edit.bridge ? { close: edit.close, mounted: edit.mounted } : undefined} /></NestedStateSheet>}
          {writable && editing === key && id !== undefined && <HistoryEditSheet title={title} cancel={() => setEditing(undefined)}><HistoryStateEdit key={key} threadId={threadId} runId={runId} checkpointId={id} edit={rowEdit} cancel={() => setEditing(undefined)} /></HistoryEditSheet>}
        </div>;
      })}</section>)}
    {(cursor !== undefined || typeof before === "string" && before !== "") && <nav aria-label="History pages" style={{ display: "flex", gap: 12, marginTop: 12 }}>
      {typeof before === "string" && before !== "" && <button type="button" className="text-button" data-testid="thread-history-older" onClick={() => navigate(before)}>Older saved points</button>}
      {cursor !== undefined && <button type="button" className="text-button" data-testid="thread-history-newest" onClick={() => navigate(undefined)}>Back to newest</button>}
    </nav>}
  </>;
}

/** Copies a reference (a run's or a checkpoint's id) from the point's details: the id itself is not shown as content. */
function CopyReference({ testId, text, words, label, data }: { readonly testId: string; readonly text: string; readonly words: string; readonly label: string; readonly data?: Record<`data-${string}`, string> }): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = () => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => undefined); };
  return <button type="button" className="text-button" data-testid={testId} {...data} aria-label={copied ? `Copied: ${label.charAt(0).toLowerCase()}${label.slice(1)}` : label} onClick={copy}>{copied ? "Copied" : words}</button>;
}

/**
 * A saved checkpoint as labelled fields, each of the agent's own state values as labelled lines (HistoryValue); the run's
 * records and raw JSON are under Raw. Oversized JSON has its own Load control beside the point's summary.
 */
function HistoryFields({ point, turn, runId, superstep, phase, createdAt, timestamp, now, ago, next, state, records, json }: {
  readonly point: string; readonly turn: string; readonly runId: string; readonly superstep: number | undefined; readonly phase: StudioCheckpoint["phase"] | undefined;
  readonly createdAt: string | undefined; readonly timestamp: number; readonly now: number;
  readonly ago: string | undefined; readonly next: string | undefined; readonly state: unknown; readonly json: HistoryJson;
  /** The names of the run's own record, read under Raw, where `state` is a LangGraph graph's values. */
  readonly records?: readonly string[];
}): ReactElement {
  const [raw, setRaw] = useState(false);
  const [showFields, setShowFields] = useState(false);
  const keys = stateKeys(state);
  const fields = records === undefined ? keys.own : Object.keys(state as Record<string, unknown>), runtime = records ?? keys.runtime;
  return <>
    <dl className="history-fields">
      <dt>Turn</dt><dd>{turn}</dd>
      <dt>Run</dt><dd><CopyReference testId="thread-history-copy-id" text={runId} words="Copy reference" label={`Copy reference to the run of ${point}`} data={{ "data-run": runId }} /></dd>
      <dt>Checkpoint</dt><dd>{superstep === undefined ? "Unknown step" : superstep < 0 ? "Before the first step" : `Step ${superstep + 1}`} · {phase?.replaceAll("_", " ") ?? "Unknown phase"}</dd>
      <dt>Saved at</dt><dd>{createdAt === undefined ? "Unknown time" : <><time dateTime={createdAt} title={exactTime(timestamp)}>{savedAtWords(timestamp, now)}</time>{ago !== undefined && ` (${ago})`}</>}</dd>
      <dt>Next node</dt><dd>{next ?? "None"}</dd>
      {(!json.large || showFields) && fields.map((key) => <Fragment key={key}><dt>{key}</dt><dd data-testid="history-state-field"><HistoryValue label={key} value={(state as Record<string, unknown>)[key]} /></dd></Fragment>)}
    </dl>
    {json.large ? fields.length > 0 && <button type="button" className="text-button" aria-expanded={showFields} aria-label={`${showFields ? "Hide state fields" : "Show state fields"} of ${point}`}
      onClick={() => setShowFields(!showFields)}>{showFields ? "Hide state fields" : "Show state fields"}</button> : <>
      {runtime.length > 0 && !raw && <p className="receipt-who" data-testid="history-runtime-hint">Run records under Raw: {runtime.join(", ")}</p>}
      <button type="button" className="text-button" data-testid="thread-history-raw" aria-label={`Raw JSON of ${point}`} aria-expanded={raw} onClick={() => setRaw(!raw)}>Raw</button>
      {/* Raw keeps the record as saved: its exact timestamp (Saved at says it in house style) and its JSON. */}
      <div data-testid="thread-history-raw-value" hidden={!raw}>
        {createdAt !== undefined && <p className="receipt-who" data-testid="thread-history-raw-time">Saved <time dateTime={createdAt}>{createdAt}</time></p>}
        <ValueView mode="json" value={json.text} empty="No saved state." />
      </div>
    </>}
  </>;
}

/** The JSON editor on one saved checkpoint of a thread's run: its run is read for the nodes that finished in its step. */
function HistoryStateEdit({ threadId, runId, checkpointId, edit, cancel }: {
  readonly threadId: string; readonly runId: string; readonly checkpointId: string; readonly edit: HistoryEdit; readonly cancel: () => void;
}): ReactElement {
  const loaded = useLoad(`edit-state-run:${runId}`, (api) => api.getRun(runId));
  const [chosen, choose] = useState<string>();
  if (loaded.state === "loading") return <p role="status">Reading this run…</p>;
  if (loaded.state === "failed") return <p role="alert">Could not read this run to edit its state: {loaded.message}</p>;
  const checkpoint = loaded.value.checkpoints.find((candidate) => candidate.id === checkpointId);
  const choices = edit.bridge ? graphStepChoices(loaded.value, checkpoint, edit.graph) : stateNodeChoices(loaded.value.steps, checkpoint);
  const nodeId = chosen !== undefined && choices.includes(chosen) ? chosen : choices[0];
  const refused = edit.bridge ? [] : refusedStateNodes(loaded.value.steps, checkpoint);
  if (edit.bridge && !edit.takesState) return <p className="muted">{NO_GRAPH_STATE}</p>;
  if (checkpoint === undefined || nodeId === undefined) return refused.length > 0 ? <>{refused.map((node) => <p key={node.nodeId} className="muted" data-testid="edit-state-refused" data-node-id={node.nodeId}>{refusedNodeWords(node)}</p>)}</>
    : <p className="muted">No step finished at this checkpoint, so it has no node output to edit.</p>;
  const Values = edit.bridge ? GraphStateValues : StateValues;
  return <Values key={`${runId}:${checkpointId}:${nodeId}`} checkpoint={checkpoint} nodeId={nodeId} choices={choices} choose={choose}
    threadId={threadId} runId={runId} close={edit.close} cancel={cancel} drawerMounted={edit.mounted} refused={refused} channels={edit.channels} graph={edit.graph} />;
}

/** Edit state on one saved point: in the list on a wide screen, and a full-screen sheet with its own heading and Back on a phone (history-edit-sheet.css). */
function HistoryEditSheet({ title, cancel, children }: { readonly title: string; readonly cancel: () => void; readonly children: ReactElement }): ReactElement {
  // One saved point is edited at a time, so one sheet heading is on the page.
  const sheet = useRef<HTMLElement>(null), heading = "history-edit-sheet-title";
  // A phone shows the sheet over the whole screen: it is a modal dialog there, named by its heading; a wide screen keeps it in the list.
  const [phone] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(max-width: 599px)").matches);
  const back = useRef(cancel);
  back.current = cancel;
  const leave = () => back.current();
  useEffect(() => {
    const element = sheet.current;
    if (element === null || !phone) return;
    // On a phone the saved point's Details (its fields, raw JSON) close behind the sheet, so Back returns to a short list.
    const group = element.closest('[role="group"]');
    const details = group?.querySelector("details");
    if (details !== null && details !== undefined) details.open = false;
    element.querySelector<HTMLButtonElement>('[data-testid="history-edit-back"]')?.focus({ preventScroll: true });
    // Ahead of the history's own Esc and Tab (on the document): Esc goes Back to the list (the history stays open), Tab stays in the sheet.
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopImmediatePropagation(); leave(); return; }
      if (event.key !== "Tab") return;
      event.stopImmediatePropagation();
      const target = tabTarget(tabStops(element), document.activeElement as HTMLElement | null, event.shiftKey);
      if (target !== undefined) { event.preventDefault(); target.focus(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      // After Back or Cancel, focus returns to this point's Edit state button (shown once the sheet is gone) while its
      // Details are open, else to the point's line; after Open run or Continue the history has closed and there is nothing to return to.
      if (group === null || group === undefined) return;
      setTimeout(() => {
        if (!group.isConnected) return;
        const button = group.querySelector("details")?.open === false ? null : group.querySelector<HTMLElement>('[data-testid="thread-history-edit-state"]');
        (button ?? group.querySelector<HTMLElement>("summary"))?.focus();
      }, 0);
    };
    // Once, as the sheet opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <section ref={sheet} className="history-edit-sheet" data-testid="history-edit-sheet"
    {...(phone ? { role: "dialog", "aria-modal": true, "aria-labelledby": heading } : { "aria-label": "Edit state" })}>
    <header className="drawer-head history-edit-sheet-head"><div><h2 className="panel-title" id={heading}>Edit state</h2><span className="receipt-who">{title}</span></div>
      <button type="button" className="button" data-variant="secondary" style={{ marginLeft: "auto" }} data-testid="history-edit-back" onClick={leave}>Back</button></header>
    <div className="history-edit-sheet-body">{children}</div>
  </section>;
}
