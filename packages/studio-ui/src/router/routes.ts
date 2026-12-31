// Where the page is, in its hash: one concern, pure. Every selection is in the URL (UX spec §2), so a link
// reopens the same run, step, node and tab, and back and forward move between selections:
//
//   #/                                            Home
//   #/projects                                    the tracing projects (projects/ProjectsScreen.tsx)
//   #/projects/<project>                          one tracing project's runs (projects/ProjectScreen.tsx)
//   #/runs?project=&status=                       the Runs page (runs/RunsSheet.tsx RunsScreen): every run, or one project's
//                                                 (`none`: runs with no project, `deleted`: runs whose project was deleted)
//   #/e/<entry>?run=&step=&node=&tab=&xray=       an entry's graph (a stateless run, or none yet)
//   ...&node=<node>&pass=<n>                      one run of a node that ran more than once, in a graph without a step strip
//   #/t/<thread>?run=&step=&node=&tab=&xray=      a thread and the run selected on it
//   ...&view=graph                                an agent entry's graph instead of its chat (chat/)
//   ...&view=transcript                           a bridge entry's run as a read-only conversation (chat/BridgeChatScreen.tsx)
//   ...&subagent=<session>                        the run's Subagents drawer, open at that session (subagentDeepLink)
//   ...&focus=<node>&item=<node>,<n>,...          a step's own graph, and which of its runs is shown: item 2 of a list is 2
//
// The 10x spec's paths (STUDIO-10X §5.1) open the same screens and are accepted as links, from docs or from Future
// AGI: `#/a/<agent>` is an entry, `#/a/<agent>/c/<conversation>` a thread (the thread names its own entry). Links the
// page writes keep the `e` and `t` forms until every screen has moved to the conversation view.
//
// `step` is the step's number as the strip shows it (1 is the first), `node` a node id, `tab` the panel's
// tab. The key is never part of a route.

export type PanelTab = "output" | "input" | "about" | "state" | "diff" | "decision" | "calls" | "fork"
  /** A node's Settings and its Code, in the left column (presets/NodeSettings.tsx, editor/CodeEditor.tsx). */
  | "settings" | "code"
  | TreePanelTab
  | SocietyPanelTab;
/** Tabs of a task tree's task panel. */
export type TreePanelTab = "task" | "evidence" | "attempts";
/** Tabs of a society's member panel. */
export type SocietyPanelTab = "member" | "messages" | "cost";
export const PANEL_TABS: readonly PanelTab[] = ["output", "input", "about", "state", "diff", "decision", "calls", "fork", "settings", "code",
  "task", "evidence", "attempts",
  "member", "messages", "cost"];
/** Tabs of the step panel; the others belong to the node panel. */
export const STEP_TABS: ReadonlySet<PanelTab> = new Set<PanelTab>(["state", "diff"]);

/** One saved checkpoint of one run. */
export interface CheckpointRef { readonly runId: string; readonly checkpointId: string }
/** The two checkpoints a comparison shows: `left` is the From side, `right` the To side. */
export interface CheckpointPair {
  readonly left: CheckpointRef;
  readonly right: CheckpointRef;
  /** Shown in Compare saved points, with a sentence for each change (`cmpas=points`); absent: in Compare checkpoints across runs. */
  readonly points?: true | undefined;
}
/** A comparison link: both checkpoints, or the left one alone while the right side is cleared. */
export type CompareLink = CheckpointPair | { readonly left: CheckpointRef; readonly right?: undefined };

/** What is selected on an entry or thread screen. */
export interface RouteSelection {
  readonly runId: string | undefined;
  readonly xray: number;
  /** The step's number in the strip (1-based); undefined for the latest. */
  readonly step?: number | undefined;
  /** Which run of the selected node (1 for its first), where no step of the strip shows it: a graph that ran in its own process has none. */
  readonly pass?: number | undefined;
  readonly nodeId?: string | undefined;
  /** The workflow/map whose child graph is shown, independent of the selected node. */
  readonly focusId?: string | undefined;
  /** Which run of a repeated step is shown, by the step's node id: an item of a map, or a call of a bridged graph (0 is the first). Absent: the last one. */
  readonly items?: Readonly<Record<string, number>> | undefined;
  readonly tab?: PanelTab | undefined;
  /** An agent graph, a bridge transcript, or a read-only run trace. */
  readonly view?: "graph" | "transcript" | "trace" | undefined;
  /** Two checkpoints compared side by side (`cmp=<run>,<checkpoint>,<run>,<checkpoint>`, each part encoded), or the left one alone (`cmp=<run>,<checkpoint>,,`). */
  readonly compare?: CompareLink | undefined;
  /** The run whose comparison with the run it came from is open under its turn (`origin=<run id>`). */
  readonly origin?: string | undefined;
  /** The waiting question whose card is open, of several in one run (`ask=<interrupt id>`): a row of the waiting list opens its own. */
  readonly ask?: string | undefined;
  /** A subagent of the selected run (its session id or row id): the Subagents drawer opens at it (`subagent=<id>`). */
  readonly subagent?: string | undefined;
  /** The page that opened this run from an ask_agent call (`from=<hash>`): an asked run's page leads back to it. */
  readonly from?: string | undefined;
}

