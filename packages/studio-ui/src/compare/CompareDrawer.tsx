// The one Compare checkpoints drawer: two checkpoints, of one run or of two runs, side by side in the compare panel.
// The ⋯ menu, a step view, thread history and the Runs list open it. The shown run's checkpoints come from the page
// (they follow it while it runs); any other run's are read through the connection.

import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type RefObject } from "react";
import { StudioClientError, type StudioCheckpoint, type StudioCheckpointState, type StudioClient, type StudioRunListItem, type StudioRunView } from "@omega/studio-protocol/client";
import { SheetClose } from "../app/chunk-frame.js";
import type { DrawerProps } from "../app/registry.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { RunModel } from "../run/run-model.js";
import { isGraphRoute, parseRoute, type CheckpointPair } from "../router/routes.js";
import { writeLink } from "./write-link.js";
import { checkpointNames, newerSide } from "./checkpoint-compare.js";
import { ComparePanel } from "./ComparePanel.js";
import { exactTime, humanNode } from "../threads/history-words.js";
import { nodeName } from "../graph/node-words.js";
import { runLabels, savedWords } from "./run-labels.js";
import { SavedTime } from "./CopyReference.js";
import { useBranchNames, type BranchPlace } from "../fork/useBranchNames.js";
import { useEntryNames } from "../presets/run-assistants.js";
import "../receipts/receipts.css";
import "../state/inspect.css";
import "./compare.css";

/** The drawer's title and dialog name. */
export const COMPARE_LABEL = "Compare saved points";

/** A saved time's exact form, for a title; an unparseable time reads as unknown. */
function savedTitle(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? exactTime(ms) : "Unknown time";
}

type Read<T> = { readonly kind: "loading" } | { readonly kind: "gone" } | { readonly kind: "unreadable" } | { readonly kind: "ready"; readonly value: T };

/** One read through the connection, keyed: a 404 is gone, any other failure unreadable, and a stale answer never shows under a new key. */
function useRead<T>(key: string | undefined, read: (api: StudioClient) => Promise<T>): Read<T> {
  const { connection, epoch } = useConnection();
  const [state, setState] = useState<{ readonly key: string; readonly result: Read<T> }>();
  useEffect(() => {
    if (key === undefined) return undefined;
    let live = true;
    void connection.call(read).then(
      (value) => { if (live) setState({ key, result: { kind: "ready", value } }); },
      (error: unknown) => {
        const status = error instanceof StudioClientError && Object.hasOwn(error, "status") ? error.status : undefined;
        if (live) setState({ key, result: { kind: status === 404 ? "gone" : "unreadable" } });
      }
    );
    return () => { live = false; };
  }, [connection, epoch, key]);
  return key !== undefined && state?.key === key ? state.result : { kind: "loading" };
}

/** One end: a run and a checkpoint of it. An unset checkpoint follows the run (From its first, To its latest). */
interface Selection { readonly runId: string; readonly checkpointId: string | undefined }
interface Listing { readonly checkpoints: readonly StudioCheckpoint[]; readonly view: StudioRunView | undefined }
type End = "from" | "to";

function useSide(selection: Selection, end: End, live: RunModel | undefined) {
  const shown = live !== undefined && selection.runId === live.runId;
  const listing = useRead<Listing>(shown || selection.runId === "" ? undefined : JSON.stringify(["run", selection.runId]), async (api) => {
    const page = await api.checkpoints(selection.runId, { limit: 100 });
    // Steps name each checkpoint's node; without them the checkpoint's own completed nodes stand in.
    const view = await api.getRun(selection.runId).catch(() => undefined);
    const items = (Object.hasOwn(page, "items") ? page.items : []).filter((item) => Object.hasOwn(item, "checkpoint")).map((item) => item.checkpoint);
    return { checkpoints: [...items].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.superstep - b.superstep), view };
  });
  const checkpoints = shown ? live.checkpoints : listing.kind === "ready" ? listing.value.checkpoints : [];
  const view = shown ? live.view : listing.kind === "ready" ? listing.value.view : undefined;
  const checkpointId = selection.checkpointId ?? (end === "from" ? checkpoints[0] : checkpoints.at(-1))?.id;
  const known = shown ? checkpoints.find((checkpoint) => checkpoint.id === checkpointId) : undefined;
  const read = useRead<StudioCheckpointState>(checkpointId === undefined || known !== undefined ? undefined : JSON.stringify(["checkpoint", selection.runId, checkpointId]),
    (api) => api.checkpoint(selection.runId, checkpointId!));
  const detail: Read<StudioCheckpoint> = known !== undefined ? { kind: "ready", value: known }
    : read.kind === "ready" ? { kind: "ready", value: read.value.checkpoint } : read;
  const names = useMemo(() => checkpointNames(checkpoints, view), [checkpoints, view]);
  const listed = shown || (listing.kind !== "loading" && selection.runId !== "");
  return { checkpoints, checkpointId, detail, names, listed };
}

