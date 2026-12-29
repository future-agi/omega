// The runs list, two ways: the Runs sheet (opened from an agent page's ⋯ menu, app/registry.ts, or as a scoped drill from
// Monitor) and the Runs page (#/runs, RunsScreen), whose filters live in the URL. Every run of the project, stateless ones
// too, newest first, filtered by status and by tracing project (one project, no project, or a deleted project), behind "More
// filters" by when they started, agent, model and feedback, and paged with the server's nextOffset. The server filters by all of
// them but two: "no project" and "deleted project" are picked out of the pages read, and the count says how many runs were looked at. A row opens its run (its record on an agent page, its
// conversation on the Runs page); its ⋯ menu holds the row's actions (Compare saved points, Compare with the run a fork came
// from, Delete run on a finished run after an inline confirmation); two picked runs compare with each other, and the picked
// ones that are still going stop together (StopRuns.tsx). Deleting is
// offered only on a connected, wider page whose store deletes runs, one run at a time, and never while a page is loading (a
// delete shifts the server's offsets).

import { createElement, lazy, Suspense, useEffect, useMemo, useRef, useState, type Attributes, type ComponentType, type FocusEvent, type KeyboardEvent, type ReactElement, type RefObject } from "react"; import { lazyPart } from "../app/lazy-part.js";
import type { StudioCheckpoint, StudioClient, StudioHistoryPage, StudioRunListItem, StudioRunListPage, StudioRunTotals, StudioTracingProject } from "@omega/studio-protocol/client";
import type { DrawerProps } from "../app/registry.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { onSharedLink, refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { relativeTime, runOrigin, runRole } from "../annotation-queues/run-words.js";
import { originTitle, runFallbackTitle, useRunRowTitles } from "./run-title.js";
import { useQueuedRuns } from "../annotation-queues/queued-runs.js";
import { AddToQueue } from "../annotation-queues/AddToQueue.js";
import { unfinishedWords } from "../annotation-queues/queue-words.js";
import { ADD_TO_QUEUE_LABEL } from "../annotation-queues/AddToQueueRowItem.js";
import { openStudioDrawer } from "../interrupts/drawer-events.js";
import { MemoryStays } from "../memory/MemoryStays.js";
import { readAllProjects } from "../projects/read-projects.js";
import { deletedProjectOf } from "../projects/was-in.js";
import { runHref, runPageHref } from "../projects/project-words.js";
import { historyRowAction, openRunHistory } from "./history-row-action.js";
import type { Navigate } from "../router/useRoute.js";
import { isGraphRoute, parseRoute, routeHash, RUN_ERRORS, runsFilterOf, runsRouteOf, type CheckpointPair, type RunsFilter } from "../router/routes.js";
import { writeLink } from "../compare/write-link.js";
import { runAssistantWords } from "../presets/assistant-words.js";
import { useEntryNames, useRunAssistants } from "../presets/run-assistants.js";
import { monitorGroupLabel } from "../monitor/monitor-model.js";
import { formatDuration } from "../state/lifecycle.js";
import type { BranchPlace } from "../fork/useBranchNames.js";
import { ChatSessionRow, isStudioChatSessionRun, listRunsOnly, listRunsWithChatSessions, studioRuns } from "./chat-session-rows.js";
import { DELETED_PROJECT, NO_PROJECT, RUNS_LOADING, RunsFilters, RunsFrame, RunsLine, runsHeading, statusWords } from "./runs-frame.js";
import { RunsFiltersInUse, runsFilterChips, runsListQuery } from "./runs-filters.js";
import { RunsMoreFilters } from "./runs-more-menu.js";
import { DeleteRuns } from "./DeleteRuns.js";
import { RetentionNote } from "./RetentionNote.js";
import { isGoing, StopRuns } from "./StopRuns.js";
import { awaited } from "../run/reader-words.js";
import { useFollowedRuns } from "./use-followed-runs.js";
import "../presets/presets.css";
import "./runs.css";

const PAGE_SIZE = 50;
export { NO_PROJECT, DELETED_PROJECT };
const FILTERS = [
  ["", "All"], ["running", "Running"], ["waiting", "Waiting"], ["succeeded", "Succeeded"], ["failed", "Failed"], ["cancelled", "Cancelled"]
] as const;
const DRILL_FILTERS = [...FILTERS, ["queued", "Queued"], ["paused", "Paused"], ["interrupted", "Interrupted"], [RUN_ERRORS, "Failed or interrupted"]] as const;
/** The statuses the server deletes (routes/runs.ts deleteRun); any other run is still going. */
const FINISHED = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const words = (error: unknown) => error instanceof Error ? error.message : String(error);
/** Scrolls an element into view, clear of a pinned header (its scroll margins, runs.css), and moves focus to it. */
function bringIn(element: HTMLElement | null): void {
  element?.scrollIntoView?.({ block: "nearest" });
  element?.focus({ preventScroll: true });
}
export const shortRunId = (id: string) => id.slice(-8);
// Each run's one name, read and worked out in a chunk of its own (RunBranchNames.tsx): the sheet is on the first load.
const RunBranchNames = lazyPart("The branches' names", async () => (await import("./RunBranchNames.js")).default);
const NO_PLACES: ReadonlyMap<string, BranchPlace> = new Map();
/** A finished run's own time and a person's time, in ms; null when its totals do not read. */
type RunTime = readonly [run: number, wait: number] | null;
const ORIGIN_WORDS = { fork: "Fork of", replay: "Replay of", copy: "Copy of" } as const;
const ORIGIN_ICONS = { fork: "⑂", replay: "↻", copy: "⧉" } as const;

/**
 * The run's one name beside an icon, as its conversation says it (fork-name.ts branchName): "⑂ Branch 2 · Fork: title changed at
 * Draft", "● Branch 1 · Original", "● Original". Until its thread is read, "⑂ Fork of <its parent's title>"; a copy stays
 * "⧉ Copy of <its parent's title>". Nothing until the run's record is read. An original says "Original" only beside a fork of
 * it (its turn has branches, or a listed run came from it): a run with no branches has nothing to be told apart from.
 */
function RunOriginMark({ runId, titles, place, forked }: {
  readonly runId: string; readonly titles: ReadonlyMap<string, string>; readonly place: BranchPlace | undefined; readonly forked: boolean;
}): ReactElement | null {
  const origin = runOrigin(runId);
  if (origin === undefined) return null;
  if (origin === null && (place === undefined ? !forked : place.branches <= 1 && !forked)) return null;
  const words = place !== undefined && origin?.relation !== "copy" ? place.name
    : origin === null ? "Original" : `${ORIGIN_WORDS[origin.relation]} ${titles.get(origin.parentRunId) ?? `run ${shortRunId(origin.parentRunId)}`}`;
  return <span className="quiet preset-row-detail runs-origin" data-testid="runs-row-origin" data-origin={origin === null ? "original" : origin.relation}>
    <span className="runs-origin-icon" aria-hidden="true">{origin === null ? "●" : ORIGIN_ICONS[origin.relation]}</span>{words}
  </span>;
}

