// The one name each run goes by (fork-name.ts branchName: "Branch 2 · Fork: content changed at Research", "Branch 1 · Original"), for
// the places that show runs away from their conversation: the Runs list, a conversation's history and the Compare
// pickers. Each thread is read once for its runs (which run each continued, in the order they were made); then each
// fork and replay, and the run each fork came from, for what the fork's edit changed. Reads that fail leave a run
// unnamed; the caller keeps its own words for it.

import { useStepName } from "./StepNames.js";
import { useEffect, useMemo, useState } from "react";
import type { StudioClient, StudioRunView, StudioThreadRun } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { turnsOf, type ConversationRun } from "../story/turn-model.js";
import { branchName } from "./fork-name.js";
import { forkEdits, forkUnchanged } from "./fork-edits.js";

interface Read {
  readonly threads: ReadonlyMap<string, readonly StudioThreadRun[]>;
  readonly views: ReadonlyMap<string, StudioRunView>;
}

/** Where a run stands in its conversation, and the one name it goes by there (fork-name.ts branchName). */
export interface BranchPlace {
  /** Its turn's number. */
  readonly turn: number;
  /** How many runs its turn has (1: no branches). */
  readonly branches: number;
  /** "Branch 2 · Fork: content changed at Research", "Branch 1 · Original"; "Original" alone for a turn with no branches. */
  readonly name: string;
}

/** Each run's place and name, from the conversation's runs (story/turn-model.ts turnsOf): the Runs list, the history and Compare name runs by it. */
export function branchPlaces(runs: readonly ConversationRun[], stepName?: (id: string) => string): ReadonlyMap<string, BranchPlace> {
  const places = new Map<string, BranchPlace>();
  for (const turn of turnsOf(runs)) {
    for (const version of turn.versions) {
      places.set(version.runId, { turn: turn.number, branches: turn.versions.length, name: branchName({ ...version, stepName }, turn.versions.length) });
    }
  }
  return places;
}

/** "Turn 1 · Branch 2 · Fork: content changed at Research", or "Turn 3" for a turn with no branches. */
export function turnBranchWords(place: BranchPlace): string {
  return place.branches > 1 ? `Turn ${place.turn} · ${place.name}` : `Turn ${place.turn}`;
}

const NONE: ReadonlyMap<string, BranchPlace> = new Map();
const AT_ONCE = 4;

/** Runs `work` on every item, at most four at a time. */
async function each<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => { while (next < items.length) await work(items[next++]!); };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, items.length) }, worker));
}

/**
 * Each run's place and name (by run id) on the threads given; `refresh` read again when it changes (a run was added).
 */
export function useBranchNames(threadIds: readonly string[], refresh = ""): ReadonlyMap<string, BranchPlace> {
  const { connection, epoch } = useConnection();
  const stepName = useStepName();
  const ids = [...new Set(threadIds.filter((id) => typeof id === "string" && id !== ""))].sort();
  const which = JSON.stringify(ids);
  const [read, setRead] = useState<{ readonly which: string; readonly connection: unknown; readonly epoch: number; readonly value: Read }>();
  useEffect(() => {
    if (ids.length === 0) return undefined;
    let live = true;
    // A read that throws before it starts is a failed read too.
    const call = <T,>(work: (api: StudioClient) => Promise<T>) => new Promise<T>((resolve) => { resolve(connection.call(work)); });
    void (async () => {
      const threads = new Map<string, readonly StudioThreadRun[]>();
      await each(ids, async (id) => {
        try {
          const thread = await call((api) => api.getThread(id));
          threads.set(id, Object.hasOwn(thread, "runs") && Array.isArray(thread.runs) ? thread.runs : []);
        } catch { /* unnamed */ }
      });
      const wanted = new Set<string>();
      for (const runs of threads.values()) {
        for (const run of runs) {
          if (run.relation !== "fork" && run.relation !== "replay") continue;
          wanted.add(run.id);
          if (run.relation === "fork" && typeof run.parentRunId === "string") wanted.add(run.parentRunId);
        }
      }
      const views = new Map<string, StudioRunView>();
      await each([...wanted], async (id) => {
        try { views.set(id, await call((api) => api.getRun(id))); } catch { /* named by its kind only */ }
      });
      if (live) setRead({ which, connection, epoch, value: { threads, views } });
    })();
    return () => { live = false; };
    // `which` names the threads; `refresh` asks for the same threads again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, epoch, which, refresh]);
  const value = read !== undefined && read.which === which && read.connection === connection && read.epoch === epoch ? read.value : undefined;
  return useMemo(() => value === undefined ? NONE : namesOf(value, stepName), [value, stepName]);
}

/** The places of every run on the threads read. */
export function namesOf({ threads, views }: Read, stepName?: (id: string) => string): ReadonlyMap<string, BranchPlace> {
  const places = new Map<string, BranchPlace>();
  for (const runs of threads.values()) {
    // The thread lists its runs in the order they were made, which is all the turns need (no times).
    const conversation = runs.map((run): ConversationRun => {
      const view = views.get(run.id);
      const lineage = view !== undefined && Object.hasOwn(view, "lineage") ? view.lineage : undefined;
      return {
        id: run.id, createdMs: Number.NaN, parentRunId: run.parentRunId, relation: run.relation, chat: run.chat,
        ...(lineage === undefined ? {} : { editedNodeIds: lineage.editedNodeIds, parentStep: lineage.parentStep,
          edits: forkEdits(view, views.get(lineage.parentRunId)), unchanged: forkUnchanged(view, views.get(lineage.parentRunId)) })
      };
    });
    for (const [id, place] of branchPlaces(conversation, stepName)) places.set(id, place);
  }
  return places;
}
