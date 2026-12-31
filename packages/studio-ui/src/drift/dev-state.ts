// What the page knows about `omega dev`'s worker: one concern, pure. The code version moves with every new
// worker (a reload or a restart after a crash), so views that show declared code read it again; a reload
// shows "Reloading…" until the new worker answers; a file reload says "Code reloaded" once (or, when a changed entry
// stopped loading, "Code reloaded, but support-tools didn't load": never that the code is fine when it is not), and only for
// events that happen while the page watches (never for ones replayed when it connects: whether an event was
// replayed is decided when its frame arrives, see devFrameReader); when no worker runs, it says why. Every worker
// restart it hears of, replayed or live, is kept with when it began and ended, so a turn interrupted inside one can
// say why (drift/interruption.ts): a save restarted the worker, or it exited on its own. The entries the newest worker
// could not load are kept (replayed or live), so a view that changed code (editor/CodeEditor.tsx) never says that code
// loaded when its entry did not.

import type { StudioDevEvent, StudioReloadMode, StudioWorkerFailure, StudioWorkerInfo } from "@omega/studio-protocol/client";

type StudioWorkerReloadedEvent = Extract<StudioDevEvent, { kind: "studio.worker.reloaded" }>;

export interface DevState {
  /** The worker generation the page has seen last: views that show declared code are read again when it moves. */
  readonly generation: number;
  readonly reloading: boolean;
  /**
   * Runs that were going when a file changed, and what comes of them: stopped at `until` (this page's clock), or waited for
   * (undefined, `--reload=defer`; new runs wait too). Absent where none was going, and once a new worker loaded the change.
   */
  readonly waits?: { readonly runs: number; readonly until: number | undefined; readonly files: readonly string[] } | undefined;
  /** Why no worker runs (in words); undefined while one runs. */
  readonly problem: string | undefined;
  /** Which kind of failure `problem` is: the project did not load, or workers kept exiting. */
  readonly failure: StudioWorkerFailure | undefined;
  /** How omega dev reloads (`off`: it does not watch files, so a save starts nothing). */
  readonly reload: StudioReloadMode | undefined;
  /** The one quiet notice to show ("Code reloaded"); its id changes for each new one. */
  readonly notice: { readonly id: number; readonly text: string } | undefined;
  /** Worker restarts omega dev reported (replayed or live), oldest first, at most RESTARTS_KEPT. */
  readonly restarts: readonly WorkerRestart[];
  /** The page heard every dev event of the omega dev it follows since that omega dev started (the replay began at its first). */
  readonly fullHistory: boolean;
  /**
   * Entries the newest worker could not load (null fingerprints in its `studio.worker.reloaded`), whatever file broke
   * them: a view that changed an entry's code reads here whether that code loads (code saved from the page included).
   */
  readonly unloaded: readonly string[];
}

/** How a worker ended on its own. With several runs going, nothing says which of them ended it. */
export interface WorkerExit {
  readonly code: number | null;
  readonly signal: string | null;
  readonly runs: number;
}

/** A worker restart: a file save (`files`) or the worker exiting on its own (`crash`), from its first sign to the new worker. */
export interface WorkerRestart {
  readonly reason: "files" | "crash";
  /** The changed files that began it, relative to the project (a save; absent for a crash). */
  readonly files?: readonly string[];
  /** How the worker ended, and how many runs it was executing (a crash). */
  readonly exit?: WorkerExit;
  /** When omega dev saw the change (`studio.worker.reloading`) or the exit (`studio.worker.exited`). */
  readonly from: string;
  /** When a new worker loaded the project, or failed to; undefined while it is still on its way. */
  readonly to: string | undefined;
  /** The longest it can be on its way: the grace a save gives running turns, then a worker's start (omega dev stopped meanwhile, say). */
  readonly withinMs: number;
}

/** How long omega dev waits for a new worker to be ready (packages/studio worker host's READY_WAIT_MS), and a little more. */
export const WORKER_START_MS = 65_000;

export const RESTARTS_KEPT = 50;

export const CODE_RELOADED = "Code reloaded";

/** The notice for a file reload: "Code reloaded", and which changed entries the new worker could not load. */
export function reloadedNotice(event: Pick<StudioWorkerReloadedEvent, "fingerprints" | "changedEntries">): string {
  const broken = event.changedEntries.filter((id) => event.fingerprints[id] === null);
  if (broken.length === 0) return CODE_RELOADED;
  return `${CODE_RELOADED}, but ${broken.length === 1 ? broken[0] : `${broken.length} agents`} didn't load`;
}

/** The entries a new worker could not load: those whose fingerprint it reports as null. */
export function unloadedEntries(event: Pick<StudioWorkerReloadedEvent, "fingerprints">): readonly string[] {
  return Object.keys(event.fingerprints).filter((id) => event.fingerprints[id] === null);
}

export function initialDevState(worker: StudioWorkerInfo | null | undefined): DevState {
  const failed = worker?.state === "failed";
  return {
    generation: worker?.generation ?? 0,
    reloading: worker?.state === "reloading" || worker?.state === "starting",
    problem: failed ? worker.problem ?? "the project did not load" : undefined,
    failure: failed ? worker.failure ?? "load" : undefined,
    reload: worker?.reload,
    notice: undefined,
    restarts: [],
    fullHistory: false,
    unloaded: []
  };
}

