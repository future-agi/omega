// The run graph and lineage of the dev store's own SQLite file behind the run store seam (runs/run-store-lineage.ts): the
// synchronous classes, unchanged, answering through promises. Without a run store URL these are the only ones.

import type { StudioRunLineage } from "@omega/studio-protocol";
import type { StudioRunGraph, StudioRunGraphStore } from "../drift/run-graphs.js";
import type { StudioRunGraphRecords, StudioRunLineageRecords } from "../runs/run-store-lineage.js";
import type { StudioLineageStore } from "./lineage-store.js";

export function sqliteRunGraphRecords(graphs: StudioRunGraphStore): StudioRunGraphRecords {
  return {
    record: async (graph: StudioRunGraph) => { graphs.record(graph); },
    get: async (runId: string) => graphs.get(runId)
  };
}

/** `lineage` is asked for at each call: the table is made on first use. */
export function sqliteRunLineageRecords(lineage: () => StudioLineageStore): StudioRunLineageRecords {
  return {
    record: async (runId: string, row: StudioRunLineage) => { lineage().record(runId, row); },
    get: async (runId: string) => lineage().get(runId),
    all: async () => lineage().all(),
    rootOf: async (runId: string) => lineage().rootOf(runId)
  };
}
