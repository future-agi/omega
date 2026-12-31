// What retention keeps or deletes together: one concern, the rule both stores share (store/retention.ts and
// runs/postgres-run-retention.ts). A chat is one thing: its turns build on each other, so it is kept or goes as a whole, and
// its age is the age of its newest turn. A run that belongs to no chat is judged by itself. A chat with a turn that retention
// never deletes (one with work ahead of it, or an Omega Agents turn) is kept whole.

/** The part of a run that decides. */
export interface RetentionRun {
  readonly id: string;
  readonly status: string;
  readonly updatedAt: string;
}

/** The runs of one chat, or one run without a chat. */
export interface RetentionGroup {
  readonly threadId: string | null;
  readonly runIds: readonly string[];
  /** The latest change of any of its runs. */
  readonly updatedAt: string;
}

/** The latest of the runs' times; undefined without a run. */
export function newestUpdate(runs: readonly RetentionRun[]): string | undefined {
  let newest: string | undefined;
  for (const run of runs)
    if (newest === undefined || run.updatedAt > newest) newest = run.updatedAt;
  return newest;
}

/**
 * The chats and the single runs that may go, the oldest first. `mayGo` says whether a run by itself may be deleted at all;
 * a chat with one that may not is left out.
 */
export function retentionGroups(
  runs: readonly RetentionRun[],
  threadOf: ReadonlyMap<string, string>,
  mayGo: (run: RetentionRun) => boolean,
): RetentionGroup[] {
  const groups: RetentionGroup[] = [];
  const chats = new Map<string, RetentionRun[]>();
  for (const run of runs) {
    const threadId = threadOf.get(run.id);
    if (threadId === undefined) {
      if (mayGo(run)) groups.push({ threadId: null, runIds: [run.id], updatedAt: run.updatedAt });
      continue;
    }
    const chat = chats.get(threadId);
    if (chat === undefined) chats.set(threadId, [run]);
    else chat.push(run);
  }
  for (const [threadId, chat] of chats) {
    if (chat.every(mayGo))
      groups.push({ threadId, runIds: chat.map((run) => run.id), updatedAt: newestUpdate(chat)! });
  }
  return groups.sort(
    (a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.runIds[0]!.localeCompare(b.runIds[0]!),
  );
}

/** How many runs these groups hold. */
export function runsIn(groups: readonly RetentionGroup[]): number {
  return groups.reduce((count, group) => count + group.runIds.length, 0);
}