/** `live`: the event happened while the page was watching (it was not replayed on connect). `now`: this page's clock when it came. */
export function applyDevEvent(state: DevState, event: StudioDevEvent, live: boolean, now: number = Date.now()): DevState {
  switch (event.kind) {
    case "studio.worker.reloading": return { ...state, reloading: true, waits: runsWaiting(event, live ? now : Date.parse(event.at)), restarts: restartBegan(state.restarts, "files", event.at, event.graceMs ?? 0, event.files) };
    case "studio.worker.exited": return { ...state, restarts: restartBegan(state.restarts, "crash", event.at, 0, undefined, { code: event.code, signal: event.signal, runs: event.inFlight }) };
    case "studio.worker.reloaded": return {
      ...state, generation: Math.max(state.generation, event.generation), reloading: false, waits: undefined, problem: undefined, failure: undefined,
      notice: live && event.reason === "files" ? { id: event.generation, text: reloadedNotice(event) } : state.notice,
      restarts: restartEnded(state.restarts, event.at), unloaded: unloadedEntries(event)
    };
    case "studio.worker.failed": return {
      ...state, reloading: false, waits: undefined, problem: event.problem, failure: event.failure ?? "load", restarts: restartEnded(state.restarts, event.at)
    };
    default: return state;
  }
}

function runsWaiting(event: Extract<StudioDevEvent, { kind: "studio.worker.reloading" }>, from: number): DevState["waits"] {
  return event.inFlight > 0 ? { runs: event.inFlight, until: event.graceMs === null ? undefined : from + event.graceMs, files: event.files } : undefined;
}

/** What the change waits for, in words, and that a new message waits too (`--reload=defer`). */
export function changeWaitsWords(runs: number): string {
  return `Your change is loaded when ${runs === 1 ? "1 run has" : `${runs} runs have`} ended. New messages wait until then too.`;
}

/**
 * A restart begins: kept once (a stream opened again replays it), and a second save while one is on its way is the same
 * restart (the new worker loads both); it keeps the files that began it.
 */
export function restartBegan(restarts: readonly WorkerRestart[], reason: WorkerRestart["reason"], at: string, graceMs: number, files?: readonly string[], exit?: WorkerExit): readonly WorkerRestart[] {
  if (restarts.some((item) => item.reason === reason && item.from === at)) return restarts;
  const last = restarts.at(-1);
  if (last !== undefined && last.to === undefined && last.reason === reason) return restarts;
  return [...restarts, { reason, ...(files === undefined || files.length === 0 ? {} : { files }), ...(exit === undefined ? {} : { exit }), from: at, to: undefined, withinMs: graceMs + WORKER_START_MS }].slice(-RESTARTS_KEPT);
}

/**
 * Every restart on its way ends (a new worker loaded the project, or could not: a crash during a save's grace is the
 * same new worker). An end heard again changes nothing.
 */
export function restartEnded(restarts: readonly WorkerRestart[], at: string): readonly WorkerRestart[] {
  if (restarts.every((item) => item.to !== undefined)) return restarts;
  return restarts.map((item) => (item.to === undefined ? { ...item, to: at } : item));
}

/**
 * Whether a dev stream's first frame shows that its replay began at this omega dev's first event: nothing to replay
 * (`studio.replayed` first), or the event with id 1. A replay that starts later lost older events to the bounded window.
 */
export function replayIsWhole(first: { readonly id: string | undefined; readonly event: string }): boolean {
  return first.event === "studio.replayed" || first.id === "1";
}

/** The one line the header shows while no worker runs: what happened, and what starts one again. */
export function devProblemLine(state: Pick<DevState, "failure" | "reload">): string {
  const off = state.reload === "off";
  if (state.failure === "crashes") {
    return `The worker kept exiting, so Studio stopped restarting it. ${off ? "Restart omega dev" : "Save a file"} to start it again.`;
  }
  return off ? "The project didn't load. Fix it and restart omega dev." : "The project didn't load. Fix it and save; Studio reloads on its own.";
}

/**
 * Reads the dev stream's frames in order. Each event comes back with `live`: whether it happened while the
 * page watched, decided when its frame arrives (frames before `studio.replayed` were replayed on connect).
 * React may run a state updater after later frames arrived, so the updater must use this value, never read
 * a flag that `studio.replayed` has changed since.
 */
export function devFrameReader(): (frame: { readonly event: string; readonly data: string }) => DevFrame | undefined {
  let live = false;
  return (frame) => {
    if (frame.event === "studio.replayed") { live = true; return undefined; }
    const event = parseDevFrame(frame);
    return event === undefined ? undefined : { event, live };
  };
}

export interface DevFrame {
  readonly event: StudioDevEvent;
  readonly live: boolean;
}

/** A dev stream frame as a dev event, or undefined for anything else. */
export function parseDevFrame(frame: { readonly event: string; readonly data: string }): StudioDevEvent | undefined {
  if (!frame.event.startsWith("studio.worker.")) return undefined;
  try {
    const value = JSON.parse(frame.data) as { kind?: unknown };
    return typeof value === "object" && value !== null && value.kind === frame.event ? value as StudioDevEvent : undefined;
  } catch { return undefined; }
}

/** A reason with `names` in backticks, as text and code pieces. */
export function reasonPieces(reason: string): Array<{ readonly code: boolean; readonly text: string }> {
  return reason.split("`").map((text, index) => ({ code: index % 2 === 1, text })).filter((piece) => piece.text !== "");
}
