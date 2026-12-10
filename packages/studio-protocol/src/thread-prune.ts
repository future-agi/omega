import { StudioProtocolError } from "./errors.js";
import type { StudioThreadDeleted } from "./thread.js";
import type { StudioOperation } from "./conformance/openapi.js";
import type { StudioJsonSchema } from "./conformance/json-schema.js";

/** The most thread ids one prune request may name. */
export const STUDIO_THREAD_PRUNE_MAX_IDS = 1000;
/** `delete` removes each thread whole; `keep_latest` keeps each thread and its newest checkpoint and removes older checkpoints. */
export type StudioThreadPruneStrategy = "delete" | "keep_latest";
export const STUDIO_THREAD_PRUNE_STRATEGIES: readonly StudioThreadPruneStrategy[] = ["delete", "keep_latest"];

export interface StudioThreadPruneRequest {
  readonly threadIds: readonly string[];
  /** Omitted requests use delete. */
  readonly strategy?: StudioThreadPruneStrategy;
  /**
   * ISO-8601 instant. When set, the server prunes a thread (either strategy) only if its last activity is strictly before it;
   * a thread updated at or after it is kept and skipped as `thread_changed`.
   * A thread whose last run has no readable summary is kept too (fail closed). A thread whose deletion an earlier
   * attempt already committed (native thread forgotten, fence kept) skips the age test, so retrying the same prune finishes it.
   */
  readonly updatedBefore?: string;
}
/** One thread kept by `keep_latest`: its newest checkpoint stays, older checkpoints are removed. */
export interface StudioThreadPruned {
  readonly threadId: string;
  /** The checkpoint the thread keeps as its state; null for a thread with no checkpoint. */
  readonly checkpointId: string | null;
  /** Older runs of the thread removed with their checkpoints. */
  readonly deletedRunIds: readonly string[];
  /**
   * Older runs kept with their checkpoints: a run that is waiting or paused (it can still go on from them), or a run the
   * project's own run store holds.
   */
  readonly keptRunIds: readonly string[];
  /** Checkpoints removed: those of the deleted runs and the older checkpoints of the newest run. */
  readonly removedCheckpoints: number;
  /** Checkpoints the thread still has: the newest one plus those of the kept runs (and all of the newest run's when it is waiting). */
  readonly keptCheckpoints: number;
}

/**
 * Why a thread was left as it was. `checkpoint_not_prunable` (keep_latest only): the thread's checkpoints live with the
 * agent's own process (a bridge entry) or in an append-only Omega Agents session, so Studio cannot trim them.
 */
export type StudioThreadPruneSkipCode = "thread_not_found" | "thread_busy" | "thread_changed" | "checkpoint_not_prunable";

export interface StudioThreadPruneResult {
  /** Threads deleted by `delete`; empty for `keep_latest`. */
  readonly deleted: readonly StudioThreadDeleted[];
  readonly skipped: readonly { readonly threadId: string; readonly code: StudioThreadPruneSkipCode }[];
  /** deleted.length for `delete`; pruned.length for `keep_latest`. */
  readonly prunedCount: number;
  /** Present for `keep_latest` only: the threads kept, in request order. */
  readonly pruned?: readonly StudioThreadPruned[];
  /** Threads that were deleted or kept but whose receipt could not be written, in request order. Absent when every receipt was written. */
  readonly receiptFailed?: readonly string[];
}

const ISO_INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;

/** Validate the whole batch before any thread is touched. Refusals never echo caller-supplied ids. */
export function parseStudioThreadPrune(value: unknown): Required<Pick<StudioThreadPruneRequest, "threadIds" | "strategy">> & Pick<StudioThreadPruneRequest, "updatedBefore"> {
  const invalid = (field?: string): never => {
    throw new StudioProtocolError("invalid_request", "Prune requires 1 to 1000 distinct nonempty thread ids and strategy delete or keep_latest, and an optional ISO-8601 updatedBefore.",
      400, field === undefined ? undefined : { field });
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid();
  if (Object.keys(value).some(key => key !== "threadIds" && key !== "strategy" && key !== "updatedBefore")) return invalid();
  const body = value as Record<string, unknown>;
  const strategy = Object.hasOwn(body, "strategy") ? body.strategy : "delete";
  if (strategy !== "delete" && strategy !== "keep_latest") return invalid("strategy");
  const updatedBefore = Object.hasOwn(body, "updatedBefore") ? body.updatedBefore : undefined;
  if (Object.hasOwn(body, "updatedBefore") && (typeof updatedBefore !== "string" || !ISO_INSTANT.test(updatedBefore) || !Number.isFinite(Date.parse(updatedBefore)))) return invalid("updatedBefore");
  const ids = Object.hasOwn(body, "threadIds") ? body.threadIds : undefined;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > STUDIO_THREAD_PRUNE_MAX_IDS) return invalid("threadIds");
  const threadIds: string[] = [];
  for (let index = 0; index < ids.length; index++) {
    const id: unknown = Object.hasOwn(ids, index) ? ids[index] : undefined;
    if (typeof id !== "string" || id.length === 0) return invalid("threadIds");
    // Every id must survive the per-thread DELETE authorization path encoding.
    try { encodeURIComponent(id); } catch { return invalid("threadIds"); }
    threadIds.push(id);
  }
  if (new Set(threadIds).size !== threadIds.length) return invalid("threadIds");
  return updatedBefore === undefined ? { threadIds, strategy } : { threadIds, strategy, updatedBefore: updatedBefore as string };
}

