// How the conversations list names a conversation's runs (STUDIO-10X §4: a run is a turn; a re-run of a turn is a
// version): one concern, pure. The runs come oldest first and are grouped exactly as the story groups them
// (story/turn-model.ts): a run started from its agent is "Turn N"; a run forked or replayed from another (Retry this
// step, Edit output and fork, Run this turn again) is a branch of that run's turn, "Branch k" (the word the turn's
// branch switcher uses), drawn under the run it came from (run-tree/run-tree.ts). Its title says the whole of it with the
// one name a branch goes by ("Turn 3 · Branch 2 of 3 · Fork"). The list holds no record of what a fork changed, so it
// names the kind only until the row has read the fork's record; then railTitle names it as its row does ("Turn 3 · Branch
// 2 of 3 · Fork: content changed at Research"). No run id is ever a label or a title (calm rule 9).
//
// One noun for a run that continues another: branch. A turn that has branches names every run of it "Turn 3 · Branch k"
// (the header's and the history's words), the original Branch 1; a turn with one run stays "Turn 3". Counts say it the
// same way: "3 turns · 3 branches", never a branch counted as a turn.

import { runTree, type TreeRow, type TreeRun } from "../run-tree/run-tree.js";
import { branchWord, listedTurns, versionName, type ChatPlace, type Turn, type TurnVersion } from "../story/turn-model.js";

/** A run as the list holds it: with where its message stands, in a chat. */
export type ListRun = TreeRun & { readonly chat?: ChatPlace | undefined };

export type RailTurnRow<R extends ListRun> = TreeRow<R> & {
  /** "Turn 3" for a turn with one run, "Turn 3 · Branch 2" for a run of a turn that has branches. */
  readonly label: string;
  /** The words the conversations list row shows: the label, and "Original" after the as-written branch of a turn that has branches ("Turn 3 · Branch 1 · Original"). */
  readonly rowName: string;
  /** "Turn 3", or "Turn 3 · Branch 2 of 3 · Fork" (and "Turn 3 · Branch 1 of 3 · Original" for a turn with branches). */
  readonly title: string;
  /** The branch it came from, on a turn that has branches. */
  readonly parentNumber?: number | undefined;
  /** "Turn 3 · Branch 2 of 3": where it sits among its turn's branches, on a turn that has branches. */
  readonly place?: string | undefined;
};

/** The runs as the list shows them: in tree order, each named by its turn and version. */
export function railTurnRows<R extends ListRun>(runs: readonly R[]): RailTurnRow<R>[] {
  // The list holds no times; its order is the order the runs were made, which is all turnsOf needs.
  const turns = listedTurns(runs);
  const place = new Map<string, { readonly turn: Turn; readonly version: TurnVersion }>();
  for (const turn of turns) for (const version of turn.versions) place.set(version.runId, { turn, version });
  // A message edited or answered again names no run that it came from: it stands under the one it is a branch of.
  const placed = runs.map((run) => {
    const { turn, version } = place.get(run.id)!;
    const from = version.relation === "edit" || version.relation === "retry" ? turn.versions[(version.parentNumber ?? 1) - 1]?.runId : undefined;
    return from === undefined ? run : { ...run, parentRunId: from };
  });
  return runTree(placed).map((run) => {
    const at = place.get(run.id)!;
    const turn = `Turn ${at.turn.number}`;
    if (at.turn.versions.length < 2) return { ...run, label: turn, rowName: turn, title: turn };
    const where = `${turn} · ${branchWord(at.version.number, at.turn.versions.length)}`;
    const label = `${turn} · Branch ${at.version.number}`;
    const rowName = ["as-written", "edit", "retry"].includes(at.version.relation) ? `${label} · ${versionName(at.version)}` : label;
    return { ...run, parentNumber: at.version.parentNumber, place: where, label, rowName, title: `${where} · ${versionName(at.version)}` };
  });
}

/**
 * A row's title once the page has read the run's full name (the words its row shows: "Fork: content changed at Research",
 * fork/fork-name.ts), so the tooltip and the row say one name: "Turn 3 · Branch 2 of 3 · Fork: content changed at Research".
 */
export function railTitle(row: Pick<RailTurnRow<ListRun>, "title" | "place">, name: string | undefined): string {
  return name === undefined || row.place === undefined ? row.title : `${row.place} · ${name}`;
}

/** How many turns a conversation has, and how many branches (the runs of the turns that have more than one; 0 when none do). */
export function threadCounts(runs: readonly ListRun[]): { readonly turns: number; readonly branches: number } {
  const turns = listedTurns(runs);
  return { turns: turns.length, branches: turns.reduce((sum, turn) => sum + (turn.versions.length > 1 ? turn.versions.length : 0), 0) };
}

/** "3 turns · 3 branches", or "1 turn" when nothing branched. */
export function countWords(counts: { readonly turns: number; readonly branches: number }): string {
  const turns = `${counts.turns} ${counts.turns === 1 ? "turn" : "turns"}`;
  return counts.branches > 0 ? `${turns} · ${counts.branches} ${counts.branches === 1 ? "branch" : "branches"}` : turns;
}
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
export const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
export const shortId = (id: string) => id.replace(/^workflow_run_/, "").slice(0, 8);
export const own = (value: unknown, key: string): unknown => typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
export function ownOf<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}
