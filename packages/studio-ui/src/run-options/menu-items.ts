// The ⋯ menu items this folder adds (registered in app/registry.ts): Run options, always; Run again, once the
// run has stopped (a version of the run's turn, replayed from its own stored input on the same thread).

import type { MenuItemRegistration } from "../app/registry.js";
import type { StudioCheckpoint } from "@omega/studio-protocol/client";
import type { RunModel } from "../run/run-model.js";
import type { TurnAction } from "../story/turn-actions.js";
import { routeHash } from "../router/routes.js";
import { THREAD_HISTORY_FRAME } from "../threads/thread-history-frame.js";

/** A shareable run selection, never an access link: discard the page's entire query and fragment. */
export function runLink(location: Pick<Location, "origin" | "pathname">, entryId: string, runId: string): string {
  return `${location.origin}${location.pathname}${routeHash({ kind: "entry", entryId, runId, xray: 0 })}`;
}

/** Registered by RunMenu itself so clipboard feedback stays beside the menu, including on narrow views. */
export function runLinkMenuItem(copy: () => void): MenuItemRegistration {
  return {
    id: "copy-run-link", label: "Copy link to this run", viewOnly: true,
    available: (run) => typeof run?.view?.entryId === "string" && run.view.entryId !== "",
    select: copy
  };
}

const STOPPED = new Set(["succeeded", "failed", "cancelled", "interrupted", "waiting", "paused"]);

export const runOptionsMenuItem: MenuItemRegistration = {
  id: "run-options", label: "Run options", available: () => true, select: (context) => context.openRunOptions()
};

/** Compare two saved points of this run, or of this run and another. */
export const compareCheckpointsMenuItem: MenuItemRegistration = {
  id: "compare-checkpoints", label: "Compare saved points", viewOnly: true,
  available: (run) => run !== undefined,
  select: (context) => context.openDrawer("compare-checkpoints")
};

export const compareRunCheckpointsMenuItem: MenuItemRegistration = {
  id: "compare-run-checkpoints", label: "Compare checkpoints across runs", viewOnly: true,
  available: (run) => run !== undefined,
  select: (context) => context.openDrawer("compare-run-checkpoints")
};

export const threadHistoryMenuItem: MenuItemRegistration = {
  id: "thread-history", label: THREAD_HISTORY_FRAME.title, viewOnly: true,
  available: (run) => {
    const view = run !== undefined && Object.hasOwn(run, "view") ? run.view : undefined;
    return view !== undefined && Object.hasOwn(view, "threadId") && typeof view.threadId === "string" && view.threadId !== "";
  },
  select: (context) => context.openDrawer("thread-history")
};

export const copyAsCodeMenuItem: MenuItemRegistration = {
  // Not viewOnly: the code runs this entry again, so a broken entry or a read-only page does not offer it.
  id: "copy-as-code", label: "Copy as code",
  available: (run) => run?.view !== undefined && run.view.entryId !== null,
  select: (context) => context.openDrawer("copy-as-code")
};

export const runAgainMenuItem: MenuItemRegistration = {
  id: "run-again", label: "Run again",
  available: (run: RunModel | undefined) => run?.view !== undefined && STOPPED.has(run.status) && run.view.entryId !== null,
  select: (context) => context.runAgain()
};

/**
 * A checkpoint update_state takes: after a step, with a next step. On a bridge entry (`bridgeThreadId`), also mapped to
 * the agent's own root checkpoint on that thread, as the server's native state edit requires.
 */
export function stateWritable(checkpoint: Pick<StudioCheckpoint, "phase" | "nextNodeIds"> & { readonly state?: unknown }, bridgeThreadId?: string): boolean {
  const next = Object.hasOwn(checkpoint, "nextNodeIds") ? checkpoint.nextNodeIds : undefined;
  if ((Object.hasOwn(checkpoint, "phase") ? checkpoint.phase : undefined) !== "after_superstep" || !Array.isArray(next) || next.length === 0) return false;
  if (bridgeThreadId === undefined) return true;
  const bridge = field(Object.hasOwn(checkpoint, "state") ? checkpoint.state : undefined, "bridge");
  const sdk = field(bridge, "sdkCheckpoint");
  const id = field(sdk, "checkpointId");
  return field(sdk, "threadId") === bridgeThreadId && field(sdk, "checkpointNs") === "" && typeof id === "string" && /^[A-Za-z0-9._:-]{1,200}$/.test(id);
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

/** Whether a thread whose newest run has this status takes a state write: no run of it executing or waiting to start. */
export function threadIdle(lastRunStatus: string | null | undefined): boolean {
  return typeof lastRunStatus === "string" && STOPPED.has(lastRunStatus);
}

/**
 * Edit state on a stopped run of a thread: its newest run, or (as LangGraph's time travel) an earlier one once the thread
 * is idle, since update_state takes a checkpoint of any run in the thread but refuses a busy thread.
 */
export const editStateMenuItem: MenuItemRegistration = {
  id: "edit-state", label: "Edit state",
  available: (run, lastRunId, idle) => runAgainMenuItem.available(run) && typeof run?.view?.threadId === "string" && run.view.threadId !== "" &&
    run.checkpoints.some((checkpoint) => stateWritable(checkpoint)) && typeof lastRunId === "string" && (run.runId === lastRunId || idle === true),
  select: (context) => context.openDrawer("edit-state")
};

/**
 * The story's Edit state for each turn of an idle thread: the shown turn opens the editor at once; another turn moves the
 * page to it first (app/turn-moves.ts). Undefined when the shown run could not be edited.
 */
export function editStateTurnAction(input: {
  readonly model: RunModel | undefined; readonly lastRunId: string | null | undefined; readonly threadIdle: boolean;
  /** A bridge entry: each turn's checkpoint must map to the agent's own root checkpoint on `threadId`. */
  readonly bridge?: boolean; readonly threadId?: string | undefined;
  readonly openShown: () => void; readonly openOn: (runId: string, drawer: "edit-state") => void;
}): TurnAction | undefined {
  const { model, lastRunId, threadIdle: idle, openShown, openOn } = input;
  if (!editStateMenuItem.available(model, lastRunId, idle)) return undefined;
  const bridgeThreadId = input.bridge === true ? input.threadId ?? "" : undefined;
  return {
    id: editStateMenuItem.id, label: editStateMenuItem.label, group: "turn",
    available: (runId) => runId === model?.runId || idle,
    // The turn's own run: stopped, with a checkpoint the server takes (the shown one's model may be newer than its record).
    availableFor: (record) => record !== undefined && STOPPED.has(record.status) &&
      (record.runId === model?.runId ? model.checkpoints : record.view?.checkpoints ?? []).some((checkpoint) => stateWritable(checkpoint, bridgeThreadId)),
    select: (runId) => { if (runId === model?.runId) openShown(); else openOn(runId, "edit-state"); }
  };
}
