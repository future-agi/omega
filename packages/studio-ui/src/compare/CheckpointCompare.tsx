import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type Dispatch, type ReactElement, type SetStateAction } from "react";
import { SheetClose } from "../app/chunk-frame.js";
import { StudioClientError, type StudioCheckpoint, type StudioCheckpointState, type StudioClient, type StudioGraphDocument, type StudioRunListItem, type StudioRunListPage, type StudioRunStatus, type StudioRunView, type StudioThreadSelected } from "@omega/studio-protocol/client";
import { ownsModalFocus } from "../app/modal-stack.js";
import { projectOwnerFor } from "../app/project-owner.js";
import type { DrawerProps, DrawerRegistration } from "../app/registry.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { useEntryNames } from "../presets/run-assistants.js";
import { isGraphRoute, parseRoute, routeHash, type CompareLink, type GraphRoute } from "../router/routes.js";
import { SafeText, valueText } from "../render/SafeText.js";
import "../receipts/receipts.css";
import "../state/inspect.css";
import "./checkpoint-compare.css";
import "./compare.css";
import { CROSS_RUN_COMPARE_FRAME } from "./checkpoint-compare-frame.js";
import { graphFor, stepName } from "./step-names.js";
import { checkpointOptions, compareChannels, earlierRun, fullTime, newerSide, numberRepeats, orderedCheckpoints, runInputPreview, runOptionLabel, runTurns, stepWords, whenWords, writerNodes, type ChannelRow } from "./checkpoint-compare.js";

/** A value longer than this stays folded in the comparison unless expanded. */
export const FOLD_CHARACTERS = 2000;

type Read<T> = { readonly kind: "loading" } | { readonly kind: "gone" } | { readonly kind: "unreadable" } | { readonly kind: "ready"; readonly value: T; readonly stale?: true }
  // The browser is offline: the read loads again on reconnect (a new epoch), or from `retry`.
  | { readonly kind: "offline"; readonly retry: () => void };
type CheckpointRead = Read<StudioCheckpointState>
  | { readonly kind: "empty"; readonly status: StudioRunStatus | undefined }
  | { readonly kind: "unselected"; readonly threadless: boolean }
  // A link that names only the left side: the right side waits for a pick.
  | { readonly kind: "unpicked" }
  | { readonly kind: "none" };

const noSubscribe = () => () => undefined;

function useCompareScope() {
  const { connection, epoch, gate } = useConnection();
  const gateKind = useRef(gate?.kind);
  gateKind.current = gate?.kind;
  // Observe API replacements before the next /info response, including a refused key restored to its old client.
  const snapshot = () => projectOwnerFor(connection);
  const project = useSyncExternalStore(connection.subscribeIdentity ?? noSubscribe, snapshot, snapshot);
  const api = connection.api;
  return useMemo(() => ({ connection, api, epoch, project, offline: () => gateKind.current === "offline" || connection.gate?.kind === "offline"
    || (typeof navigator !== "undefined" && navigator.onLine === false) }), [connection, api, epoch, project]);
}

type CompareScope = ReturnType<typeof useCompareScope>;

function currentScope({ connection, api, epoch, project }: CompareScope): boolean {
  return connection.api === api && (connection.epoch ?? epoch) === epoch && projectOwnerFor(connection) === project;
}

/** Keep a successful read during an epoch refresh, but not across a resource or project boundary. */
function useRead<T>(owner: CompareScope, key: string | undefined, read: (api: StudioClient) => Promise<T>): Read<T> {
  const [round, setRound] = useState(0);
  const scope = useMemo(() => ({ owner, key, round }), [owner, key, round]);
  const [state, setState] = useState<{ readonly scope: typeof scope; readonly result: Read<T> }>();
  const previous = state?.result.kind === "ready" && state.scope.key === key && state.scope.owner.project === owner.project
    ? state.result : undefined;
  // A Retry keeps the offline notice (and its button) on screen while it reads.
  const held = state?.result.kind === "offline" && state.scope.key === key && state.scope.owner === owner ? state.result : undefined;
  useEffect(() => {
    if (key === undefined) return undefined;
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = 500, tries = 0;
    const { connection } = owner;
    const current = () => live && currentScope(owner);
    const settle = (result: Read<T>) => { if (current()) setState({ scope, result }); };
    const attempt = () => {
      if (!current()) return;
      void connection.call(read).then(
        (value) => settle({ kind: "ready", value }),
        (error: unknown) => {
          if (!current()) return;
          if (previous !== undefined && error instanceof TypeError && tries++ < 4) {
            // A successful /info probe can leave the epoch unchanged after this read fails.
            retry = setTimeout(() => {
              if ((connection.gate?.kind ?? "ready") === "ready") attempt();
            }, delay);
            delay = Math.min(delay * 2, 8000);
            return;
          }
          if (error instanceof TypeError && owner.offline()) { settle({ kind: "offline", retry: () => setRound((value) => value + 1) }); return; }
          const status = error instanceof StudioClientError && Object.hasOwn(error, "status") ? error.status : undefined;
          settle({ kind: status === 404 || status === 410 ? "gone" : "unreadable" });
        }
      );
    };
    attempt();
    return () => { live = false; clearTimeout(retry); };
  }, [scope]);
  if (state?.scope === scope) return state.result;
  if (previous !== undefined) return { ...previous, stale: true };
  return held ?? { kind: "loading" };
}

