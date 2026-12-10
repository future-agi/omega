import type { StudioCheckpoint, StudioRunListItem, StudioRunView, StudioThreadSelected } from "@omega/studio-protocol/client";
import { diffState } from "../inspector/state-diff.js";
import { valueText } from "../render/SafeText.js";
import { checkpointWords, newlyCompleted } from "../threads/history-words.js";

type State = StudioCheckpoint["state"];
export interface ChannelRow {
  readonly key: string;
  readonly kind: "Added" | "Removed" | "Changed" | "Unchanged";
  readonly left: State[string] | undefined;
  readonly right: State[string] | undefined;
}

/** Every channel of either checkpoint, with whether the right side added, removed, changed or kept it. Reuses the one state diff. */
export function compareChannels(left: State, right: State): readonly ChannelRow[] {
  const changes = new Map((diffState(left, right) ?? []).map((change) => [change.key, change] as const));
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
  return keys.map((key): ChannelRow => {
    const change = changes.get(key);
    if (change !== undefined) return { key, kind: change.kind, left: change.before, right: change.after };
    return { key, kind: "Unchanged", left: Object.hasOwn(left, key) ? left[key] : undefined, right: Object.hasOwn(right, key) ? right[key] : undefined };
  });
}

/** Which side was saved later; undefined when a time cannot be read. */
export function newerSide(left: StudioCheckpoint, right: StudioCheckpoint): "left" | "right" | "same" | undefined {
  const a = Date.parse(left.createdAt), b = Date.parse(right.createdAt);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return undefined;
  return a === b ? "same" : a < b ? "right" : "left";
}

/** The nodes that wrote a checkpoint: the run's steps of its superstep, else the nodes it records as completed. */
export function writerNodes(view: StudioRunView | undefined, checkpoint: StudioCheckpoint): readonly string[] {
  const steps = view !== undefined && Object.hasOwn(view, "steps") ? view.steps : [];
  const named = steps.filter((step) => step.superstep === checkpoint.superstep).map((step) => step.nodeId);
  return [...new Set(named.length > 0 ? named : checkpoint.completedNodeIds)];
}

export function stepWords(checkpoint: StudioCheckpoint): string {
  return checkpoint.superstep < 0 ? "Before the first step" : `Step ${checkpoint.superstep + 1}`;
}

const checkpointPhases = { after_superstep: "Progress", waiting: "Waiting", failed: "Failed", finished: "Finished" } as const;

export function orderedCheckpoints(checkpoints: readonly StudioCheckpoint[]): StudioCheckpoint[] {
  return [...new Map(checkpoints.map((checkpoint) => [checkpoint.id, checkpoint])).values()]
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.superstep - b.superstep);
}

/** Local words for a time: "11:04 AM" today, "Nov 20, 10:00 AM" on another day (with the year in another year). */
export function whenWords(iso: string, today: Date = new Date()): string {
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return iso;
  const time = { hour: "numeric", minute: "2-digit" } as const;
  if (at.toDateString() === today.toDateString()) return at.toLocaleTimeString([], time);
  return at.toLocaleString([], { month: "short", day: "numeric", ...(at.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }), ...time });
}

/** The full local timestamp, for a <time> element's title. */
export function fullTime(iso: string): string {
  const at = new Date(iso);
  return Number.isFinite(at.getTime()) ? at.toLocaleString([], { dateStyle: "full", timeStyle: "long" }) : iso;
}

/**
 * Each checkpoint's picker words (its raw time in `title`); a label that repeats gets "(2)", "(3)". `name` says a node as
 * the map does (step-names.ts); without it a node reads as its id.
 */
export function checkpointOptions(checkpoints: readonly StudioCheckpoint[], view: StudioRunView | undefined, name: (nodeId: string) => string = (nodeId) => nodeId) {
  const seen = new Map<string, number>();
  return checkpoints.map((checkpoint) => {
    const siblings = checkpoints.filter((item) => item.superstep === checkpoint.superstep);
    const phase = checkpointPhases[checkpoint.phase];
    const samePhase = siblings.filter((item) => item.phase === checkpoint.phase);
    const occurrence = samePhase.length > 1 ? ` ${samePhase.indexOf(checkpoint) + 1}` : "";
    const marker = siblings.length > 1 ? ` · ${phase}${occurrence}` : "";
    const nodes = writerNodes(view, checkpoint).map(name).join(", ") || "No recorded node";
    const label = `${stepWords(checkpoint)}${marker} · ${nodes} · ${whenWords(checkpoint.createdAt)}`;
    const count = (seen.get(label) ?? 0) + 1;
    seen.set(label, count);
    return { id: checkpoint.id, label: count > 1 ? `${label} (${count})` : label, title: checkpoint.createdAt };
  });
}