/** A run's saved points, oldest first, read page by page to its first (at most 20 pages); empty when they cannot be read. */
async function savedPoints(api: StudioClient, runId: string): Promise<readonly StudioCheckpoint[]> {
  const items: StudioHistoryPage["items"][number][] = [];
  let before: string | undefined;
  for (let reads = 0; reads < 20; reads += 1) {
    const page = await api.checkpoints(runId, before === undefined ? { limit: 100 } : { limit: 100, before }).catch(() => undefined);
    if (page === undefined) break;
    if (Object.hasOwn(page, "items") && Array.isArray(page.items)) items.push(...page.items);
    const next = Object.hasOwn(page, "before") ? page.before : null;
    if (typeof next !== "string" || next === before) break;
    before = next;
  }
  return items.filter((item) => Object.hasOwn(item, "checkpoint")).map((item) => item.checkpoint)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.superstep - b.superstep);
}

/**
 * The two saved points Compare opens on: a run's first and latest, or each run's latest when the two runs differ (a fork
 * and the run it came from: where each ended). Undefined when a run has none to show.
 */
async function comparePair(api: StudioClient, fromRunId: string, toRunId: string): Promise<CheckpointPair | undefined> {
  const from = await savedPoints(api, fromRunId);
  const to = fromRunId === toRunId ? from : await savedPoints(api, toRunId);
  const left = fromRunId === toRunId ? from[0] : from.at(-1), right = to.at(-1);
  return left === undefined || right === undefined ? undefined : { left: { runId: fromRunId, checkpointId: left.id }, right: { runId: toRunId, checkpointId: right.id } };
}

/**
 * A finished run's time: with the server's totals the time it worked (read in RunsList), and nothing while they are
 * read, so a fork's time does not first read with its pause in it; without them, or when they do not read, start to end.
 */
function durationOf(run: StudioRunListItem, time?: RunTime, timed = false): string {
  if (!FINISHED.has(run.status) || (timed && time === undefined)) return "";
  const ms = time != null ? Math.round(time[0]) : Date.parse(run.updatedAt) - Date.parse(run.createdAt);
  return Number.isFinite(ms) && ms >= 0 ? formatDuration(ms) : "";
}

// The run record over a Monitor drill: the drawer's own chunk, loaded on first use (the page's menu loads it through
// receipts/audit-menu.ts, which this sheet does not import, so the page's first load carries no extra shared chunk).
/** app/lazy-chunk.ts's loader, kept here: the import starts when this module loads, and a chunk that does not load shows nothing. */
function chunkOf<P extends object>(load: () => Promise<ComponentType<P>>): (props: P) => ReactElement {
  let loaded: ComponentType<P> | undefined;
  const nothing = (): ReactElement | null => null;
  const loading = load().then((component) => { loaded = component; return { default: component }; }, () => ({ default: nothing as ComponentType<P> }));
  const Lazy = lazy(() => loading) as unknown as ComponentType<P>;
  return function ChunkComponent(props: P): ReactElement {
    const [atMount] = useState(() => loaded);
    const attributes = props as P & Attributes;
    return atMount !== undefined ? createElement(atMount, attributes) : createElement(Suspense, { fallback: null }, createElement(Lazy, attributes));
  };
}
const AuditDrawer = chunkOf<DrawerProps>(() => import("../receipts/AuditDrawer.js").then((module) => module.AuditDrawer));

export type RunsDrill = ({ readonly by: "entry" | "model" | "status"; readonly key: string } | { readonly by?: undefined }) & {
  readonly errorsOnly: boolean;
  /** ISO instants for the inclusive start and exclusive end of the report. */
  readonly since: string;
  readonly until: string;
  readonly zone?: string | undefined;
};

/** One item of a run row's ⋯ menu. */
export interface RunRowAction {
  readonly id: string;
  readonly label: string;
  readonly testId: string;
  readonly select: () => void;
  /** Why the item is off: it stays in the menu, greyed, with this reason on its own line under it, and choosing it does nothing. */
  readonly refused?: string;
}

type ListProps = {
  readonly readOnly?: boolean;
  /** Opens a run when the list is shown outside an entry's page (Home, a project's page); an entry's page opens the run record. */
  readonly openRun?: (run: StudioRunListItem) => void;
  /** More items for a row's ⋯ menu, after the list's own. */
  readonly rowActions?: (run: StudioRunListItem) => readonly RunRowAction[];
};

export type RunsSheetProps = Pick<DrawerProps, "close"> & ListProps & {
  /** The tracing project (its id, or NO_PROJECT / DELETED_PROJECT) the list starts filtered to; the person clears it with the chip. */
  readonly project?: string;
  /** Scoped drill opened from Monitor. */
  readonly drill?: RunsDrill;
};
type SheetProps = RunsSheetProps;

/** The Runs sheet, over an agent's page or as a Monitor drill. */
export function RunsSheet(props: SheetProps): ReactElement {
  if (props.drill !== undefined) return <RunsDrillSheet close={props.close} readOnly={props.readOnly} drill={props.drill} />;
  return <RunsProjectSheet {...props} />;
}

function RunsProjectSheet(props: SheetProps): ReactElement {
  const [filter, setFilter] = useState(() => runsFilterOf({ project: Object.hasOwn(props, "project") && props.project !== undefined ? props.project : "" }));
  return <RunsList {...props} mode="sheet" filter={filter} onFilter={setFilter} />;
}

type ScreenProps = Pick<ListProps, "readOnly" | "rowActions"> & Partial<RunsFilter> & {
  readonly navigate: Navigate;
};

/** The Runs page (#/runs?project=&status=&entry=): the filters are the URL's, so a link, a reload and Back show the same list. */
export function RunsScreen(props: ScreenProps): ReactElement {
  const { navigate } = props;
  const pageRef = useRef<HTMLElement>(null);
  const close = () => undefined;
  // Unlike the sheet frame, the page neither traps focus nor returns it to its launcher on unmount.
  useModalFocus(pageRef, close, false);
  return <RunsList {...props} mode="page" filter={runsFilterOf(props)} close={close} pageRef={pageRef}
    openRun={(run) => { location.hash = runPageHref(run); }}
    onFilter={(next) => navigate(runsRouteOf(next))} />;
}