interface Selection { readonly runId: string; readonly checkpointId: string | undefined }
interface Listing { readonly checkpoints: readonly StudioCheckpoint[]; readonly view: StudioRunView | undefined }
const noSelection: Selection = { runId: "", checkpointId: undefined };

function sameSelection(a: Selection, b: Selection): boolean {
  return a.runId === b.runId && a.checkpointId === b.checkpointId;
}

function useSideListing(owner: CompareScope, runId: string): Read<Listing> {
  return useRead<Listing>(owner, runId === "" ? undefined : JSON.stringify(["run", runId]), async (api) => {
    const page = await api.checkpoints(runId, { limit: 100 });
    // Steps name each checkpoint's node; without them the checkpoint's own completed nodes stand in.
    const view = await api.getRun(runId).catch(() => undefined);
    const items = (Object.hasOwn(page, "items") ? page.items : []).filter((item) => Object.hasOwn(item, "checkpoint")).map((item) => item.checkpoint);
    return { checkpoints: orderedCheckpoints(items), view };
  });
}

function useSide(owner: CompareScope, selection: Selection, listing: Read<Listing>, choose: Dispatch<SetStateAction<Selection>>, status: StudioRunStatus | undefined) {
  const available = selection.runId !== "" && listing.kind === "ready" ? listing.value : undefined;
  const checkpoints = available?.checkpoints ?? [];
  const first = checkpoints[0]?.id, latest = checkpoints.at(-1)?.id;
  // A run picked without a checkpoint shows its latest one, unless the side moved on in the same commit (opened on a
  // fork, the pairing moves this run right and its parent left before this effect runs).
  useEffect(() => {
    if (selection.checkpointId !== undefined || latest === undefined) return;
    const { runId } = selection;
    choose((current) => current.runId === runId && current.checkpointId === undefined ? { runId, checkpointId: latest } : current);
  }, [selection.runId, selection.checkpointId, latest]);
  const detail = useRead<StudioCheckpointState>(owner, selection.checkpointId === undefined ? undefined : JSON.stringify(["checkpoint", selection.runId, selection.checkpointId]),
    (api) => api.checkpoint(selection.runId, selection.checkpointId!));
  const read: CheckpointRead = available !== undefined && first === undefined && selection.checkpointId === undefined
    ? { kind: "empty", status: available.view?.status ?? status }
    : listing.kind === "offline" && detail.kind === "loading" ? listing : detail;
  return { checkpoints, detail: read, view: available?.view };
}

const noRuns: readonly StudioRunListItem[] = [];
const noThreads: readonly StudioThreadSelected[] = [];

/** How many runs' inputs the pickers read for their previews: the newest, besides the two picked. */
export const PREVIEW_RUNS = 24;