const pairKey = (pair: CheckpointPair) => JSON.stringify([pair.left.runId, pair.left.checkpointId, pair.right.runId, pair.right.checkpointId]);
function linkedPair(): CheckpointPair | undefined {
  if (typeof window === "undefined") return undefined;
  const route = parseRoute(window.location.hash);
  // A link that names the left side alone (Compare checkpoints across runs' Same chat only) is not a pair here.
  const compare = isGraphRoute(route) ? route.compare : undefined;
  return compare?.right === undefined ? undefined : { left: compare.left, right: compare.right };
}

/**
 * From 1280 px the drawer takes the story's place, as wide as the story, so the map and its Map | Timing | History tabs
 * stay in sight beside it, and follows the window's width. Narrower it is the drawer at the right.
 */
function useStoryPlace(root: RefObject<HTMLElement>): CSSProperties | undefined {
  const [place, setPlace] = useState<CSSProperties>();
  useEffect(() => {
    const story = root.current?.closest(".workspace-main")?.querySelector<HTMLElement>(":scope > .story-pane");
    if (story == null) return undefined;
    const follow = () => {
      const { left, width } = story.getBoundingClientRect();
      setPlace(innerWidth >= 1280 && width > 0 ? { left, width, right: "auto" } : undefined);
    };
    follow();
    addEventListener("resize", follow);
    return () => removeEventListener("resize", follow);
  }, [root]);
  return place;
}

export function CompareDrawer({ close, runId, run, graph }: DrawerProps): ReactElement {
  const root = useRef<HTMLElement>(null);
  const closeAndUnlink = () => { writeLink(undefined); close(); };
  useModalFocus(root, closeAndUnlink);
  // However the drawer goes away (another run, another drawer), its comparison leaves the address with it.
  useEffect(() => () => writeLink(undefined), []);
  useEffect(() => { (root.current?.querySelector<HTMLSelectElement>("select") ?? root.current?.querySelector<HTMLButtonElement>("button"))?.focus(); }, []);
  const live = run !== undefined && run.runId === runId ? run : undefined;
  // A pair in the address when the drawer opened is shown first; another run given later starts from that run.
  const [opened] = useState(() => ({ runId, pair: linkedPair() }));
  const place = useStoryPlace(root);
  // Steps are named as the map labels them ("Output", not the id "final"), as History names them; by their id in words without the graph.
  const stepName = useMemo(() => {
    const labels = new Map((graph?.nodes ?? []).map((node) => [node.id, nodeName(node)] as const));
    return (id: string) => labels.get(id) ?? humanNode(id);
  }, [graph]);
  return <aside className="drawer checkpoint-diff" style={place} ref={root} role="dialog" aria-modal="true" aria-label={COMPARE_LABEL}>
    <header className="drawer-head"><h2 className="panel-title">{COMPARE_LABEL}</h2>
      <SheetClose label="Close" testId="checkpoint-compare-close" close={closeAndUnlink} /></header>
    <div className="drawer-body"><Comparison key={runId ?? ""} runId={runId ?? ""} live={live} initial={opened.runId === runId || opened.runId === undefined ? opened.pair : undefined} stepName={stepName} /></div>
  </aside>;
}