export const STUDIO_THREAD_PRUNE_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioThreadPruneRequest: {
    type: "object", additionalProperties: false, required: ["threadIds"], properties: {
      threadIds: { type: "array", minItems: 1, maxItems: STUDIO_THREAD_PRUNE_MAX_IDS, items: { type: "string", minLength: 1 }, description: "Distinct thread ids in processing order; duplicates are refused." },
      strategy: { type: "string", enum: ["delete", "keep_latest"], default: "delete",
        description: "delete removes each thread whole; keep_latest keeps each thread and its newest checkpoint and removes older checkpoints." },
      updatedBefore: { type: "string", format: "date-time", description: "ISO-8601 instant. A thread whose last activity is not strictly before it is kept and skipped as thread_changed; the check and the delete happen in one admission. Omitted: no age check." }
    }
  },
  StudioThreadPruneResult: {
    type: "object", additionalProperties: false, required: ["deleted", "skipped", "prunedCount"], properties: {
      deleted: { type: "array", items: { $ref: "#/components/schemas/StudioThreadDeleted" } },
      skipped: { type: "array", items: { type: "object", additionalProperties: false, required: ["threadId", "code"], properties: {
        threadId: { type: "string" }, code: { type: "string", enum: ["thread_not_found", "thread_busy", "thread_changed", "checkpoint_not_prunable"] }
      } } },
      prunedCount: { type: "integer", minimum: 0, maximum: STUDIO_THREAD_PRUNE_MAX_IDS },
      pruned: { type: "array", items: { $ref: "#/components/schemas/StudioThreadPruned" }, description: "keep_latest only: the threads kept, in request order." },
      receiptFailed: { type: "array", items: { type: "string" }, description: "Threads deleted or kept whose receipt could not be written, in request order; absent when every receipt was written." }
    }
  },
  StudioThreadPruned: {
    type: "object", additionalProperties: false,
    required: ["threadId", "checkpointId", "deletedRunIds", "keptRunIds", "removedCheckpoints", "keptCheckpoints"], properties: {
      threadId: { type: "string" },
      checkpointId: { type: ["string", "null"], description: "The checkpoint the thread keeps as its state; null when it has none." },
      deletedRunIds: { type: "array", items: { type: "string" }, description: "Older runs removed with their checkpoints." },
      keptRunIds: { type: "array", items: { type: "string" }, description: "Older runs kept with their checkpoints: waiting or paused runs, or runs the project's own run store holds." },
      removedCheckpoints: { type: "integer", minimum: 0 },
      keptCheckpoints: { type: "integer", minimum: 0 }
    }
  }
};
export const STUDIO_THREAD_PRUNE_OPERATIONS: readonly StudioOperation[] = [{
  operationId: "pruneThreads", method: "post", path: "/studio/v1/threads/prune", tag: "Threads",
  summary: "Prunes up to 1000 threads independently in request order, skipping busy, missing, unauthorized or (with updatedBefore) changed threads; a failure part way through the batch keeps the earlier changes, and its error does not name them: list the threads to see which remain. delete removes each thread; keep_latest keeps each thread and its newest checkpoint and removes older checkpoints.",
  parameters: [], requestBody: "StudioThreadPruneRequest", responses: {
    200: { description: "Pruned and skipped threads, each in request order; prunedCount equals deleted.length (delete) or pruned.length (keep_latest). Unauthorized ids are indistinguishable from missing ids.", body: "StudioThreadPruneResult" },
    400: { description: "invalid_request: malformed ids, unknown fields, unsupported strategy (details.field strategy) or a malformed updatedBefore (details.field updatedBefore). Ids are not echoed.", body: "StudioErrorBody" },
    401: { description: "No valid token: open Studio from the link omega dev printed.", body: "StudioErrorBody" },
    403: { description: "The Host or Origin is not this local server or an allowed origin.", body: "StudioErrorBody" },
    413: { description: "The body exceeds the server's limit.", body: "StudioErrorBody" }
  }
}];