/** Each run's input preview, read once per connection epoch for the picked runs and the newest PREVIEW_RUNS. */
function useRunPreviews(owner: CompareScope, listed: readonly StudioRunListItem[], [leftId, rightId]: readonly [string, string]): ReadonlyMap<string, string> {
  const { connection } = owner;
  const cache = useMemo(() => ({ previews: new Map<string, string>(), queued: new Set<string>(), pending: [] as string[], running: false, live: false }),
    [owner]);
  const [, setReads] = useState(0);
  // A picker change adds work to the current queue; only closing or changing scope retires it.
  useEffect(() => {
    cache.live = true;
    return () => { cache.live = false; };
  }, [cache]);
  useEffect(() => {
    for (const id of [leftId, rightId, ...listed.slice(0, PREVIEW_RUNS).map((item) => item.id)]) {
      if (id === "" || cache.queued.has(id)) continue;
      cache.queued.add(id);
      cache.pending.push(id);
    }
    if (cache.running || cache.pending.length === 0) return;
    cache.running = true;
    const current = () => cache.live && currentScope(owner);
    void connection.call(async (api) => {
      try {
        while (cache.pending.length > 0 && current() && (connection.gate?.kind ?? "ready") === "ready") {
          const batch = await Promise.allSettled(cache.pending.splice(0, 6).map(async (id) => {
            const view = await api.send<StudioRunView>("GET", `/studio/v1/runs/${encodeURIComponent(id)}?include=request`);
            return [id, runInputPreview(view)] as const;
          }));
          if (!current()) return;
          for (const item of batch) if (item.status === "fulfilled" && item.value[1] !== undefined) cache.previews.set(item.value[0], item.value[1]);
          setReads((reads) => reads + 1);
        }
      } finally {
        cache.running = false;
      }
    }).catch(() => undefined);
  }, [cache, owner, listed, leftId, rightId]);
  return cache.previews;
}

export function CheckpointCompareDrawer(props: DrawerProps): ReactElement {
  const route = compareRoute();
  const routeKey = compareRouteKey(route);
  return <CompareForRoute key={routeKey} routeKey={routeKey} initial={route?.compare} {...props} />;
}