function Comparison({ runId, live, initial, stepName }: {
  readonly runId: string; readonly live: RunModel | undefined; readonly initial: CheckpointPair | undefined; readonly stepName: (id: string) => string;
}): ReactElement {
  const [from, setFrom] = useState<Selection>(() => initial?.left ?? { runId, checkpointId: undefined });
  const [to, setTo] = useState<Selection>(() => initial?.right ?? { runId, checkpointId: undefined });
  const [sameThread, setSameThread] = useState(false);
  const fromSide = useSide(from, "from", live), toSide = useSide(to, "to", live);
  const runs = useRead<readonly StudioRunListItem[]>("runs", async (api) => (await api.listRuns({ limit: 100 })).runs);
  const runItems = runs.kind === "ready" ? runs.value : [];
  const places = useBranchNames(runItems.map((item) => item.threadId ?? ""));
  const entries = useEntryNames();
  const fromThread = runItems.find((item) => item.id === from.runId)?.threadId ?? null;
  const toRuns = sameThread ? runItems.filter((item) => item.id === from.runId || (fromThread !== null && item.threadId === fromThread)) : runItems;
  // The pair shown goes in the address (a link reopens it); a pair written there from elsewhere (a step, thread history) is taken up.
  const written = useRef<string | undefined>(initial === undefined ? undefined : pairKey(initial));
  useEffect(() => {
    if (fromSide.checkpointId === undefined || toSide.checkpointId === undefined) return;
    const pair = { left: { runId: from.runId, checkpointId: fromSide.checkpointId }, right: { runId: to.runId, checkpointId: toSide.checkpointId } };
    if (pairKey(pair) === written.current) return;
    written.current = pairKey(pair);
    writeLink(pair);
  }, [from.runId, fromSide.checkpointId, to.runId, toSide.checkpointId]);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return undefined;
    const follow = () => {
      const pair = linkedPair();
      if (pair === undefined || pairKey(pair) === written.current) return;
      written.current = pairKey(pair);
      setFrom(pair.left); setTo(pair.right);
    };
    window.addEventListener("popstate", follow);
    return () => window.removeEventListener("popstate", follow);
  }, []);
  const swap = () => {
    setFrom({ runId: to.runId, checkpointId: toSide.checkpointId });
    setTo({ runId: from.runId, checkpointId: fromSide.checkpointId });
  };
  // Each run's whole name, for the From and To lines of a comparison of two runs: they wrap where a select cuts a name short.
  const labels = runLabels(runItems, places, entries);
  const oneOnly = from.runId === to.runId && fromSide.listed && fromSide.checkpoints.length < 2;
  return <>
    <label className="checkpoint-compare-mode"><input type="checkbox" data-testid="compare-same-thread" checked={sameThread}
      onChange={(event) => setSameThread(event.target.checked)} /> Same chat only</label>
    <div className="checkpoint-diff-pickers">
      <Picker end="from" selection={from} checkpointId={fromSide.checkpointId} runs={runItems} select={setFrom} checkpoints={fromSide.checkpoints} names={fromSide.names} places={places} entries={entries} />
      <Picker end="to" selection={to} checkpointId={toSide.checkpointId} runs={toRuns} select={setTo} checkpoints={toSide.checkpoints} names={toSide.names} places={places} entries={entries} />
    </div>
    {oneOnly && <p className="muted" data-testid="compare-one-checkpoint">{fromSide.checkpoints.length === 0 ? "This run has no checkpoints." : "This run saved one point."} Pick another run to compare with.</p>}
    <Ends picked={fromSide.checkpointId !== undefined && toSide.checkpointId !== undefined} from={fromSide.detail} to={toSide.detail} fromNames={fromSide.names} toNames={toSide.names}
      runNames={from.runId === to.runId ? undefined : { from: labels.get(from.runId), to: labels.get(to.runId) }}
      swap={fromSide.checkpointId !== undefined && toSide.checkpointId !== undefined ? swap : undefined} stepName={stepName} />
  </>;
}

const END_WORDS = { from: "From", to: "To" } as const;

