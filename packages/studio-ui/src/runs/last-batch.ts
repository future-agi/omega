// The runs that Run several inputs started last, for each project and agent (input/recall.ts recallList): one concern. Opening one of
// them leaves the sheet, so they are kept for this page visit and the sheet shows them again; another signed-in person does not get them.

import type { StudioRunView } from "@omega/studio-protocol/client";
import { onAccountChange } from "../connection/account.js";
import { runStatusLook, type StatusLook } from "../run/status.js";
import type { Json } from "../state/json-patch.js";

export interface Batch {
  readonly inputs: readonly Json[];
  readonly runs: readonly Pick<StudioRunView, "id" | "status">[];
}

const batches = new Map<string, Batch>();
onAccountChange(() => batches.clear());

export const lastBatch = (list: string): Batch | undefined => batches.get(list);
export function keepBatch(list: string, batch: Batch): void {
  batches.set(list, batch);
}

/** How the runs stand, in the words of the Runs page and the order they come up: "7 done, 3 waiting for you". */
export function batchWords(looks: readonly StatusLook[]): string {
  const counts = new Map<string, number>();
  for (const { word } of looks) counts.set(word, (counts.get(word) ?? 0) + 1);
  return [...counts]
    .map(([word, count]) => `${count} ${word.charAt(0).toLowerCase()}${word.slice(1)}`)
    .join(", ");
}

/** Each run's status now: what the change stream told of it, else what the start answered. */
export function batchLooks(
  batch: Batch,
  told: Readonly<Record<string, { readonly status: StudioRunView["status"] }>>,
): readonly StatusLook[] {
  return batch.runs.map((run) =>
    runStatusLook(Object.hasOwn(told, run.id) ? told[run.id]!.status : run.status),
  );
}