export type EntryRoute = { readonly kind: "entry"; readonly entryId: string } & RouteSelection;
export type ThreadRoute = { readonly kind: "thread"; readonly threadId: string } & RouteSelection;
/** The tracing projects page, and one tracing project's page. */
export type ProjectsRoute = { readonly kind: "projects" };
export type ProjectRoute = { readonly kind: "project"; readonly projectId: string };
/** The runs that ended with an error, as Monitor counts them. */
export const RUN_ERRORS = "failed,interrupted";
/** The run statuses the Runs page filters by. */
export const RUN_STATUSES: readonly string[] = ["running", "waiting", "succeeded", "failed", "cancelled", "interrupted", RUN_ERRORS, "queued", "paused"];
/** How far back the Runs page's `started` reaches, in ms. */
export const RUNS_STARTED: Readonly<Record<string, number>> = { "1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000 };
const RUNS_FILTERS = ["project", "status", "started", "since", "until", "entry", "model", "feedbackKey", "feedbackValue"] as const;
/** What the Runs page is filtered by, each part as text; empty: not filtered. */
export type RunsFilter = Readonly<Record<(typeof RUNS_FILTERS)[number], string>>;
/**
 * The Runs page: every run, or the runs of one project (its id), of no project (`none`) or of a deleted project (`deleted`),
 * of one status, started lately (`started`) or between two instants (`since`, `until`), of one agent (`entry`), of one model
 * and with one feedback key and value. Absent parts are not filtered.
 */
export type RunsRoute = { readonly kind: "runs" } & Partial<RunsFilter>;
export type StudioPageRoute = { readonly kind: "home" } | ProjectsRoute | ProjectRoute | RunsRoute | EntryRoute | ThreadRoute;
/** A screen that shows an entry's graph: the entry itself, or one of its threads. */
export type GraphRoute = EntryRoute | ThreadRoute;
/** Whether a route is an entry's or a thread's (the places that carry a run, a step and a node), not Home or a tracing projects page. */
export function isGraphRoute(route: StudioPageRoute): route is GraphRoute { return route.kind === "entry" || route.kind === "thread"; }

const MAX_XRAY = 16;
const MAX_STEP = 100_000;

export function parseRoute(hash: string): StudioPageRoute { return parseHash(hash, true); }

function parseHash(hash: string, readFrom: boolean): StudioPageRoute {
  const body = hash.startsWith("#") ? hash.slice(1) : hash;
  const at = body.indexOf("?");
  const path = at < 0 ? body : body.slice(0, at);
  const query = at < 0 ? "" : body.slice(at + 1);
  const projects = /^\/projects(?:\/([^/]+))?\/?$/.exec(path);
  if (projects !== null) {
    if (projects[1] === undefined) return { kind: "projects" };
    const projectId = decoded(projects[1]);
    return projectId === undefined || projectId === "" ? { kind: "home" } : { kind: "project", projectId };
  }
  if (/^\/runs\/?$/.test(path)) return runsRoute(new URLSearchParams(query));
  const place = placeOf(path);
  if (place === undefined) return { kind: "home" };
  const selection = parseSelection(new URLSearchParams(query), readFrom);
  return place.kind === "entry" ? { kind: "entry", entryId: place.id, ...selection } : { kind: "thread", threadId: place.id, ...selection };
}

/** The filters of a Runs page's address or of a component's props, the absent ones empty. */
export const runsFilterOf = (parts: Partial<RunsFilter>): RunsFilter =>
  Object.fromEntries(RUNS_FILTERS.map((name) => [name, Object.hasOwn(parts, name) ? parts[name] ?? "" : ""])) as RunsFilter;

/** The Runs page with these filters. */
export const runsRouteOf = (filter: RunsFilter): RunsRoute =>
  ({ kind: "runs", ...Object.fromEntries(RUNS_FILTERS.flatMap((name) => filter[name] === "" ? [] : [[name, filter[name]]])) });

function runsRoute(params: URLSearchParams): RunsRoute {
  const text = (name: string) => params.get(name) ?? "";
  const instant = (name: string) => { const ms = Date.parse(text(name)); return Number.isFinite(ms) ? new Date(ms).toISOString() : ""; };
  const lately = Object.hasOwn(RUNS_STARTED, text("started")), status = text("status"), feedbackKey = text("feedbackKey");
  return runsRouteOf({
    project: text("project"), status: RUN_STATUSES.includes(status) ? status : "",
    started: lately ? text("started") : "", since: lately ? "" : instant("since"), until: lately ? "" : instant("until"),
    entry: text("entry"), model: text("model"), feedbackKey, feedbackValue: feedbackKey === "" ? "" : text("feedbackValue")
  });
}

/** The entry or thread a hash path names: `/e/<entry>`, `/t/<thread>`, `/a/<agent>` or `/a/<agent>/c/<conversation>`. */
function placeOf(path: string): { readonly kind: "entry" | "thread"; readonly id: string } | undefined {
  const legacy = /^\/([et])\/([^/]+)\/?$/.exec(path);
  if (legacy !== null) return place(legacy[1] === "e" ? "entry" : "thread", legacy[2]!);
  const agent = /^\/a\/([^/]+)(?:\/c\/([^/]+))?\/?$/.exec(path);
  if (agent === null || decoded(agent[1]!) === undefined) return undefined;
  return agent[2] === undefined ? place("entry", agent[1]!) : place("thread", agent[2]);
}

function place(kind: "entry" | "thread", raw: string): { readonly kind: "entry" | "thread"; readonly id: string } | undefined {
  const id = decoded(raw);
  return id === undefined || id === "" ? undefined : { kind, id };
}

function decoded(text: string): string | undefined {
  try { return decodeURIComponent(text); } catch { return undefined; }
}

function parseCompare(text: string | null, as: string | null): CompareLink | undefined {
  const parts = (text ?? "").split(",").map(decoded);
  if (parts.length !== 4 || parts.some((part) => part === undefined)) return undefined;
  const [leftRun, leftCheckpoint, rightRun, rightCheckpoint] = parts as [string, string, string, string];
  if (leftRun === "" || leftCheckpoint === "") return undefined;
  const left = { runId: leftRun, checkpointId: leftCheckpoint };
  // Both right parts empty: the left side alone, its right side cleared.
  if (rightRun === "" && rightCheckpoint === "") return { left };
  return rightRun === "" || rightCheckpoint === "" ? undefined : { left, right: { runId: rightRun, checkpointId: rightCheckpoint }, ...(as === "points" ? { points: true } : {}) };
}

/** `<node>,<n>,<node>,<n>`, each node encoded and n from 1; undefined when it is anything else. */
function parseItems(text: string | null): Readonly<Record<string, number>> | undefined {
  const parts = text === null || text === "" ? [] : text.split(",");
  if (parts.length === 0 || parts.length % 2 !== 0 || parts.length > 2 * MAX_XRAY) return undefined;
  const items: [string, number][] = [];
  for (let at = 0; at < parts.length; at += 2) {
    const id = decoded(parts[at]!), nth = Number(parts[at + 1]);
    if (id === undefined || id === "" || !Number.isInteger(nth) || nth < 1 || nth > MAX_STEP) return undefined;
    items.push([id, nth - 1]);
  }
  return Object.fromEntries(items);
}

function parseSelection(params: URLSearchParams, readFrom: boolean): RouteSelection {
  const run = params.get("run");
  const xray = Number(params.get("xray") ?? "0");
  const step = Number(params.get("step") ?? "");
  const pass = Number(params.get("pass") ?? "");
  const node = params.get("node");
  const focus = params.get("focus");
  const tab = params.get("tab");
  const items = parseItems(params.get("item"));
  const compare = parseCompare(params.get("cmp"), params.get("cmpas"));
  const origin = params.get("origin");
  const subagent = params.get("subagent");
  const ask = params.get("ask");
  const from = readFrom ? fromOf(params.get("from")) : undefined;
  const runId = run === null || run === "" ? undefined : run;
  const mode = params.get("view");
  // Links from earlier Studio builds identify an asked run by its origin alone.
  const view = mode === "graph" || mode === "transcript" || mode === "trace" ? mode : from !== undefined && runId !== undefined ? "trace" : undefined;
  return {
    runId,
    xray: Number.isInteger(xray) && xray >= 0 && xray <= MAX_XRAY ? xray : 0,
    step: Number.isInteger(step) && step >= 1 && step <= MAX_STEP ? step : undefined,
    ...(Number.isInteger(pass) && pass >= 1 && pass <= MAX_STEP ? { pass } : {}),
    nodeId: node === null || node === "" ? undefined : node,
    focusId: focus === null || focus === "" ? undefined : focus,
    ...(items === undefined ? {} : { items }),
    tab: tab !== null && (PANEL_TABS as readonly string[]).includes(tab) ? tab as PanelTab : undefined,
    ...(view === undefined ? {} : { view }),
    ...(compare === undefined ? {} : { compare }),
    ...(origin === null || origin === "" ? {} : { origin }),
    ...(ask === null || ask === "" ? {} : { ask }),
    ...(subagent === null || subagent === "" ? {} : { subagent }),
    ...(from === undefined ? {} : { from })
  };
}

/** A `from` page as its own hash, without a nested origin. */
function fromOf(text: string | null): string | undefined {
  if (text === null || text === "") return undefined;
  const route = parseHash(text, false);
  return route.kind === "home" ? undefined : routeHash(route);
}

export function routeHash(route: StudioPageRoute): string {
  if (route.kind === "home") return "#/";
  if (route.kind === "projects") return "#/projects";
  if (route.kind === "project") return `#/projects/${encodeURIComponent(route.projectId)}`;
  if (route.kind === "runs") {
    const { kind: _kind, ...filter } = runsRouteOf(runsFilterOf(route));
    const query = new URLSearchParams(filter).toString();
    return `#/runs${query === "" ? "" : `?${query}`}`;
  }
  const params = new URLSearchParams();
  if (route.runId !== undefined) params.set("run", route.runId);
  if (route.step !== undefined) params.set("step", String(route.step));
  if (route.pass !== undefined) params.set("pass", String(route.pass));
  if (route.nodeId !== undefined) params.set("node", route.nodeId);
  if (route.focusId !== undefined) params.set("focus", route.focusId);
  const items = Object.entries(route.items ?? {});
  if (items.length > 0) params.set("item", items.flatMap(([id, item]) => [encodeURIComponent(id), String(item + 1)]).join(","));
  if (route.tab !== undefined) params.set("tab", route.tab);
  if (route.xray > 0) params.set("xray", String(route.xray));
  if (route.view !== undefined) params.set("view", route.view);
  if (route.compare !== undefined) {
    const { left, right } = route.compare;
    const parts = [left.runId, left.checkpointId, right?.runId ?? "", right?.checkpointId ?? ""];
    params.set("cmp", parts.map(encodeURIComponent).join(","));
    if (right !== undefined && "points" in route.compare && route.compare.points === true) params.set("cmpas", "points");
  }
  if (route.origin !== undefined && route.origin !== "") params.set("origin", route.origin);
  if (route.ask !== undefined && route.ask !== "") params.set("ask", route.ask);
  if (route.subagent !== undefined && route.subagent !== "") params.set("subagent", route.subagent);
  if (route.from !== undefined && route.from !== "") params.set("from", route.from);
  const query = params.toString();
  const id = route.kind === "entry" ? route.entryId : route.threadId;
  return `#/${route.kind === "entry" ? "e" : "t"}/${encodeURIComponent(id)}${query === "" ? "" : `?${query}`}`;
}

/**
 * Where a listed run opens (the Runs page, a tracing project's page): its conversation, with the run selected, when it has
 * one; else its agent's graph with the run selected (`view=graph`), since an agent entry otherwise opens on its Chat, which
 * shows conversations, not a run outside one. Undefined for a run with neither.
 */
export function runOpenRoute(run: { readonly id: string; readonly threadId: string | null; readonly entryId: string | null }): GraphRoute | undefined {
  if (run.threadId !== null && run.threadId !== "") return { kind: "thread", threadId: run.threadId, runId: run.id, xray: 0 };
  return run.entryId === null || run.entryId === "" ? undefined : { kind: "entry", entryId: run.entryId, runId: run.id, xray: 0, view: "graph" };
}

/** The same screen with nothing selected but its run (and xray depth). */
export function withoutSelection<R extends GraphRoute>(route: R): R {
  return { ...route, step: undefined, nodeId: undefined, tab: undefined, subagent: undefined };
}

/**
 * The hash that opens `runId` with its Subagents drawer open at `sessionId` (a session id or row id): on `threadId`'s
 * route when the page shows a thread, else on `entryId`'s.
 */
export function subagentDeepLink(entryId: string, runId: string, sessionId: string, threadId?: string | undefined): string {
  if (threadId !== undefined && threadId !== "") return routeHash({ kind: "thread", threadId, runId, xray: 0, subagent: sessionId });
  return routeHash({ kind: "entry", entryId, runId, xray: 0, subagent: sessionId });
}

/** Whether two routes name the same place and selection. */
export function sameRoute(a: StudioPageRoute, b: StudioPageRoute): boolean {
  return routeHash(a) === routeHash(b);
}
