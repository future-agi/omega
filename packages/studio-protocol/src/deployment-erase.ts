// DELETE /studio/v1/deployments/{deploymentId}/data: what a deployment's data erase answers. Counts and a fixed word only:
// it names no thread, path, role, schema or database. A failure is the `erase_incomplete` error, never a partial answer.

/** The answer to a deployment data erase: counts and a fixed word only. */
export interface StudioDeploymentErased {
  /** The deployment the request named (this server's own). */
  readonly deploymentId: string;
  readonly threadsDeleted: number;
  /** Threads a delete refused; any here is an `erase_incomplete: threads` failure instead of this answer. */
  readonly threadsKept: number;
  /** `erased`: the host's bridge database role and schema were dropped; `not_configured`: no host admin database file is set. */
  readonly bridgePostgres: "erased" | "not_configured";
}

/** Which store an `erase_incomplete` failure left unfinished. Closed: no caller ever parses the message to learn it. */
export const STUDIO_ERASE_INCOMPLETE_STORES = ["bridge_postgres", "threads"] as const;
/** One store name from `STUDIO_ERASE_INCOMPLETE_STORES`. */
export type StudioEraseIncompleteStore = (typeof STUDIO_ERASE_INCOMPLETE_STORES)[number];
/** The `details` of the 500 `erase_incomplete` error. */
export interface StudioEraseIncompleteDetails {
  readonly store: StudioEraseIncompleteStore;
}