function RunsList(props: Pick<DrawerProps, "close"> & ListProps & { readonly filter: RunsFilter; readonly mode: "sheet" | "page"; readonly pageRef?: RefObject<HTMLElement>; readonly onFilter: (next: RunsFilter) => void }): ReactElement {
  const { close, mode, filter, onFilter } = props;
  const { status, project: projectId } = filter, filterKey = JSON.stringify(filter);
  const page = mode === "page";
  const readOnly = Object.hasOwn(props, "readOnly") && props.readOnly === true;
  const { connection, epoch, gate } = useConnection();
  const ready = gate.kind === "ready";
  const writable = !readOnly && ready && connection.info?.store.deletesRuns !== false;
  // Delete run is off, with the reason, for a caller the server's list refuses deleting runs.
  const deleteRefused = refusedReason(connection.info, "runs:delete");
  // Add to review queue (the row item, and the checkboxes that pick runs for it) is off the same way when the list refuses adding runs to queues.
  const addRefused = refusedReason(connection.info, "queues:add");
  // The checkboxes also pick runs to stop. The list has no word for stopping: a caller who may run agents is not kept from asking the server.
  const pickRefused = refusedReason(connection.info, "run") === null ? null : addRefused;
  /** Runs with no project and runs of a deleted project are picked out of the pages the server sends; any other filter is the server's. */
  const picking = projectId === NO_PROJECT || projectId === DELETED_PROJECT;
  /** The caller's tracing projects, for the filter and the names on rows; absent when they cannot be read (the rows then show no project). */
  const [projects, setProjects] = useState<readonly StudioTracingProject[]>([]);
  const [projectsRead, setProjectsRead] = useState(false);
  const [listed, setRows] = useState<readonly StudioRunListItem[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  /** The run whose actions menu is open. */
  const [menuFor, setMenuFor] = useState<string>();
  /** The run being deleted now; one at a time. */
  const [deleting, setDeleting] = useState<string>();
  const [deleteProblem, setDeleteProblem] = useState<string>();
  const [notice, setNotice] = useState<string>();
  /** The queue the last add went into, for the notice's Start reviewing link. */
  const [noticeQueue, setNoticeQueue] = useState<string>();
  /** Counts the times something asked to bring the toolbar (a row's Add to review queue) or the notice (an add) into view and focus. */
  const [toolbarAsked, setToolbarAsked] = useState(0);
  const [noticeAsked, setNoticeAsked] = useState(0);
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [stoppingMany, setStoppingMany] = useState(false);
  // Each read is numbered: a page that answers after the filter changed is dropped.
  const reads = useRef(0);
  /** What the list was read with: Load more goes on in the same list, also when "last hour" has moved since. */
  const query = useRef(runsListQuery(filter, 0));
  const looked = useRef(query.current), listBox = useRef<HTMLUListElement>(null);
  // The list follows the project while it is open: how each run stands, and the runs that are new.
  const { rows, news, showNews, changed: listChanged } = useFollowedRuns({
    listed, idle: ready && !loading, byStatus: status !== "", whole: nextOffset === null && Object.values(filter).every((value) => value === ""),
    held: menuFor !== undefined || confirming !== undefined || deleting !== undefined || stoppingMany, atTop: () => (listBox.current?.getBoundingClientRect?.().top ?? 0) >= 0,
    look: () => {
      looked.current = runsListQuery(filter, Date.now());
      return connection.call((api) => (onSharedLink(connection.info) ? listRunsOnly : listRunsWithChatSessions)(api, { ...looked.current, limit: Math.min(1000, Math.max(PAGE_SIZE, listed.length)), offset: 0 }));
    },
    show: (page) => { query.current = looked.current; takePage(page, false); }
  });
  // The saved omega chat sessions in the list (chat-session-rows.tsx) have no title, assistant, totals or branch to read.
  const runRows = studioRuns(rows);
  const titles = useRunRowTitles(runRows, true);
  const assistants = useRunAssistants(runRows), entryNames = useEntryNames();
  const [places, setPlaces] = useState(NO_PLACES);
  const [times, setTimes] = useState<ReadonlyMap<string, RunTime>>(() => new Map());
  const timed = connection.info?.capabilities?.includes("run-totals") === true;
  // Each finished run's time (GET /studio/v1/runs/{runId}/totals), read once, one at a time: the time it worked, idle time
  // under 0.1 s counted in (story/run-line.ts workedMs); the time it sat paused before Continue, or waited for an answer,
  // is a person's time and said apart.
  const asked = useRef(new Set<string>());
  const toTime = timed ? runRows.filter((run) => FINISHED.has(run.status)).map((run) => run.id).join(" ") : "";
  useEffect(() => {
    let live = true;
    void (async () => {
      for (const id of toTime.split(" ")) {
        if (id === "" || asked.current.has(id)) continue;
        const time = await connection.call((api) => api.send<StudioRunTotals>("GET", `/studio/v1/runs/${encodeURIComponent(id)}/totals`)).then(
          (totals): RunTime => [totals.agentMs + (totals.idleMs < 100 ? totals.idleMs : 0), totals.humanWaitMs], () => null);
        if (!live) return;
        asked.current.add(id);
        setTimes((now) => new Map(now).set(id, time));
      }
    })();
    return () => { live = false; };
  }, [connection, epoch, toTime]);
  const { queued, failed: queueCheckFailed, refresh: refreshQueued } = useQueuedRuns();
  const toolbar = useRef<HTMLParagraphElement>(null), noticeLine = useRef<HTMLParagraphElement>(null);
  const heading = useRef<HTMLHeadingElement>(null), keep = useRef<HTMLButtonElement>(null), active = useRef(true);
  const [moreOpen, setMoreOpen] = useState(false);
  /** Counts Clear all filters: the fields begin anew with it, also without what was typed and not taken yet. */
  const [cleared, setCleared] = useState(0);
  const moreButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  // The confirmation takes the focus of the Delete run link it replaces.
  useEffect(() => { if (confirming !== undefined) keep.current?.focus(); }, [confirming]);
  // A row's Add to review queue opens the toolbar above the list, out of view on a long page: bring it to the person.
  useEffect(() => { if (toolbarAsked > 0) bringIn(toolbar.current); }, [toolbarAsked]);
  // After an add the toolbar goes away with its button; focus moves to the words saying what was added.
  useEffect(() => { if (noticeAsked > 0) bringIn(noticeLine.current); }, [noticeAsked]);

  const takePage = (page: StudioRunListPage, append: boolean) => {
    const runs = Object.hasOwn(page, "runs") && Array.isArray(page.runs) ? page.runs : [];
    setRows((shown) => append ? [...shown, ...runs.filter((run) => !shown.some((row) => row.id === run.id))] : runs);
    setNextOffset(Object.hasOwn(page, "nextOffset") && typeof page.nextOffset === "number" ? page.nextOffset : null);
    setTotal(Object.hasOwn(page, "total") && typeof page.total === "number" ? page.total : runs.length);
  };
  const read = (offset: number, append: boolean, limit = PAGE_SIZE) => {
    const id = ++reads.current;
    listChanged(!append);
    if (!append) query.current = runsListQuery(filter, Date.now());
    setLoading(true); setProblem(undefined);
    connection.call((api) => (onSharedLink(connection.info) ? listRunsOnly : listRunsWithChatSessions)(api, { ...query.current, limit, offset })).then(
      (page: StudioRunListPage) => {
        if (!active.current || id !== reads.current) return;
        takePage(page, append);
        setLoading(false);
      },
      (error: unknown) => { if (active.current && id === reads.current) { setProblem(words(error)); setLoading(false); } }
    );
  };
  // Stopping runs goes on when the filter changes meanwhile: the list shown then is read again, not the one it was asked from.
  const shownNow = useRef({ read, count: 0, filterKey });
  shownNow.current = { read, count: rows.length, filterKey };
  const stopped = (askedAt: string, result: string, still: readonly string[]) => {
    if (!active.current) return;
    const now = shownNow.current;
    if (now.filterKey === askedAt) setPicked(still);
    say(result); setNoticeAsked((count) => count + 1);
    now.read(0, false, Math.min(1000, Math.max(PAGE_SIZE, now.count)));
  };
  // A new filter (picked here, or from the URL: a link, Back) starts the list again.
  useEffect(() => {
    setPicked([]); setConfirming(undefined); setDeleteProblem(undefined); setMenuFor(undefined); setRows([]); setNextOffset(null); setTotal(0);
    if (ready) read(0, false);
  }, [filterKey, ready, epoch]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!ready) return;
    let live = true;
    connection.call((api) => readAllProjects(api)).then((found) => { if (live) { setProjects(found); setProjectsRead(true); } }, () => { if (live) { setProjects([]); setProjectsRead(false); } });
    return () => { live = false; };
  }, [connection, epoch, ready]);

  const toggle = (runId: string, on: boolean) => setPicked((now) => on ? (now.includes(runId) ? now : [...now, runId]) : now.filter((id) => id !== runId));
  const say = (words: string | undefined, queueId?: string) => { setNotice(words); setNoticeQueue(queueId); };
  /**
   * Opens Compare saved points with From and To set: over the agent's page on the sheet (the pair in the address, the drawer
   * on the To run), and on the Runs page in the To run's conversation, whose link names the pair.
   */
  const compare = (fromRun: StudioRunListItem, toRun: StudioRunListItem) => {
    say(undefined);
    void connection.call((api) => comparePair(api, fromRun.id, toRun.id)).catch(() => undefined).then((pair) => {
      if (!active.current) return;
      if (!page) {
        if (pair !== undefined) writeLink(pair);
        openStudioDrawer("compare-checkpoints", undefined, toRun.id, toRun.threadId ?? null);
        return;
      }
      const href = runHref(toRun), route = href === undefined ? undefined : parseRoute(href);
      if (pair === undefined || route === undefined || !isGraphRoute(route)) { say(fromRun.id === toRun.id ? "This run has no checkpoints to compare." : "These runs have no checkpoints to compare."); return; }
      // The comparison lies over the graph; an agent opens on its Chat otherwise.
      location.hash = routeHash({ ...route, view: route.view ?? "graph", compare: { ...pair, points: true } });
    });
  };
  // Leaving a field takes its text just before the press that left it takes effect: that second change builds on the first.
  const chosen = useRef(filter);
  chosen.current = filter;
  const choose = (change: Partial<RunsFilter>) => { say(undefined); chosen.current = { ...chosen.current, ...change }; onFilter(chosen.current); };
  const chips = runsFilterChips(filter, entryNames);
  const projectName = (id: string | null) => id === null ? undefined : projects.find((item) => item.id === id)?.name;
  /** The project a run was in before it was deleted: the server's deletedProject, or the id of a project the server does not list. */
  const wasInOfRun = (run: StudioRunListItem): string | undefined => deletedProjectOf(run);
  const deletedProject = (run: StudioRunListItem) => wasInOfRun(run) !== undefined || (run.project !== null && projectsRead && projectName(run.project) === undefined);
  const ofProject = (from: readonly StudioRunListItem[]) => projectId === NO_PROJECT ? from.filter((run) => run.project === null && wasInOfRun(run) === undefined)
    : projectId === DELETED_PROJECT ? (projectsRead ? from.filter(deletedProject) : from.filter((run) => wasInOfRun(run) !== undefined))
    : from;
  const shown = ofProject(rows), newRuns = ofProject(news).length;
  // The open menu belongs to its run (menuFor is a run id, rows are keyed by id), never to a row position. Should the list come
  // back from a read in another order, it closes rather than sit over rows that moved under it; a run it named that is gone
  // closes it too.
  const order = shown.map((row) => row.id).join("\n");
  const lastOrder = useRef(order);
  useEffect(() => {
    if (lastOrder.current === order) return;
    const before = lastOrder.current.split("\n");
    lastOrder.current = order;
    setMenuFor((open) => {
      if (open === undefined) return open;
      const now = order.split("\n");
      return now.includes(open) && now.indexOf(open) === before.indexOf(open) ? open : undefined;
    });
  }, [order]);
  const remove = async (runId: string) => {
    if (!writable || deleting !== undefined || loading) return;
    // The list this delete was asked from; a read started since (another filter, a reconnect) brings its own counts.
    const list = reads.current;
    setDeleting(runId); setDeleteProblem(undefined);
    try {
      await connection.call((api) => api.deleteRun(runId));
      if (!active.current) return;
      setRows((shown) => shown.filter((row) => row.id !== runId)); listChanged(false);
      setPicked((ids) => ids.includes(runId) ? ids.filter((id) => id !== runId) : ids);
      setConfirming((open) => open === runId ? undefined : open);
      if (list !== reads.current) return;
      // Removing the run shifts the next page one place earlier.
      setNextOffset((offset) => offset === null ? null : Math.max(0, offset - 1));
      setTotal((count) => Math.max(0, count - 1));
      say(`Deleted run ${shortRunId(runId)}`);
      heading.current?.focus();
    } catch (error) {
      if (active.current && list === reads.current) setDeleteProblem(refusedOnAttempt(error, "runs:delete", connection.info) ?? `Couldn't delete the run: ${words(error)}`);
    } finally {
      if (active.current) setDeleting(undefined);
    }
  };

  const filterName = statusWords(status).toLowerCase();
  /** A project id (from a link) that is not among the projects read: deleted, mistyped, or not one this person can see. */
  const unknownProject = projectId !== "" && !picking && projectsRead && projectName(projectId) === undefined;
  const chosenName = projectName(projectId);
  const headingWords = runsHeading(projectId, chosenName, unknownProject);
  const emptyWords = chips.length > 0 ? (!picking || nextOffset === null ? "No runs match these filters." : undefined)
    : picking ? (nextOffset === null ? `No ${filterName === "" ? "" : `${filterName} `}runs ${projectId === NO_PROJECT ? "without a project" : "from a deleted project"}.` : undefined)
    : status === "" && projectId === "" ? "No runs yet." : projectId === "" ? `No ${filterName} runs.` : status === "" ? "No runs in this project." : `No ${filterName} runs in this project.`;
  const countWords = picking
    ? (nextOffset === null ? (shown.length > 0 ? `Showing ${shown.length} of ${shown.length}` : undefined)
      : `${shown.length} found in the newest ${rows.length} of ${total} runs. Load more to look through the rest.`)
    : rows.length > 0 ? `Showing ${rows.length} of ${total}` : undefined;
  // Every listed run can be picked at once, so that a filter picks many ("Running", then all of them).
  const pickable = studioRuns(shown).map((run) => run.id), allPicked = pickable.every((id) => picked.includes(id));
  const going = shown.filter((run) => picked.includes(run.id) && isGoing(run));
  const ended = studioRuns(shown).filter((run) => picked.includes(run.id) && !isGoing(run));
  // A run's number, counted from the oldest run: only while the list is the server's whole, unfiltered count, so a run
  // keeps one number (a filter would count it again from its own list).
  // A list that holds saved omega chat sessions counts them in its total, so its runs are not numbered from it.
  const numbered = !picking && status === "" && projectId === "" && chips.length === 0 && runRows.length === rows.length;
  const rowIndex = numbered ? new Map(rows.map((run, index) => [run.id, index])) : undefined;
  const numberOf = (runId: string): number | undefined => {
    const index = rowIndex?.get(runId);
    return index === undefined ? undefined : Math.max(1, total - index);
  };
  // A fork, replay or copy names the run it came from after its own title, so it reads apart from that run: "alpha (fork of Run 1)".
  const parentName = (parentRunId: string): string => {
    const parent = numberOf(parentRunId);
    return parent === undefined ? `run ${shortRunId(parentRunId)}` : `Run ${parent}`;
  };
  const rowTitle = (runId: string): string => {
    const title = titles.get(runId) ?? runFallbackTitle(runId), origin = runOrigin(runId);
    if (origin == null) return title;
    return originTitle(title, origin.relation, parentName(origin.parentRunId));
  };
  // The runs a listed fork, replay or copy came from: each says "Original" beside it.
  const parents = new Set(rows.map((run) => runOrigin(run.id)?.parentRunId).filter((id): id is string => id !== undefined));
  const content = <>
    {runRows.length > 0 && <Suspense fallback={null}><RunBranchNames report={setPlaces} refresh={runRows.map((run) => run.id).join("\n")}
      threadIds={runRows.map((run) => run.threadId ?? "")} /></Suspense>}
    <RunsFilters status={status} project={projectId} projects={projects} projectName={chosenName} missing={unknownProject} choose={choose}
      more={moreOpen} onMore={() => setMoreOpen((open) => !open)} moreRef={moreButton} />
    {moreOpen && <RunsMoreFilters key={cleared} filter={filter} choose={choose} />}
    {/* The button of a chip goes away with it, so focus moves to the way back to the filters. */}
    <RunsFiltersInUse chips={chips} choose={(change) => { moreButton.current?.focus(); choose(change); }}
      clear={() => { moreButton.current?.focus(); choose(runsFilterOf({})); setCleared((count) => count + 1); }} />
    {notice !== undefined && <p ref={noticeLine} tabIndex={-1} className="muted runs-notice" role="status" data-testid="runs-notice"><span>{notice}</span>
      {noticeQueue !== undefined && <> <button type="button" className="link-button" data-testid="runs-notice-review" onClick={() => openStudioDrawer("review", noticeQueue)}>Start reviewing</button></>}</p>}
    {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
    {!loading && problem === undefined && shown.length === 0 && emptyWords !== undefined && <p className="muted" data-testid="runs-empty">{emptyWords}</p>}
    {queueCheckFailed && !onSharedLink(connection.info) && <p className="muted" data-testid="runs-queued-failed">Could not check which runs are queued</p>}
    {countWords !== undefined && (rows.length > 0 || !loading) && <div className="runs-count"><p className="quiet" data-testid="runs-count">{countWords}</p>
      {!readOnly && pickRefused === null && pickable.length > 1 && <button type="button" className="link-button" data-testid="runs-select-all"
        onClick={() => setPicked(allPicked ? [] : pickable)}>{allPicked ? "Select none" : `Select all ${pickable.length} shown`}</button>}</div>}
    {/* Two picked runs compare with each other, the older as From: both still in the list. */}
    {!readOnly && picked.length === 2 && picked.every((id) => rows.some((row) => row.id === id)) && <p className="runs-compare-picked"><button type="button" className="button" data-variant="secondary" data-testid="runs-compare-picked"
      onClick={() => {
        const two = picked.map((id) => rows.find((row) => row.id === id)).filter((row): row is StudioRunListItem => row !== undefined)
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        if (two.length === 2) compare(two[0]!, two[1]!);
      }}>Compare the 2 selected runs</button></p>}
    {!readOnly && (going.length > 0 || stoppingMany) && <StopRuns key={filterKey} going={going} onHold={setStoppingMany} done={(result, still) => stopped(filterKey, result, still)} />}
    {writable && ended.length > 0 && <DeleteRuns ended={ended} agentName={(entryId) => entryNames.get(entryId) ?? entryId} refused={deleteRefused} done={(result, still) => stopped(filterKey, result, still)} />}
    {!readOnly && picked.length > 0 && addRefused === null && <div className="runs-toolbar" role="group" aria-label="Add selected runs to a review queue">
      <p ref={toolbar} tabIndex={-1} className="sheet-text runs-toolbar-title" data-testid="runs-add-selected">{`Add ${picked.length} selected to a review queue`}</p>
      {picked.length > 100 && <p className="form-problem">You can add at most 100 runs at once. Select fewer runs.</p>}
      {picked.length <= 100 && <AddToQueue runIds={picked} queued={queued} unfinished={new Set(rows.filter((row) => unfinishedWords(row.status) !== undefined).map((row) => row.id))} onDone={(result, queueId) => { setPicked([]); say(result, queueId); setNoticeAsked((count) => count + 1); refreshQueued(); }} />}
    </div>}
    {/* The checkboxes that pick runs for a review queue are off for a caller who may not add to one: the reason is said once, in words, above them. */}
    {!readOnly && pickRefused !== null && shown.length > 0 && <p className="quiet refused-note runs-select-refused" data-testid="runs-select-refused">{pickRefused}</p>}
    {newRuns > 0 && <p className="runs-news" role="status"><button type="button" className="button" data-variant="secondary" data-testid="runs-news"
      onClick={() => { showNews(); setMenuFor(undefined); bringIn(heading.current); }}>{newRuns === 1 ? "1 new run: show it" : `${newRuns} new runs: show them`}</button></p>}
    <ul ref={listBox} className="runs-list" aria-label="Runs">{shown.map((run) => {
      if (isStudioChatSessionRun(run)) return <ChatSessionRow key={run.id} run={run} />;
      const thread = run.threadId ?? null, agent = (run.entryId == null ? undefined : entryNames.get(run.entryId)) ?? run.entryId ?? run.workflowId, time = times.get(run.id), duration = durationOf(run, time, timed);
      const deletable = writable && !loading && FINISHED.has(run.status) && (deleting === undefined || deleting === run.id);
      const inQueues = queued.get(run.id) ?? [];
      const wasIn = wasInOfRun(run);
      const name = projectName(run.project);
      const goneProject = run.project !== null && projectsRead && name === undefined;
      const origin = runOrigin(run.id);
      const actions: readonly RunRowAction[] = [
        // Compare opens over an agent's page; the Runs page opens it in the run's conversation, from its first saved point to its latest.
        { id: "compare", label: "Compare checkpoints", testId: "runs-compare", select: () => page ? compare(run, run) : openStudioDrawer("compare-checkpoints", undefined, run.id, thread) },
        // A fork, replay or copy compares where it ended with where the run it came from ended.
        ...(origin == null ? [] : [{ id: "compare-origin", label: `Compare with ${parentName(origin.parentRunId)}`, testId: "runs-compare-origin",
          select: () => compare(rows.find((row) => row.id === origin.parentRunId) ?? { ...run, id: origin.parentRunId }, run) }]),
        // A run on a chat opens that chat's checkpoint History in its Graph view (the sheet closes first); a run with no chat has none.
        ...[historyRowAction(run, () => { if (!page) close(); openRunHistory(run); })].filter((item) => item !== undefined),
        // Adds this one run to a queue in place: the same chooser the checkboxes open, on the Runs page and on the sheet alike.
        ...(readOnly ? [] : [{ id: "add-to-queue", label: ADD_TO_QUEUE_LABEL, testId: "run-add-to-queue", ...(addRefused === null ? {} : { refused: addRefused }), select: () => {
          setPicked((now) => now.includes(run.id) ? now : [...now, run.id]); say(undefined); setToolbarAsked((count) => count + 1);
        } }]),
        ...(deletable && confirming !== run.id ? [{ id: "delete", label: "Delete run", testId: "run-delete", ...(deleteRefused === null ? {} : { refused: deleteRefused }), select: () => { setConfirming(run.id); setDeleteProblem(undefined); say(undefined); } }] : []),
        ...(props.rowActions === undefined ? [] : props.rowActions(run))
      ];
      return <li key={run.id} className="runs-item">
        {!readOnly && <label className="runs-select"><input type="checkbox" data-testid="runs-select" aria-label={`Select run ${shortRunId(run.id)}`} disabled={pickRefused !== null} title={pickRefused ?? undefined}
          checked={picked.includes(run.id)} onChange={(event) => toggle(run.id, event.target.checked)} /></label>}
        <button type="button" className="preset-row runs-row" data-testid="runs-row" data-run-id={run.id}
          onClick={() => (props.openRun !== undefined ? props.openRun(run) : openStudioDrawer("audit", undefined, run.id, thread))}>
          <span className="preset-row-name" data-testid="runs-row-title">{rowTitle(run.id)}</span>
          <span className="runs-row-meta">
            <RunOriginMark runId={run.id} titles={titles} place={places.get(run.id)} forked={parents.has(run.id)} />
            <span className="quiet preset-row-detail" data-status={run.status}>{agent} · <time dateTime={run.createdAt} title={run.createdAt.replace("T", " ").replace(/\.\d+Z$/, " UTC")}>{relativeTime(run.createdAt)}</time> · {statusWords(run.status)}{duration === "" ? "" : ` · ${duration}`}{runRole(run.id)}</span>
            {/* The time it sat paused before Continue, or waited for an answer, apart from its own. */}
            {time != null && time[1] > 0 && <span className="quiet preset-row-detail" data-testid="runs-row-wait">{formatDuration(time[1])} waiting for {awaited()}</span>}
            {/* Every run keeps its number, a run of a turn with branches too: its branch (above) says where it stands in its conversation. */}
            {numberOf(run.id) !== undefined && <span className="quiet preset-row-detail" data-testid="runs-row-label">Run {numberOf(run.id)}</span>}
            {run.entryId != null && assistants.has(run.id) && <span className="quiet preset-row-detail" data-testid="runs-row-assistant">{runAssistantWords(assistants.get(run.id), run.entryId, entryNames.get(run.entryId))}</span>}
            {wasIn !== undefined && <span className="quiet preset-row-detail" data-testid="runs-row-was-in">Was in {wasIn} (deleted)</span>}
            {name !== undefined && <span className="quiet preset-row-detail" data-testid="runs-row-project">Project {name}</span>}
            {goneProject && <span className="quiet preset-row-detail" data-testid="runs-row-project-gone">Its project was deleted</span>}
            {inQueues.length > 0 && <span className="quiet preset-row-detail runs-queued" data-testid="runs-queued">In {inQueues[0]}{inQueues.length > 1 ? ` +${inQueues.length - 1} more` : ""}</span>}
          </span>
        </button>
        {actions.length > 0 && <div className="runs-actions">
          <button type="button" className="runs-actions-button" data-testid="run-actions" data-run-id={run.id} aria-label="Run actions" aria-haspopup="menu" aria-expanded={menuFor === run.id}
            onClick={() => setMenuFor((open) => open === run.id ? undefined : run.id)}>⋯</button>
          {menuFor === run.id && <RunActionsMenu runId={run.id} actions={actions} close={() => setMenuFor((open) => open === run.id ? undefined : open)} />}
        </div>}
        {deletable && confirming === run.id && <div className="runs-confirm" role="group" aria-label="Confirm delete">
          <p className="sheet-text">Delete this run? Its stored data is deleted; its chat stays. This can't be undone.</p>
              <MemoryStays runIds={[run.id]} />
          {deleteProblem !== undefined && <p className="form-problem" role="alert">{deleteProblem}</p>}
          <div className="sheet-actions">
            {deleting !== run.id && <button type="button" className="button" data-variant="danger" data-testid="run-delete-confirm" onClick={() => { void remove(run.id); }}>Delete run</button>}
            {deleting === run.id && <span className="muted" role="status">Deleting…</span>}
            {deleting !== run.id && <button ref={keep} type="button" className="button" data-variant="secondary" data-testid="run-delete-keep" onClick={() => { setConfirming(undefined); setDeleteProblem(undefined); heading.current?.focus(); }}>Keep it</button>}
          </div></div>}
      </li>;
    })}</ul>
    {loading && problem === undefined && <RunsLine text={RUNS_LOADING} />}
    {!loading && nextOffset !== null && <button type="button" className="button" data-variant="secondary" data-testid="runs-more" onClick={() => read(nextOffset, true)}>Load more</button>}
    {!loading && problem === undefined && <RetentionNote of="runs" rule={rows.length > 0} className="quiet" />}
  </>;
  if (page) {
    return <main ref={props.pageRef} className="home-page projects-page runs-page" data-testid="runs-page">
      <div className="home-column">
        <h1 ref={heading} tabIndex={-1} className="home-title" data-testid="runs-title">{headingWords.title}</h1>
        <p className="projects-about runs-about">{headingWords.description}</p>
        <div className="runs-content">{content}</div>
      </div>
    </main>;
  }
  return <RunsFrame close={close} busy={loading && problem === undefined} headingRef={heading} {...headingWords}>{content}</RunsFrame>;
}

