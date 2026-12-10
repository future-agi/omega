// A conversation as a list of turns: one concern, pure (STUDIO-10X §6.4, §6.4.1). A turn is one input and everything
// that ran because of it. A run started from its agent begins a turn; a run forked or replayed from another run of the
// conversation (Retry this step, a fork) is a VERSION of that run's turn, never a turn of its own. Versions are
// numbered in the order they were made ("Branch 2 of 3"), each with one name: "Original", "Fork: topic changed at Input" or
// "Replay from step 3" (versionName).
//
// The story never shows a history that did not happen. Until every run records the run it continued (`parentRunId` on
// thread runs, lane L2 in S2), which version a later turn continued is read from time: the newest version of the turn
// made before the later turn's first run. So when the version shown was made after the next turn was asked, the next
// turn is on another branch, and the story stops with a note that says so instead of stacking it under this version.

import { runVersionName, type ForkEdit } from "../fork/fork-name.js";

/** One run of the conversation, as far as turns need it. */
export interface ConversationRun {
  readonly id: string;
  /** When it was made (ms); NaN while unknown (a run just started, not read yet). */
  readonly createdMs: number;
  /** The run it was forked or replayed from, when it was. */
  readonly parentRunId?: string | undefined;
  readonly relation?: "fork" | "replay" | "copy" | undefined;
  /** The steps (by node id) a fork edited, when the run's record says. */
  readonly editedNodeIds?: readonly string[] | undefined;
  /** The step it started from, as the strip numbers it: 0 or null for the start; undefined when the run is unread. */
  readonly parentStep?: number | null | undefined;
  /** What a fork's edit changed (key and new value), when the page read both runs. */
  readonly edits?: readonly ForkEdit[] | undefined;
  /** A fork whose edit changed nothing (its state at its step is the parent's). */
  readonly unchanged?: boolean | undefined;
}

export interface TurnVersion {
  readonly runId: string;
  /** 1 for the turn's first run, then in the order versions were made. */
  readonly number: number;
  readonly createdMs: number;
  /** How it came to be: as written (the turn's first run), or a fork or replay of an earlier version. */
  readonly relation: "as-written" | "fork" | "replay";
  /** The version it was forked or replayed from. */
  readonly parentNumber: number | undefined;
  /** The nodes a fork edited (empty when it edited none); undefined when the run is unread. */
  readonly editedNodeIds?: readonly string[] | undefined;
  /** The step a fork or replay started from (0 or null: the start); undefined when the run is unread. */
  readonly fromStep?: number | null | undefined;
  /** What a fork's edit changed, when known. */
  readonly edits?: readonly ForkEdit[] | undefined;
  /** A fork whose edit changed nothing. */
  readonly unchanged?: boolean | undefined;
}

export interface Turn {
  /** 1 for the conversation's first turn. */
  readonly number: number;
  readonly versions: readonly TurnVersion[];
}

/** The turns of a conversation, from its runs in the order they were made (runs not read yet keep their place). */
export function turnsOf(runs: readonly ConversationRun[]): Turn[] {
  const ordered = [...runs].map((run, index) => ({ run, index }))
    .sort((a, b) => order(a.run.createdMs, b.run.createdMs) || a.index - b.index).map((item) => item.run);
  const turnOf = new Map<string, number>();
  const groups: Array<{ number: number; runs: ConversationRun[] }> = [];
  for (const run of ordered) {
    const parentTurn = run.parentRunId !== undefined && run.relation !== "copy" ? turnOf.get(run.parentRunId) : undefined;
    if (parentTurn !== undefined) {
      groups[parentTurn - 1]!.runs.push(run);
      turnOf.set(run.id, parentTurn);
      continue;
    }
    groups.push({ number: groups.length + 1, runs: [run] });
    turnOf.set(run.id, groups.length);
  }
  return groups.map((group) => {
    const numbers = new Map(group.runs.map((run, index) => [run.id, index + 1]));
    return {
      number: group.number,
      versions: group.runs.map((run, index) => ({
        runId: run.id,
        number: index + 1,
        createdMs: run.createdMs,
        relation: index === 0 ? "as-written" : run.relation === "fork" ? "fork" : "replay",
        parentNumber: index === 0 || run.parentRunId === undefined ? undefined : numbers.get(run.parentRunId),
        ...(run.editedNodeIds === undefined ? {} : { editedNodeIds: run.editedNodeIds }),
        ...(run.parentStep === undefined ? {} : { fromStep: run.parentStep }),
        ...(run.edits === undefined || run.edits.length === 0 ? {} : { edits: run.edits }),
        ...(run.unchanged === true && index > 0 && run.relation === "fork" ? { unchanged: true } : {})
      }) satisfies TurnVersion)
    };
  });
}