function Picker({ end, selection, checkpointId, runs, select, checkpoints, names, places, entries }: {
  readonly end: End; readonly selection: Selection; readonly checkpointId: string | undefined; readonly runs: readonly StudioRunListItem[];
  readonly select: (selection: Selection) => void; readonly checkpoints: readonly StudioCheckpoint[]; readonly names: ReadonlyMap<string, string>;
  readonly places: ReadonlyMap<string, BranchPlace>;
  readonly entries: ReadonlyMap<string, string>;
}): ReactElement {
  const word = END_WORDS[end];
  // A run named by a link or by the page stays pickable even when the list does not carry it.
  const ids = runs.some((item) => item.id === selection.runId) || selection.runId === "" ? runs.map((item) => item.id) : [selection.runId, ...runs.map((item) => item.id)];
  // Runs read by entry, time and status (runLabels tells apart two that read alike); the id stays in the title. The end
  // is said once, by the legend: its pickers read "Run" and "Saved point" (their names keep "From run", "To saved point").
  const labels = runLabels(runs, places, entries);
  const shown = (id: string) => labels.get(id) ?? "This run";
  return <fieldset className="checkpoint-diff-end">
    <legend>{word}</legend>
    <label>Run<select className="select" data-testid={`compare-${end}-run`} aria-label={`${word} run`} title={shown(selection.runId)} value={selection.runId}
      onChange={(event) => select({ runId: event.target.value, checkpointId: undefined })}>
      {ids.map((id) => <option key={id} value={id} title={id}>{shown(id)}</option>)}
    </select></label>
    <label>Saved point<select className="select" data-testid={`compare-${end}-checkpoint`} aria-label={`${word} saved point`} value={checkpointId ?? ""}
      onChange={(event) => select({ runId: selection.runId, checkpointId: event.target.value })}>
      {checkpointId === undefined && <option value="">No checkpoint</option>}
      {checkpointId !== undefined && !checkpoints.some((checkpoint) => checkpoint.id === checkpointId) &&
        <option value={checkpointId}>A linked checkpoint</option>}
      {checkpoints.map((checkpoint) => <option key={checkpoint.id} value={checkpoint.id} title={savedTitle(checkpoint.createdAt)}>{names.get(checkpoint.id) ?? "Checkpoint"} · {savedWords(checkpoint.createdAt)}</option>)}
    </select></label>
  </fieldset>;
}

const missingWords = { gone: "This saved point is gone.", unreadable: "This saved point could not be read." } as const;

function Ends({ picked, from, to, fromNames, toNames, runNames, swap, stepName }: {
  readonly picked: boolean; readonly from: Read<StudioCheckpoint>; readonly to: Read<StudioCheckpoint>;
  /** Each end's run by its whole name, when the two ends are of two runs. */
  readonly runNames: { readonly from: string | undefined; readonly to: string | undefined } | undefined;
  readonly fromNames: ReadonlyMap<string, string>; readonly toNames: ReadonlyMap<string, string>; readonly swap: (() => void) | undefined;
  readonly stepName: (id: string) => string;
}): ReactElement {
  const ready = from.kind === "ready" && to.kind === "ready" ? { from: from.value, to: to.value } : undefined;
  const newer = ready === undefined ? undefined : newerSide(ready.from, ready.to);
  const end = (side: End, checkpoint: StudioCheckpoint) => ({
    label: <>{[runNames?.[side], (side === "from" ? fromNames : toNames).get(checkpoint.id) ?? "Saved step"]
      .filter((part): part is string => part !== undefined && part !== "").join(" · ")} · <SavedTime iso={checkpoint.createdAt} /></>,
    attrs: { "data-checkpoint": checkpoint.id, title: savedTitle(checkpoint.createdAt) } as const
  });
  return <section aria-label="Comparison" aria-live="polite">
    {(["from", "to"] as const).map((side) => {
      const read = side === "from" ? from : to;
      if (read.kind === "gone" || read.kind === "unreadable") return <p key={side} role="status" className="muted" data-testid={`compare-${side}-missing`}>
        {END_WORDS[side]}: {missingWords[read.kind]}</p>;
      return null;
    })}
    {picked && ready === undefined && from.kind !== "gone" && from.kind !== "unreadable" && to.kind !== "gone" && to.kind !== "unreadable" &&
      <p role="status" className="muted">Reading the checkpoints…</p>}
    {ready !== undefined && <ComparePanel key={JSON.stringify([ready.from.id, ready.to.id])} from={end("from", ready.from)} to={end("to", ready.to)}
      before={ready.from.state} after={ready.to.state} testPrefix="checkpoint-compare" words="checkpoint" onSwap={swap} stepName={stepName} />}
    {newer !== undefined && <p className="muted" data-testid="compare-newer">{newer === "same" ? "Both were saved at the same time." : `${END_WORDS[newer === "left" ? "from" : "to"]} is the newer one.`}</p>}
  </section>;
}