type RunForPicker = Pick<StudioRunListItem, "id" | "threadId" | "createdAt">;

function clipLine(text: string, limit: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  const head = line.slice(0, limit - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > limit * 0.6 ? head.slice(0, space) : head).trimEnd()}…`;
}

export function runInputPreview(view: StudioRunView | undefined): string | undefined {
  const input = view?.request?.input ?? view?.steps?.find((step) => step.kind === "input")?.input
    ?? view?.checkpoints?.find((checkpoint) => Object.hasOwn(checkpoint.state, "input"))?.state.input;
  if (input == null) return undefined;
  let value = input;
  if (typeof input === "object" && !Array.isArray(input)) {
    const fields = Object.values(input);
    if ("message" in input && typeof input.message === "string") value = input.message;
    else if (fields.length === 1 && typeof fields[0] === "string") value = fields[0];
  }
  return clipLine(valueText(value), 40) || undefined;
}

/** A run in the pickers' words: turn, input and local time, leaving out a part that is unknown; the raw id is behind Copy reference. */
export function runOptionLabel(run: RunForPicker, turns: ReadonlyMap<string, number>, preview: string | undefined): string {
  const turn = turns.get(run.id);
  const when = Number.isFinite(Date.parse(run.createdAt)) ? whenWords(run.createdAt) : undefined;
  return [turn === undefined ? undefined : `Turn ${turn}`, preview, when].filter((part) => part !== undefined).join(" · ") || "Run";
}

/** Option labels that repeat get "(2)", "(3)", as checkpoint labels do. */
export function numberRepeats<T extends { readonly label: string }>(items: readonly T[]): T[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const count = (seen.get(item.label) ?? 0) + 1;
    seen.set(item.label, count);
    return count > 1 ? { ...item, label: `${item.label} (${count})` } : item;
  });
}

/**
 * The run before `runId` on its chat: the thread's own run order when it is known, else the turn numbers, else the
 * newest listed run of the thread created before it. Undefined for a run with no thread or no earlier run.
 */
export function earlierRun(runId: string, threadId: string | null | undefined, runs: readonly RunForPicker[],
  threads: readonly StudioThreadSelected[], turns: ReadonlyMap<string, number>): string | undefined {
  if (!threadId) return undefined;
  const order = threads.find((thread) => thread.id === threadId)?.runs?.map((run) => run.id) ?? [];
  const at = order.indexOf(runId);
  if (at >= 0) return at > 0 ? order[at - 1] : undefined;
  const peers = runs.filter((run) => run.threadId === threadId && run.id !== runId);
  const turn = turns.get(runId);
  if (turn !== undefined) return peers.find((run) => turns.get(run.id) === turn - 1)?.id;
  const own = Date.parse(runs.find((run) => run.id === runId)?.createdAt ?? "");
  if (!Number.isFinite(own)) return undefined;
  return peers.filter((run) => Date.parse(run.createdAt) < own).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]?.id;
}

export function runTurns(runs: readonly RunForPicker[], threads: readonly StudioThreadSelected[], complete: boolean): ReadonlyMap<string, number> {
  const turns = new Map<string, number>();
  if (complete) {
    const counts = new Map<string, number>();
    const sorted = runs.filter((run) => Number.isFinite(Date.parse(run.createdAt))).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const run of sorted) {
      if (run.threadId == null) continue;
      const turn = (counts.get(run.threadId) ?? 0) + 1;
      counts.set(run.threadId, turn);
      turns.set(run.id, turn);
    }
  }
  for (const thread of threads) thread.runs?.forEach((run, i) => turns.set(run.id, i + 1));
  return turns;
}

/**
 * A plain name for each checkpoint of one run, oldest first: "Step 2 · after Route", "Step 4 · finished", "Before the
 * first step". No two names read alike: a repeat gets a number ("Step 2 · waiting (2)").
 */
export function checkpointNames(checkpoints: readonly StudioCheckpoint[], view: StudioRunView | undefined): ReadonlyMap<string, string> {
  const seen = new Map<string, number>();
  const names = new Map<string, string>();
  checkpoints.forEach((checkpoint, index) => {
    const steps = view !== undefined && Object.hasOwn(view, "steps") ? view.steps : [];
    const written = [...new Set(steps.filter((step) => step.superstep === checkpoint.superstep).map((step) => step.nodeId))];
    const completed = written.length > 0 ? written : newlyCompleted(checkpoint.completedNodeIds, checkpoints[index - 1]?.completedNodeIds);
    const base = checkpoint.superstep < 0 ? stepWords(checkpoint)
      : `${stepWords(checkpoint)} · ${checkpointWords({ superstep: checkpoint.superstep, phase: checkpoint.phase, completedNodeIds: completed })}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    names.set(checkpoint.id, count === 1 ? base : `${base} (${count})`);
  });
  return names;
}