/** NaN (not read yet) sorts last; otherwise by time. */
function order(a: number, b: number): number {
  if (Number.isNaN(a) && Number.isNaN(b)) return 0;
  if (Number.isNaN(a)) return 1;
  if (Number.isNaN(b)) return -1;
  return a - b;
}

/** "Branch 2 of 3": where a version stands among its turn's versions. */
export function branchWord(number: number, count: number): string {
  return `Branch ${number} of ${count}`;
}

/**
 * The one name a version goes by, wherever it is shown (fork-name.ts, the comparison's too): "Original" for the turn as
 * asked, "Fork: next changed at Route" for a fork by what its edit changed (else "Fork: edited at Route"), "Replay from step 3"
 * (or "from the start") for a replay.
 */
export function versionName(version: Pick<TurnVersion, "relation" | "editedNodeIds" | "fromStep" | "edits"> & Partial<Pick<TurnVersion, "parentNumber" | "unchanged">>
  & { readonly stepName?: ((id: string) => string) | undefined }): string {
  return runVersionName(version);
}

/** The turn a run belongs to, and its version there. */
export function findVersion(turns: readonly Turn[], runId: string | undefined): { readonly turn: Turn; readonly version: TurnVersion } | undefined {
  if (runId === undefined) return undefined;
  for (const turn of turns) {
    const version = turn.versions.find((item) => item.runId === runId);
    if (version !== undefined) return { turn, version };
  }
  return undefined;
}

/** The note that ends the story when the next turn continued another version than the one shown. */
export interface BranchNote {
  /** The turn on the other branch. */
  readonly turnNumber: number;
  readonly firstRunId: string;
  /** The version of the turn above it that it continued. */
  readonly continued: TurnVersion;
}

export interface StoryPlan {
  readonly shown: ReadonlyArray<{ readonly turn: Turn; readonly version: TurnVersion }>;
  readonly branch: BranchNote | undefined;
}

/**
 * Which version of each turn the story shows, and where it stops. `chosen` holds a version picked for a turn (the
 * versions switcher, or the run in the URL); every other turn shows the version later turns continued, or its newest.
 */
export function storyPlan(turns: readonly Turn[], chosen: ReadonlyMap<number, string>): StoryPlan {
  const shown: Array<{ turn: Turn; version: TurnVersion }> = [];
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index]!;
    const next = turns[index + 1];
    const nextAsked = next?.versions[0]?.createdMs;
    const picked = turn.versions.find((version) => version.runId === chosen.get(turn.number));
    const version = picked ?? continuedVersion(turn, nextAsked) ?? turn.versions.at(-1)!;
    shown.push({ turn, version });
    if (next === undefined || nextAsked === undefined || Number.isNaN(nextAsked) || Number.isNaN(version.createdMs)) continue;
    if (version.createdMs > nextAsked) {
      const continued = continuedVersion(turn, nextAsked) ?? turn.versions[0]!;
      return { shown, branch: { turnNumber: next.number, firstRunId: next.versions[0]!.runId, continued } };
    }
  }
  return { shown, branch: undefined };
}

/** The newest version of `turn` made before `asked` (the next turn's first run): the one that turn continued. */
function continuedVersion(turn: Turn, asked: number | undefined): TurnVersion | undefined {
  if (asked === undefined || Number.isNaN(asked)) return undefined;
  return turn.versions.filter((version) => !Number.isNaN(version.createdMs) && version.createdMs <= asked).at(-1);
}
