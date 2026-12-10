// A run's lineage and recorded graph, and the writes that carry them, behind async interfaces beside the run store's other
// records (run-store-records.ts). SQLite adapts the dev store's own tables unchanged (lineage/lineage-store.ts,
// drift/run-graphs.ts); Postgres keeps the same rows in the run store's schema, so a run's lineage and graph, a fork's link
// and a copied thread are read on every server that opens the database.

import type { JsonObject, WorkflowRunCreate } from "@omega/core";
import type { StudioRunLineage } from "@omega/studio-protocol";
import type { StudioRunGraph } from "../drift/run-graphs.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import type { StudioRunLink, StudioThreadRow } from "../threads/thread-store.js";
import type { StudioStoredRunPolicy } from "./durability.js";

/** Which graph each run started on. A run keeps the first one recorded. */
export interface StudioRunGraphRecords {
  record(graph: StudioRunGraph): Promise<void>;
  get(runId: string): Promise<StudioRunGraph | undefined>;
}

/** Where each run came from. A run keeps the first row recorded. */
export interface StudioRunLineageRecords {
  record(runId: string, lineage: StudioRunLineage): Promise<void>;
  get(runId: string): Promise<StudioRunLineage | undefined>;
  /** Every run's lineage, by run id: what thread views read their run trees from. */
  all(): Promise<ReadonlyMap<string, StudioRunLineage>>;
  /** The root of a chain that continues from `runId`: its own root, or itself when it came from no run. */
  rootOf(runId: string): Promise<string>;
}

/** What a fork writes for the run it started. */
export interface StudioForkRecord {
  readonly link: StudioRunLink;
  readonly policy?: StudioStoredRunPolicy;
  /** For a decision that carries on a waiting run, copy its webhook as part of the fork write. */
  readonly inheritWebhookFrom?: string;
  readonly lineage: StudioRunLineage;
  readonly graph?: StudioRunGraph;
  /** The request's Idempotency-Key, named for this run in the same transaction (the key must already be begun). */
  readonly idempotencyKey?: string;
  /** A managed revision's runtime: the writes are then made under its revision gate, and refused without its live admission. */
  readonly runtime?: RuntimeIdentity;
}

/** One run of a thread copy: the original's id, the copy's, and core's record of the copy when core holds one. */
export interface StudioThreadCopyRun {
  readonly from: string;
  readonly to: string;
  readonly core?: WorkflowRunCreate;
  /** Private tool-review literals to carry into the copy, not a copy of the interrupt row. */
  readonly toolReviewForms?: readonly string[];
}

/** A thread copy to write: every record of it commits in one transaction. */
export interface StudioThreadCopy {
  readonly thread: StudioThreadRow;
  readonly originalThreadId: string;
  readonly runs: readonly StudioThreadCopyRun[];
  /** A fork: the copied run that ends at this checkpoint (its source id), so later checkpoints are dropped and the run is paused there. */
  readonly fork?: { readonly runId: string; readonly checkpointId: string };
  /** The text of a stored JSON column with every original id named by the copy's. */
  readonly rewrite: (json: string) => string;
  /** The published request metadata of a copied run, ids renamed (undefined when the stored text publishes none). */
  readonly rewriteMetadata: (metadata: JsonObject) => JsonObject | undefined;
  /** The lineage of a copied run, from the original's (undefined when the original has none). */
  readonly lineageOf: (from: string, original: StudioRunLineage | undefined) => StudioRunLineage;
  /** The entry and time a copied run's link takes when the original has no link. */
  readonly entryId: string | null;
  readonly at: string;
}

/** The writes that span several records of one run: a fork's, and a thread copy's. */
export interface StudioForkRecords {
  /** The run's link, lineage and (given) graph in one transaction: all, or none. */
  recordFork(record: StudioForkRecord): Promise<void>;
  /** The copy's thread, runs, events, graphs, links, lineage and core's records in one transaction: all, or none. */
  copyThread(copy: StudioThreadCopy): Promise<void>;
}