/** Monitor's scoped run drill: window, entry/model/status slice, Monitor's clock, and an inline run record over the list. */
function RunsDrillSheet({ close, readOnly: readOnlyProp, drill }: {
  readonly close: () => void; readonly readOnly?: boolean | undefined; readonly drill: RunsDrill;
}): ReactElement {
  const since = drill.since, end = drill.until;
  const entry = drill.by === "entry" ? drill.key : undefined;
  const model = drill.by === "model" ? drill.key : undefined;
  const presetStatus = drill.by === "status" ? drill.key : drill.errorsOnly ? RUN_ERRORS : "";
  const readOnly = readOnlyProp === true;
  const { connection, epoch, gate } = useConnection();
  const ready = gate.kind === "ready";
  const writable = !readOnly && ready && connection.info?.store.deletesRuns !== false;
  const [pickedStatus, setStatus] = useState<string>();
  const status = pickedStatus ?? presetStatus;
  const [rows, setRows] = useState<readonly StudioRunListItem[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string>();
  const [confirming, setConfirming] = useState<string>();
  const [deleting, setDeleting] = useState<string>();
  const [deleteProblem, setDeleteProblem] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [record, setRecord] = useState<StudioRunListItem | null>(null);
  const closeRecord = () => setRecord(null);
  const recordOpener = useRef<HTMLButtonElement>();
  const root = useRef<HTMLDivElement>(null), heading = useRef<HTMLHeadingElement>(null), keep = useRef<HTMLButtonElement>(null), active = useRef(true);
  const reads = useRef(0);
  useModalFocus(root, record === null ? close : closeRecord);
  useEffect(() => { active.current = true; heading.current?.focus(); return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (record !== null) root.current?.focus();
    else if (recordOpener.current !== undefined) {
      const opener = recordOpener.current;
      recordOpener.current = undefined;
      (opener.isConnected ? opener : heading.current)?.focus({ preventScroll: true });
    }
  }, [record]);
  useEffect(() => { if (confirming !== undefined) keep.current?.focus(); }, [confirming]);

  const read = (filter: string, offset: number, append: boolean) => {
    const id = ++reads.current;
    setLoading(true); setProblem(undefined);
    connection.call((api) => api.listRuns({ ...(filter === "" ? {} : { status: filter }),
      since, until: end, ...(entry === undefined ? {} : { entry }),
      ...(model === undefined ? {} : { model }), limit: PAGE_SIZE, offset })).then(
      (page: StudioRunListPage) => {
        if (!active.current || id !== reads.current) return;
        const runs = Object.hasOwn(page, "runs") && Array.isArray(page.runs) ? page.runs : [];
        setRows((shown) => append ? [...shown, ...runs.filter((run) => !shown.some((row) => row.id === run.id))] : runs);
        setNextOffset(Object.hasOwn(page, "nextOffset") && typeof page.nextOffset === "number" ? page.nextOffset : null);
        setTotal(Object.hasOwn(page, "total") && typeof page.total === "number" ? page.total : runs.length);
        setLoading(false);
      },
      (error: unknown) => { if (active.current && id === reads.current) { setProblem(words(error)); setLoading(false); } }
    );
  };
  useEffect(() => { if (ready) read(status, 0, false); }, [status, entry, model, since, end, ready, epoch]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = (next: string) => { setStatus(next); setConfirming(undefined); setDeleteProblem(undefined); setNotice(undefined); setRows([]); setNextOffset(null); setTotal(0); };
  const remove = async (runId: string) => {
    if (!writable || deleting !== undefined || loading) return;
    const list = reads.current;
    setDeleting(runId); setDeleteProblem(undefined);
    try {
      await connection.call((api) => api.deleteRun(runId));
      if (!active.current) return;
      setRows((shown) => shown.filter((row) => row.id !== runId));
      setConfirming((open) => open === runId ? undefined : open);
      if (list !== reads.current) return;
      setNextOffset((offset) => offset === null ? null : Math.max(0, offset - 1));
      setTotal((count) => Math.max(0, count - 1));
      setNotice(`Deleted run ${shortRunId(runId)}`);
      heading.current?.focus();
    } catch (error) {
      if (active.current && list === reads.current) setDeleteProblem(`Couldn't delete the run: ${words(error)}`);
    } finally {
      if (active.current) setDeleting(undefined);
    }
  };

  const zone = drill.zone ?? "UTC";
  const format = useMemo(() => new Intl.DateTimeFormat("en-US", {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: zone,
    ...(zone === "UTC" ? {} : { timeZoneName: "shortOffset" })
  }).format, [zone]);
  const listLabel = status === RUN_ERRORS ? "Failed or interrupted runs" : status === "" ? "Runs" : `${statusWords(status)} runs`;
  const group = drill.by === "entry" || drill.by === "model" ? ` ${statusWords(drill.by)}: ${monitorGroupLabel(drill.key, drill.by)}.` : "";
  const list = <div className="sheet-backdrop" style={record === null ? undefined : { visibility: "hidden" }} onClick={close}>
    <div ref={record === null ? root : undefined} className="sheet preset-sheet runs-sheet runs-drill" role="dialog" aria-modal="true" aria-labelledby="runs-title" aria-describedby="runs-scope"
      onClick={(event) => event.stopPropagation()}>
      <header className="preset-sheet-head" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", alignItems: "center", rowGap: 6 }}>
        <h2 ref={heading} tabIndex={-1} id="runs-title" className="sheet-title">Runs</h2>
        <button className="button" type="button" data-testid="runs-close" style={{ minHeight: 44 }}
          onClick={close}>Back to Monitor</button>
        <p id="runs-scope" className="sheet-text" style={{ gridColumn: "1 / -1", overflowWrap: "anywhere" }}>
          {`${listLabel} created ${format(Date.parse(drill.since))} – ${format(Date.parse(drill.until))} ${zone}, newest first.${group}`}</p>
      </header>
      <div className="runs-content">
        <label className="runs-filter">Status
          <select className="filter" data-testid="runs-status" value={status} onChange={(event) => choose(event.target.value)}>
            {DRILL_FILTERS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select></label>
        {notice !== undefined && <p className="muted" role="status" data-testid="runs-notice">{notice}</p>}
        {problem !== undefined && <p className="form-problem" role="alert">{problem}</p>}
        {!loading && problem === undefined && rows.length === 0 && <p className="muted">No matching runs.</p>}
        {rows.length > 0 && <p className="quiet">{`Showing ${rows.length} of ${total}`}</p>}
        <ul className="runs-list" aria-label="Runs">{rows.map((run) => {
          const thread = run.threadId ?? null, agent = run.entryId ?? run.workflowId, duration = durationOf(run);
          const started = new Date(run.createdAt), validStart = Number.isFinite(+started);
          const deletable = writable && !loading && FINISHED.has(run.status) && (deleting === undefined || deleting === run.id);
          return <li key={run.id} className="runs-item">
            <button type="button" className="preset-row runs-row" data-testid="runs-row" data-run-id={run.id}
              onClick={(event) => { recordOpener.current = event?.currentTarget; setRecord(run); }}>
              <span className="preset-row-name" title={agent}>{agent}</span>
              <span className="quiet preset-row-detail" data-status={run.status}>{statusWords(run.status)}{duration === "" ? "" : ` · ${duration}`}</span>
              <span className="quiet preset-row-detail">Started <time dateTime={run.createdAt} title={validStart ? started.toISOString() : undefined}>{validStart ? format(started) : run.createdAt}</time></span>
              <span className="quiet preset-row-detail"><span className="runs-row-thread">{thread === null ? "No chat" : `Chat ${thread}`} · </span>Run {shortRunId(run.id)}</span>
              <span className="runs-row-open">Open run record <span aria-hidden="true">›</span></span>
            </button>
            {deletable && confirming !== run.id &&
              <button type="button" className="link-button" data-testid="run-delete" data-run-id={run.id}
                onClick={() => { setConfirming(run.id); setDeleteProblem(undefined); setNotice(undefined); }}>Delete run</button>}
            {deletable && confirming === run.id && <div className="runs-confirm" role="group" aria-label="Confirm delete">
              <p className="sheet-text">Delete this run? Its stored data is deleted; its chat stays. This can't be undone.</p>
              <MemoryStays runIds={[run.id]} />
              {deleteProblem !== undefined && <p className="form-problem" role="alert">{deleteProblem}</p>}
              <div className="sheet-actions">
                {deleting !== run.id && <button type="button" className="button" data-variant="danger" data-testid="run-delete-confirm" onClick={() => { void remove(run.id); }}>Delete run</button>}
                {deleting === run.id && <span className="muted" role="status">Deleting…</span>}
                {deleting !== run.id && <button ref={keep} type="button" className="button" data-variant="secondary" data-testid="run-delete-keep" onClick={() => { setConfirming(undefined); setDeleteProblem(undefined); heading.current?.focus(); }}>Keep it</button>}
              </div></div>}
          </li>;
        })}</ul>
        {loading && problem === undefined && <p className="muted">Loading runs…</p>}
        {!loading && nextOffset !== null && <button type="button" className="button" data-variant="secondary" data-testid="runs-more" onClick={() => read(status, nextOffset, true)}>Load more</button>}
      </div>
    </div>
  </div>;
  return <>{list}
    {record !== null && <div ref={root} className="sheet-backdrop" role="dialog" aria-modal="true" aria-label="Run record" tabIndex={-1}
      onClick={(event) => { if (event.target === event.currentTarget) closeRecord(); }}>
      <AuditDrawer close={closeRecord} entryId={record.entryId ?? record.workflowId} runId={record.id}
        threadId={record.threadId ?? undefined} run={undefined} focus={undefined} />
    </div>}
  </>;
}

/**
 * Swallows the click that ends the press under way (on `pressed`), so a press that closes a menu does nothing else. A press that ends in no click
 * (a scroll, a cancelled touch) leaves the next press, key or click alone: the next pointerdown, pointercancel or keydown takes the
 * guard away, and so does a second passing.
 */
function swallowNextClick(pressed: EventTarget | null): void {
  const done = () => {
    clearTimeout(timer);
    document.removeEventListener("click", swallow, true);
    document.removeEventListener("pointerdown", done, true);
    document.removeEventListener("pointercancel", done, true);
    document.removeEventListener("keydown", done, true);
  };
  // The press's click lands on what it pressed or an element holding it (the common ancestor of where it went down and up).
  const swallow = (event: Event) => {
    if (event.target instanceof Node && pressed instanceof Node && event.target.contains(pressed)) { event.preventDefault(); event.stopPropagation(); }
    done();
  };
  const timer = setTimeout(done, 1000);
  document.addEventListener("click", swallow, true);
  // Added while the press under way bubbles, past the document's capture phase: only a later pointerdown reaches this.
  document.addEventListener("pointerdown", done, true);
  document.addEventListener("pointercancel", done, true);
  document.addEventListener("keydown", done, true);
}

/** A row's Run actions menu. It closes on Esc (focus back to its ⋯), on a press anywhere outside it and its ⋯ (that press does
 * nothing else), when focus leaves it and its ⋯ (Tab), and when an item is chosen; ArrowUp and ArrowDown move between items.
 * Every item carries the run id it acts on, the one whose ⋯ opened it. */
function RunActionsMenu({ runId, actions, close }: { readonly runId: string; readonly actions: readonly RunRowAction[]; readonly close: () => void }): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const closing = useRef(close);
  closing.current = close;
  const dots = () => box.current?.parentElement?.querySelector<HTMLButtonElement>(".runs-actions-button");
  useEffect(() => {
    // Opening it puts focus on its first item, as the conversation menu does, so Esc and the arrows work at once.
    box.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
    // pointerdown covers a mouse, a pen and a tap; the ⋯ itself toggles the menu with its own click.
    // The press that closes it does only that: its own click is swallowed, so it never opens the run (or anything else) under it.
    const away = (event: Event) => { if (!(box.current?.parentElement?.contains(event.target as Node) ?? false)) { swallowNextClick(event.target); closing.current(); } };
    // Esc from the menu or its ⋯; caught on the window, before the Runs sheet's own Esc (useModalFocus, on the document), and
    // stopped there, so it closes only the menu.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !(box.current?.parentElement?.contains(event.target as Node) ?? false)) return;
      event.preventDefault(); event.stopPropagation(); dots()?.focus(); closing.current();
    };
    document.addEventListener("pointerdown", away);
    window.addEventListener("keydown", escape, true);
    return () => { document.removeEventListener("pointerdown", away); window.removeEventListener("keydown", escape, true); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  };
  // Focus leaving the menu for anything but its own ⋯ (Tab, Shift+Tab) closes it; a press outside is handled by `away`.
  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (next instanceof Node && !(box.current?.parentElement?.contains(next) ?? false)) close();
  };
  return <div ref={box} className="runs-actions-menu" role="menu" aria-label="Run actions" data-run-id={runId} onKeyDown={onKeyDown} onBlur={onBlur}>
    {actions.map((action) => <button key={action.id} type="button" role="menuitem" className={action.refused === undefined ? "runs-actions-item" : "runs-actions-item menu-refused"} data-testid={action.testId} data-run-id={runId}
      aria-disabled={action.refused === undefined ? undefined : true} title={action.refused}
      onClick={() => { if (action.refused !== undefined) return; close(); action.select(); }}>
      {/* The one refusal style (theme/studio.css): greyed label, the reason on its own line under it. */}
      {action.label}{action.refused !== undefined && <span className="quiet refused-note">{action.refused}</span>}
    </button>)}
  </div>;
}