function CompareForRoute({ close, entryId, runId, threadId, routeKey, initial }: DrawerProps & {
  readonly routeKey: string; readonly initial: CompareLink | undefined;
}): ReactElement {
  const root = useRef<HTMLElement>(null);
  const owned = useRef(initial);
  // Only a link the drawer opened on shows an identical pair as linked; the drawer's own link writes come back as the route's pair.
  const openedLinked = useRef(initial !== undefined);
  const [left, setLeft] = useState<Selection>(() => initial === undefined ? { runId: runId ?? "", checkpointId: undefined } : initial.left);
  const [rightPick, setRight] = useState<Selection>(() => initial?.right ?? noSelection);
  // Without a link, the right side waits for the chat's earlier run ("finding"), or for a pick when there is none.
  const [pairing, setPairing] = useState<"finding" | "none" | "done">(() => initial === undefined && runId !== undefined && runId !== "" ? "finding" : "done");
  const [sameThread, setSameThread] = useState(false);
  const owner = useCompareScope();
  const leftListing = useSideListing(owner, left.runId), rightListing = useSideListing(owner, rightPick.runId);
  const runs = useRead<StudioRunListPage>(owner, "runs", (api) => api.listRuns({ limit: 100 }));
  const runItems = runs.kind === "ready" ? runs.value.runs : noRuns;
  const leftView = leftListing.kind === "ready" ? leftListing.value.view : undefined;
  const rightView = rightListing.kind === "ready" ? rightListing.value.view : undefined;
  const leftRun = runItems.find((item) => item.id === left.runId) ?? leftView;
  const rightRun = left.runId === rightPick.runId ? leftRun : runItems.find((item) => item.id === rightPick.runId) ?? rightView;
  const leftThread = leftRun?.threadId;
  const threadlessLeft = leftRun !== undefined && !leftThread;
  const qualifies = (item: Pick<StudioRunListItem, "threadId">) => Boolean(leftThread) && item.threadId === leftThread;
  const threadIds = [...new Set(runItems.flatMap((item) => item.threadId == null ? [] : [item.threadId]))].sort().join(",");
  const threads = useRead<readonly StudioThreadSelected[]>(owner, threadIds === "" ? undefined : `threads:${threadIds}`,
    async (api) => (await api.listThreads({ ids: threadIds, select: "name,runs", limit: "100" })).threads);
  const threadItems = threads.kind === "ready" ? threads.value : noThreads;
  const previews = useRunPreviews(owner, runItems, [left.runId, rightPick.runId]);
  const entryNames = useEntryNames();
  const agentOf = (item: StudioRunListItem | StudioRunView): string | undefined =>
    typeof item.entryId === "string" && item.entryId !== "" ? entryNames.get(item.entryId) : undefined;
  const turns = useMemo(() => runTurns(runItems, threadItems, runs.kind === "ready" && runs.value.nextOffset === null), [runs, threadItems]);
  const listed = runs.kind !== "loading" && (threadIds === "" || threads.kind !== "loading") && (leftRun !== undefined || leftListing.kind !== "loading");
  useEffect(() => {
    if (pairing !== "finding" || !listed) return;
    // A fork, replay or copy opens on the run it came from, never on itself; its run read says where it came from.
    if (leftListing.kind === "loading") return;
    const origin = leftView?.lineage?.parentRunId;
    if (origin !== undefined && origin !== "" && origin !== left.runId) {
      setRight({ runId: origin, checkpointId: undefined });
      setPairing("done");
      return;
    }
    const chat = leftRun === undefined ? threadId : leftRun.threadId;
    if (!chat) {
      // A run with no chat: its latest checkpoint against the one before it, as a version history does.
      if (leftListing.kind !== "ready") return;
      const before = leftListing.value.checkpoints.at(-2)?.id;
      if (before === undefined) { setPairing("none"); return; }
      setRight({ runId: left.runId, checkpointId: before });
      setPairing("done");
      return;
    }
    // "No earlier run" is said only from a run list that was read.
    if (runs.kind !== "ready") return;
    const earlier = earlierRun(left.runId, chat, runItems, threadItems, turns);
    if (earlier === undefined) { setPairing("none"); return; }
    setRight({ runId: earlier, checkpointId: undefined });
    setPairing("done");
  }, [pairing, listed, leftListing.kind, leftView, runs.kind]);
  const pickRight = (selection: Selection) => { setPairing("done"); setRight(selection); };
  // The checkpoint the drawer opened on stays in the comparison: a left pick made while the right side waits moves it right.
  const pickLeft = (selection: Selection) => {
    if (pairing !== "done" && rightPick.runId === "") { setRight(left); setPairing("done"); }
    setLeft(selection);
  };
  const choices = new Map<string, StudioRunListItem | StudioRunView>(runItems.map((item) => [item.id, item]));
  for (const view of [leftView, rightView]) if (view !== undefined && !choices.has(view.id)) choices.set(view.id, view);
  // Two runs can read the same (turn, input, time); the raw id stays behind Copy reference.
  const runOptions = numberRepeats(Array.from(choices.values(), (item) => {
    const view = item.id === leftView?.id ? leftView : item.id === rightView?.id ? rightView : undefined;
    // Without an input to show, the run is named by its agent (the entry's label) in the input's place.
    const preview = previews.get(item.id) ?? runInputPreview(view) ?? agentOf(item);
    return { id: item.id, threadId: item.threadId, label: runOptionLabel(item, turns, preview), turn: turns.get(item.id), preview, createdAt: item.createdAt };
  }));
  const rightRuns = sameThread ? runOptions.filter(qualifies) : runOptions;
  const rightHidden = sameThread && (rightRun === undefined || !qualifies(rightRun));
  const checkingThread = rightHidden && !threadlessLeft && ((leftRun === undefined && (runs.kind === "loading" || leftListing.kind === "loading"))
    || (rightRun === undefined && (runs.kind === "loading" || rightListing.kind === "loading")));
  const right = rightHidden ? noSelection : rightPick;
  // Same chat only names the right pick it set aside, in its picker words; the left side and the pick itself stay as they were.
  const cleared = rightHidden && Boolean(leftThread) && rightRun !== undefined && rightPick.runId !== ""
    ? runOptions.find((item) => item.id === rightPick.runId)?.label ?? "the right run" : undefined;
  const leftSide = useSide(owner, left, leftListing, setLeft, leftRun?.status);
  const rightSide = useSide(owner, right, rightListing, setRight, rightRun?.status);
  // Each side names its nodes as the map of its run's entry does (the graph the page read for it).
  const leftGraph = graphFor(owner.connection, owner.epoch, leftRun?.entryId, entryId);
  const rightGraph = graphFor(owner.connection, owner.epoch, rightRun?.entryId, entryId);
  const refreshing = [runs, threads, leftListing, rightListing, leftSide.detail, rightSide.detail]
    .some((read) => read.kind === "ready" && read.stale === true);
  const currentRoute = () => {
    const route = compareRoute();
    return compareRouteKey(route) === routeKey ? route : undefined;
  };
  const writeOwnedLink = (pair: CompareLink | undefined) => {
    const route = currentRoute();
    if (route === undefined || !samePair(route.compare, owned.current)) return;
    if (pair === undefined && route.compare === undefined) return;
    const hash = routeHash({ ...route, compare: pair });
    if (hash === window.location.hash) return;
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hash}`);
    owned.current = pair;
    window.dispatchEvent?.(new Event("popstate"));
  };
  const closeAndUnlink = () => { writeOwnedLink(undefined); close(); };
  const coveredOnOpen = useRef(false);
  // Check for a covering sheet before the comparison joins the open stack.
  useEffect(() => { coveredOnOpen.current = !ownsModalFocus(root.current); }, []);
  useModalFocus(root, closeAndUnlink, undefined, true, true);
  // Do not unlink a later route or treat Strict Mode's effect replay as a dismissal.
  useEffect(() => () => { if (root.current === null) writeOwnedLink(undefined); }, []);
  useEffect(() => {
    const frame = root.current;
    if (!coveredOnOpen.current && ownsModalFocus(frame)) frame.querySelector<HTMLButtonElement>(".drawer-head button")?.focus();
  }, []);
  // With no earlier run to compare with, the right run picker takes focus, unless the person has moved on.
  useEffect(() => {
    const frame = root.current;
    if (pairing !== "none" || coveredOnOpen.current || !ownsModalFocus(frame)) return;
    const active = frame.ownerDocument.activeElement;
    if (active !== null && active !== frame.ownerDocument.body && !frame.querySelector(".drawer-head")?.contains(active)) return;
    frame.querySelector<HTMLSelectElement>('[data-testid="compare-right-run"]')?.focus();
  }, [pairing]);
  useEffect(() => {
    const adoptLink = () => {
      const route = currentRoute();
      if (route === undefined) return;
      const previous = owned.current;
      const pair = owned.current = route.compare;
      if (pair === undefined || samePair(pair, previous)) return;
      const right = pair.right ?? noSelection;
      setLeft((current) => sameSelection(current, pair.left) ? current : pair.left);
      setRight((current) => sameSelection(current, right) ? current : right);
    };
    window.addEventListener("hashchange", adoptLink);
    window.addEventListener("popstate", adoptLink);
    return () => { window.removeEventListener("hashchange", adoptLink); window.removeEventListener("popstate", adoptLink); };
  }, [routeKey]);
  const unlink = leftSide.detail.kind === "empty" || rightSide.detail.kind === "empty";
  // Same chat only clears the right side and keeps the left one in the link.
  const leftOnly = rightHidden && !checkingThread;
  useEffect(() => {
    if (unlink) writeOwnedLink(undefined);
    // A left pick waiting for its checkpoint keeps the link it had.
    else if (leftOnly) { if (left.checkpointId !== undefined) writeOwnedLink({ left: { runId: left.runId, checkpointId: left.checkpointId } }); }
    else if (left.checkpointId !== undefined && right.checkpointId !== undefined) {
      writeOwnedLink({ left: { runId: left.runId, checkpointId: left.checkpointId }, right: { runId: right.runId, checkpointId: right.checkpointId } });
    }
  }, [unlink, leftOnly, left, right, rightPick]);
  const { title, className, closeTestId } = CROSS_RUN_COMPARE_FRAME;
  return <aside className={`drawer ${className}`} ref={root} role="dialog" aria-modal="true" aria-label={title}>
    <header className="drawer-head"><h2 className="panel-title">{title}</h2>
      <SheetClose label="Close" testId={closeTestId} close={closeAndUnlink} /></header>
    <div className="drawer-body">
      <label className="checkpoint-compare-mode"><input type="checkbox" data-testid="compare-same-thread" checked={sameThread}
        onChange={(event) => setSameThread(event.target.checked)} /> Same chat only</label>
      <p role="status" className="muted checkpoint-compare-status" data-testid="compare-filter-status">{cleared === undefined ? "" : `Right side cleared: ${cleared} is on another chat.`}</p>
      <div className="checkpoint-diff-pickers checkpoint-compare-pickers">
        <Picker side="left" label="Left" selection={left} runs={runOptions} select={pickLeft} checkpoints={leftSide.checkpoints}
          view={leftSide.view} graph={leftGraph} empty={leftSide.detail.kind === "empty"} />
        <RunLabel side="left" run={runOptions.find((item) => item.id === left.runId)} />
        <Picker side="right" label="Right" selection={right} runs={rightRuns} select={pickRight} checkpoints={rightSide.checkpoints}
          view={rightSide.view} graph={rightGraph} empty={rightSide.detail.kind === "empty"} />
        <RunLabel side="right" run={runOptions.find((item) => item.id === right.runId)} />
      </div>
      <Comparison left={leftSide.detail} right={rightHidden ? { kind: "unselected", threadless: threadlessLeft } : right.runId !== "" ? rightSide.detail : pairing === "none" ? { kind: "none" } : pairing === "done" ? { kind: "unpicked" } : rightSide.detail}
        leftView={leftSide.view} rightView={rightSide.view} leftGraph={leftGraph} rightGraph={rightGraph} refreshing={refreshing} linked={openedLinked.current && initial !== undefined && initial.right !== undefined && sameSelection(initial.left, left) && sameSelection(initial.right, right)} />
    </div>
  </aside>;
}

function compareRoute(): GraphRoute | undefined {
  if (typeof window === "undefined") return undefined;
  const route = parseRoute(window.location.hash);
  return isGraphRoute(route) ? route : undefined;
}

function compareRouteKey(route: GraphRoute | undefined): string {
  return route === undefined ? "" : JSON.stringify([route.kind, route.kind === "entry" ? route.entryId : route.threadId, route.runId, route.view]);
}

function samePair(a: CompareLink | undefined, b: CompareLink | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && sameSelection(a.left, b.left) && sameSelection(a.right ?? noSelection, b.right ?? noSelection));
}

interface PickerOption { readonly id: string; readonly label: string }

function Picker({ side, label, selection, runs, select, checkpoints, view, graph, empty }: {
  readonly side: "left" | "right"; readonly label: string; readonly selection: Selection; readonly runs: readonly PickerOption[];
  readonly select: (selection: Selection) => void; readonly checkpoints: readonly StudioCheckpoint[]; readonly view: StudioRunView | undefined;
  readonly graph: StudioGraphDocument | undefined; readonly empty: boolean;
}): ReactElement {
  // A run named by a link stays pickable even when the list does not carry it.
  const linkedOnly = selection.runId !== "" && !runs.some((item) => item.id === selection.runId);
  const snapshots = useMemo(() => checkpointOptions(checkpoints, view, (nodeId) => stepName(graph, nodeId)), [checkpoints, view, graph]);
  return <>
    <label>{label} run<select className="select" data-testid={`compare-${side}-run`} value={selection.runId}
      disabled={selection.runId === "" && runs.length === 0} onChange={(event) => select({ runId: event.target.value, checkpointId: undefined })}>
      {selection.runId === "" && <option value="" disabled>Choose a run</option>}
      {linkedOnly && <option value={selection.runId}>Linked run</option>}
      {runs.map((run) => <option key={run.id} value={run.id}>{run.label}</option>)}
    </select></label>
    <label>{label} checkpoint<select className="select" data-testid={`compare-${side}-checkpoint`} value={selection.checkpointId ?? ""}
      disabled={selection.runId === "" || empty} aria-describedby={empty ? `compare-${side}-empty` : undefined}
      onChange={(event) => select({ runId: selection.runId, checkpointId: event.target.value })}>
      {selection.checkpointId !== undefined && !snapshots.some((item) => item.id === selection.checkpointId) &&
        <option value={selection.checkpointId}>Linked checkpoint</option>}
      {snapshots.map((item) => <option key={item.id} value={item.id} title={item.title}>{item.label}</option>)}
    </select></label>
  </>;
}

interface RunWords { readonly id: string; readonly turn: number | undefined; readonly preview: string | undefined; readonly createdAt: string | undefined }

/** The picked run in words (turn, input, local time); its raw id is behind Copy reference. */
function RunLabel({ side, run }: { readonly side: "left" | "right"; readonly run: RunWords | undefined }): ReactElement | null {
  const [said, setSaid] = useState<string>();
  useEffect(() => { if (said === undefined) return; const timer = setTimeout(() => setSaid(undefined), 2_000); return () => clearTimeout(timer); }, [said]);
  if (run === undefined) return null;
  const words = [run.turn === undefined ? undefined : `Turn ${run.turn}`, run.preview].filter((part) => part !== undefined).join(" · ");
  const at = run.createdAt !== undefined && Number.isFinite(Date.parse(run.createdAt)) ? run.createdAt : undefined;
  const copy = async () => {
    try { await navigator.clipboard.writeText(run.id); setSaid("Reference copied"); } catch { setSaid("This browser did not allow copying"); }
  };
  return <p className="checkpoint-compare-run-label muted" data-testid={`compare-${side}-run-label`}>
    {words}{words !== "" && at !== undefined && " · "}{at !== undefined && <TimeWords at={at} />}
    {" "}<span className="compare-copy-run" data-testid={`compare-${side}-copy-run`}><button type="button" className="link-button" data-testid={`compare-${side}-copy-reference`} title={run.id}
      aria-label={`Copy reference for the ${side} run`} onClick={() => void copy()}>Copy reference</button></span>
    {said !== undefined && <span role="status"> · {said}</span>}
  </p>;
}

function TimeWords({ at }: { readonly at: string }): ReactElement {
  return <time dateTime={at} title={fullTime(at)}>{whenWords(at)}</time>;
}

const missingWords = { gone: "This checkpoint is gone.", unreadable: "This checkpoint could not be read." } as const;
const emptyReasons: Partial<Record<StudioRunStatus, string>> = {
  queued: "It is queued.", running: "It is running.", failed: "It failed.", interrupted: "It was interrupted.",
  cancelled: "It was cancelled.", paused: "It is paused.", waiting: "It is waiting."
};

function Comparison({ left, right, leftView, rightView, leftGraph, rightGraph, refreshing, linked }: {
  readonly left: CheckpointRead; readonly right: CheckpointRead;
  readonly leftView: StudioRunView | undefined; readonly rightView: StudioRunView | undefined;
  readonly leftGraph: StudioGraphDocument | undefined; readonly rightGraph: StudioGraphDocument | undefined;
  readonly refreshing: boolean;
  /** The pair is the one a link named: it is shown as asked, even when both sides are one checkpoint. */
  readonly linked: boolean;
}): ReactElement {
  const both = left.kind === "ready" && right.kind === "ready" ? { left: left.value, right: right.value } : undefined;
  const same = both !== undefined && !linked && both.left.runId === both.right.runId && both.left.checkpoint.id === both.right.checkpoint.id;
  const ready = both === undefined || same ? undefined : { left: both.left.checkpoint, right: both.right.checkpoint };
  // One side shown alone keeps its values on screen while the other side cannot be.
  const lone = both !== undefined ? undefined : left.kind === "ready" ? { label: "Left", state: left.value.checkpoint.state }
    : right.kind === "ready" ? { label: "Right", state: right.value.checkpoint.state } : undefined;
  const rows = useMemo(() => ready === undefined ? [] : compareChannels(ready.left.state, ready.right.state), [ready?.left, ready?.right]);
  const newer = ready === undefined ? undefined : newerSide(ready.left, ready.right);
  const { gate } = useConnection();
  const section = useRef<HTMLElement>(null);
  const focusedOffline = useRef(false);
  // A side's Retry goes away once the side loads; focus then moves to that side's checkpoint picker.
  const retried = useRef<"left" | "right">();
  useEffect(() => {
    const retriedSide = retried.current;
    if (retriedSide === undefined || (retriedSide === "left" ? left : right).kind === "offline") return;
    retried.current = undefined;
    if (document.activeElement !== document.body) return;
    section.current?.closest('[role="dialog"]')?.querySelector<HTMLElement>(`[data-testid="compare-${retriedSide}-checkpoint"]`)?.focus({ preventScroll: true });
  }, [left.kind, right.kind]);
  useEffect(() => {
    const drawer = section.current?.closest('[role="dialog"]');
    if (gate?.kind === "offline") {
      focusedOffline.current = drawer?.contains(document.activeElement) === true;
      return;
    }
    if (gate?.kind === "ready" && focusedOffline.current && document.activeElement === document.body) {
      drawer?.querySelector<HTMLButtonElement>('[data-testid="checkpoint-compare-close"]')?.focus({ preventScroll: true });
    }
    focusedOffline.current = false;
  }, [gate?.kind]);
  return <section ref={section} aria-label="Comparison" aria-live="polite">
    {(gate?.kind === "offline" || refreshing) && ready !== undefined && <p data-testid="compare-stale" className="muted">Stale · Showing the last loaded comparison.</p>}
    {(["left", "right"] as const).map((side) => {
      const read = side === "left" ? left : right;
      if (read.kind === "offline") return <div key={side} data-testid={`compare-${side}-offline`}>
        <p role="status" className="muted">{side === "left" ? "Left" : "Right"}: Can't load while offline. It loads when the connection is back.</p>
        <button type="button" className="button" data-variant="secondary" onClick={() => { retried.current = side; read.retry(); }}>Retry</button>
      </div>;
      if (read.kind === "none") return <p key={side} role="status" className="muted" data-testid={`compare-${side}-none`}>
        No earlier run on this chat to compare with. Choose a run for the right side.</p>;
      if (read.kind === "unpicked") return <p key={side} role="status" className="muted" data-testid={`compare-${side}-unpicked`}>
        Choose a run for the {side} side.</p>;
      if (read.kind === "unselected") return <p key={side} role="status" className="muted" data-testid="compare-right-cleared">
        {read.threadless ? "The left run has no chat. Turn off Same chat only to choose a right run." : "Choose a run from the left run's chat."}</p>;
      if (read.kind === "empty") {
        const id = `compare-${side}-empty`, reason = read.status === undefined ? undefined : emptyReasons[read.status];
        return <p key={side} role="status" className="muted" id={id} data-testid={id}>
          {side === "left" ? "Left" : "Right"}: No saved checkpoints for this run.{reason === undefined ? "" : ` ${reason}`}</p>;
      }
      if (read.kind === "gone" || read.kind === "unreadable") return <p key={side} role="status" className="muted" data-testid={`compare-${side}-missing`}>
        {side === "left" ? "Left" : "Right"}: {missingWords[read.kind]}</p>;
      if (read.kind === "loading") return <p key={side} role="status" className="muted">Reading the {side} checkpoint…</p>;
      const checkpoint = read.value.checkpoint, graph = side === "left" ? leftGraph : rightGraph;
      const nodes = writerNodes(side === "left" ? leftView : rightView, checkpoint).map((nodeId) => stepName(graph, nodeId));
      return <p key={side} className="compare-writer" data-testid={`compare-${side}-writer`}>{side === "left" ? "Left" : "Right"}: {stepWords(checkpoint)} written by {nodes.length > 0 ? nodes.join(", ") : "no recorded node"} at <TimeWords at={checkpoint.createdAt} /></p>;
    })}
    {same && <p role="status" data-testid="compare-same">These are the same checkpoint.</p>}
    {newer !== undefined && <p data-testid="compare-newer">{newer === "same" ? "Both were saved at the same time." : `${newer === "left" ? "Left" : "Right"} is newer.`}</p>}
    {lone !== undefined && Object.keys(lone.state).map((key) => <div key={key} className="checkpoint-diff-row" data-testid="compare-side-row">
      <p><code>{key}</code></p><Folded label={lone.label} name={key} value={lone.state[key]} />
    </div>)}
    {ready !== undefined && (rows.length === 0 ? <p className="muted">Neither checkpoint holds any state.</p> : rows.map((row) => <Row key={row.key} row={row} />))}
  </section>;
}

function Row({ row }: { readonly row: ChannelRow }): ReactElement {
  return <div className="checkpoint-diff-row" data-testid="checkpoint-compare-row" data-kind={row.kind.toLowerCase()}>
    <p><code>{row.key}</code> · {row.kind}</p>
    {row.kind === "Unchanged" ? <Folded label="Both" name={row.key} value={row.left} /> : <div className="checkpoint-diff-values checkpoint-compare-values">
      <Folded label="Left" name={row.key} value={row.left} />
      <Folded label="Right" name={row.key} value={row.right} />
    </div>}
  </div>;
}

function Folded({ label, name, value }: { readonly label: string; readonly name: string; readonly value: unknown }): ReactElement {
  const text = value === undefined ? "" : valueText(value);
  const [open, setOpen] = useState(false);
  const group = useRef<HTMLDivElement>(null);
  const hidden = useRef(false);
  // Hide gives focus back to Show, which takes its place.
  useEffect(() => {
    if (open || !hidden.current) return;
    hidden.current = false;
    group.current?.querySelector<HTMLButtonElement>('[data-testid="compare-value-toggle"]')?.focus();
  }, [open]);
  const large = text.length > FOLD_CHARACTERS;
  return <div role="group" aria-label={`${label} ${name}`} ref={group}>
    <p className="diff-value-label">{label}</p>
    {large && !open
      ? <p className="muted">Large value ({text.length} characters) · <button type="button" className="link-button" data-testid="compare-value-toggle" aria-label={`Show ${label.toLowerCase()} ${name}`} onClick={() => setOpen(true)}>Show</button></p>
      : <>
        <SafeText value={value === undefined ? undefined : text} empty="Not present" />
        {large && <button type="button" className="link-button" data-testid="compare-value-hide" aria-label={`Hide ${label.toLowerCase()} ${name}`}
          onClick={() => { hidden.current = true; setOpen(false); }}>Hide</button>}
      </>}
  </div>;
}

export const checkpointCompareDrawer: DrawerRegistration = { id: "compare-run-checkpoints", label: CROSS_RUN_COMPARE_FRAME.title, Drawer: CheckpointCompareDrawer };
