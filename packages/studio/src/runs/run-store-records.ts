// The run store seam's records (A7 slice b): threads and their run links, the Idempotency-Key and write-key stores, and
// the run notice queue, behind async interfaces beside the run index and event log of runs/run-store.ts. SQLite adapts
// today's classes unchanged (sqlite-run-store-records.ts); Postgres stores the same rows so two replicas on one database
// see one thread list, one answer per key and one notice per attempt (postgres-run-threads.ts and its siblings).
//
// These are not part of StudioRunStore (runs/run-store.ts): a store that has them is a StudioRunRecordsStore, so the
// callers and tests that only need the run index and event log are unchanged.
//
// Not behind the seam yet (SQLite only): crons, Omega Agents sessions. Run policies and retention are on the Postgres store (postgres-run-policies.ts, postgres-run-retention.ts).

import type { JsonValue } from "@omega/core";
import type { StudioRunStore } from "./run-store.js";
import type { StudioAnnotationQueueStore } from "../annotation-queues/store.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import type { PostgresStudioInterruptStore } from "./postgres-interrupts.js";
import type { PostgresStudioRunDeletion } from "./postgres-run-delete.js";
import type { PostgresStudioRunPolicyStore } from "./postgres-run-policies.js";
import type { PostgresStudioRunRetention } from "./postgres-run-retention.js";
import type { StudioRunOwner, StudioRunNoticeRow } from "./run-index.js";
import type { StudioIdempotencyBegin, StudioIdempotentResource } from "../threads/idempotency.js";
import type { StudioWriteAnswerMatch, StudioWriteKeyBegin, StudioWriteReservation } from "../idempotency/write-keys.js";
import type { Transact } from "./postgres-connection.js";
import type { StagedReceipt } from "../receipts/receipt-log.js";
import type { StudioRunLink, StudioThreadRow } from "../threads/thread-store.js";
import type { StudioStoredRunPolicy } from "./durability.js";
import type { StudioRunEvaluation, StudioRunFeedback, StudioThreadTtl, StudioWebhookContext } from "@omega/studio-protocol";
import type { JsonObject } from "@omega/core";

/** Threads and the links from runs to them. A run's link order is its start order, on every replica. */
export interface StudioThreadsStore {
  create(row: StudioThreadRow): Promise<StudioThreadRow>;
  get(id: string): Promise<StudioThreadRow | undefined>;
  /** Every thread, oldest first. */
  list(): Promise<StudioThreadRow[]>;
  /**
   * `metadata` replaces the stored metadata; `mergeMetadata` computes it from the stored metadata inside the write, which lands only
   * while the row still holds what was read (threads/thread-store.ts update), so no concurrent update is lost.
   */
  update(id: string, update: {
    readonly name?: string; readonly metadata?: JsonObject; readonly mergeMetadata?: (stored: JsonObject) => JsonObject;
    readonly model?: string | null; readonly ttl?: StudioThreadTtl | null
  }, at: string): Promise<boolean>;
  /** Binds an unbound thread to the entry its first run ran; false when it is bound to another one. */
  bindEntry(id: string, entryId: string): Promise<boolean>;
  /** With `deletedAt`, a removed thread's id is recorded (recordDeletedId) in the same write: both, or neither. */
  delete(id: string, deletedAt?: string): Promise<boolean>;
  link(link: StudioRunLink): Promise<void>;
  linkOf(runId: string): Promise<StudioRunLink | undefined>;
  /** The thread cursor: equal strings mean no thread or run link changed in between, on any replica. */
  changeSignature(): Promise<string>;
  links(): Promise<StudioRunLink[]>;
  runsOf(threadId: string): Promise<string[]>;
  unlinkThread(threadId: string): Promise<void>;
  /**
   * A run's link, with the thread it creates (when `create` is given and the thread is missing) or binds (`bindEntry`,
   * an unbound thread), and the tracing project it was started into (`projectId`), in one write: all, or none (run-start's record). A
   * store whose run policies are rows of its own database (the Postgres store) writes `policy` in the same write; the SQLite store keeps
   * policies beside its other tables and ignores it.
   */
  recordRun(link: StudioRunLink, thread?: {
    readonly create?: StudioThreadRow; readonly bindEntry?: { readonly threadId: string; readonly entryId: string }; readonly projectId?: string
  }, policy?: StudioStoredRunPolicy): Promise<void>;
  /** A new thread and the links of the runs it holds from the start, in one write: all, or none (a thread import). */
  createWithLinks(row: StudioThreadRow, links: readonly StudioRunLink[]): Promise<void>;
  /** Records a deleted thread id so a caller-chosen id is never handed out again. */
  recordDeletedId(threadId: string, at: string): Promise<void>;
  deletedId(threadId: string): Promise<boolean>;
}

/** `Idempotency-Key` on run and thread writes (threads/idempotency.ts). */
export interface StudioIdempotencyKeys {
  begin(key: string, fingerprint: string): Promise<StudioIdempotencyBegin>;
  attach(key: string, resource: StudioIdempotentResource, resourceId: string): Promise<void>;
  complete(key: string, status: number): Promise<void>;
  abandon(key: string): Promise<void>;
  forget(resourceIds: readonly string[]): Promise<void>;
}

/**
 * `Idempotency-Key` on every other write (idempotency/write-keys.ts): the first answer is stored and replayed. `complete`
 * and `abandon` take the reservation `begin` returned and act only on that exact pending row (key, fingerprint and
 * created_at), so a stale reservation never completes or releases a newer one.
 */
export interface StudioWriteKeyStore {
  /** `leaseMs`: a key whose write is not in the key's transaction expires that long after its last `renew` (a store with shared keys), so a stopped server's key is taken over. */
  begin(key: string, fingerprint: string, leaseMs?: number): Promise<StudioWriteKeyBegin>;
  /** Keeps a leased pending key alive; false when the reservation is no longer the caller's. Absent: keys are not leased. */
  renew?(reservation: StudioWriteReservation, leaseMs: number): Promise<boolean>;
  complete(reservation: StudioWriteReservation, status: number, body: JsonValue, receiptId: string | null): Promise<void>;
  abandon(reservation: StudioWriteReservation): Promise<void>;
  /**
   * Runs `write` in one transaction that first checks, on the key's own row, that `reservation` is still the key's pending holder, and
   * refuses the write (409) when the key was taken over or released: the first holder's late store write never commits after a takeover.
   * Absent: keys are local to one server, and nothing takes them over.
   */
  fenced?<T>(reservation: StudioWriteReservation, write: (sql: Transact) => Promise<T>): Promise<T>;
  /**
   * Runs `body` so that the key, the keyed write's own run store statements and the key's completion commit or roll back
   * together (a store that keeps its keys beside its records). Absent: they are separate commits.
   */
  transact?<T>(body: () => Promise<T>): Promise<T>;
  /**
   * Inside `transact`: keeps the write's audit receipt, with its id and time already named, in the same transaction, so it
   * exists exactly when the write was kept. Absent: the receipt is appended before the write commits.
   */
  stageReceipt?(receipt: StagedReceipt): Promise<void>;
  /**
   * After the commit: hands each staged receipt to `deliver`, which appends it to the audit trail, then forgets it. `ids` limits it
   * to those receipts; `olderThanMs` to those the store itself staged more than that long ago (by its own clock, not the
   * caller's), so a receipt another server may still be delivering is left to it. A receipt is delivered once however many servers ask (its row is held while it is delivered); one whose
   * delivery failed stays staged for the next call. Returns how many it delivered.
   */
  deliverReceipts?(deliver: (receipt: StagedReceipt) => Promise<void>, only?: { readonly ids?: readonly string[]; readonly olderThanMs?: number }): Promise<number>;
  /**
   * A keyed write whose effect is outside the run store and whose answer is stored in a later commit (a thread seed) keeps its outcome,
   * fenced by `reservation` (409 once the key is no longer the caller's), after its effect is written and before its answer commits.
   * A retry with the key reads it back with keptOutcome (422 for another request's outcome) and answers it without writing the effect
   * again; forgetOutcome drops it once the answer is stored. Absent: keys are local to one server, and no outcome is kept.
   */
  keepOutcome?(reservation: StudioWriteReservation, status: number, body: JsonValue, receiptId: string | null): Promise<void>;
  keptOutcome?(key: string, fingerprint: string): Promise<StudioKeptWriteOutcome | undefined>;
  forgetOutcome?(reservation: StudioWriteReservation): Promise<void>;
  /**
   * Removes the stored answers `match` names, keeping each key with its status and fingerprint, so a replay is refused
   * (idempotency/write-keys.ts answerRemoved); answers how many. Absent: the keys are the SQLite file's (the Studio controls' keys).
   */
  removeAnswers?(match: StudioWriteAnswerMatch): Promise<number>;
}

/** The outcome a keyed write kept before its answer's commit (StudioWriteKeyStore.keepOutcome): its answer and the receipt that answer names. */
export interface StudioKeptWriteOutcome { readonly status: number; readonly body: JsonValue; readonly receiptId: string | null }

/** A notice to queue: its stored bytes are never changed afterwards. */
export interface StudioRunNoticeInsert {
  readonly noticeId: string;
  readonly attempt: number;
  readonly kind: "end" | "wait";
  readonly environment: string;
  readonly body: string;
  /** When it is queued: the start of its delivery window, and its first try. */
  readonly at: string;
}

/** The run notice queue (runs/run-index.ts StudioRunNotices): one row per run, attempt and kind. */
export interface StudioRunNoticeStore {
  /**
   * Queues a notice fenced on the run's owner (StudioRunOwnershipLost when `owner` no longer owns the run); the notice
   * id, or undefined when this run, attempt and kind already has one.
   */
  enqueue(runId: string, owner: StudioRunOwner, notice: StudioRunNoticeInsert): Promise<string | undefined>;
  forRun(runId: string): Promise<StudioRunNoticeRow[]>;
  get(noticeId: string): Promise<StudioRunNoticeRow | undefined>;
  /** Pending notices of this store's environment due by `now`, oldest first (none on a store without an environment). */
  due(now: string, limit: number): Promise<StudioRunNoticeRow[]>;
  /** `due`, and nobody is given these notices again before `until`: what servers that share the queue send from (the Postgres store). */
  take?(now: string, until: string, limit: number): Promise<StudioRunNoticeRow[]>;
  pendingCount(): Promise<number>;
  sent(noticeId: string, at: string, accepted: { readonly eventId: string | null; readonly webhookStatus: string | null }, status?: number): Promise<void>;
  rejected(noticeId: string, at: string, status: number, code: string): Promise<void>;
  retryLater(noticeId: string, nextTryAt: string, status: number | null, code: string): Promise<void>;
  expire(createdBefore: string, at: string): Promise<number>;
  capPending(max: number, at: string): Promise<number>;
  purge(settledBefore: string): Promise<number>;
  deleteForRun(runId: string): Promise<void>;
  /**
   * A store that queues run-end and wait notices itself (the Postgres store opened with run events) keeps the webhook and
   * context a run's request named, where its notice is built from them; the SQLite records keep them in the run policy.
   */
  setWebhook?(runId: string, webhook: { readonly webhook: string | null; readonly webhookContext: StudioWebhookContext | null }): Promise<void>;
  /** From now on an interrupted attempt was cut off by the server's shutdown (`error.code` `shutdown`), as StudioRunNotices.shutdown. */
  shutdown?(): void;
}

/** Who starts a chat turn on a thread: the server and process that hold the reservation, and the identity whose lease says it is alive. */
export interface StudioChatStartClaim {
  readonly threadId: string;
  readonly pid: number;
  readonly server: string;
  /** A legacy owner's replica incarnation (runs/replica-lease.ts): its lease decides whether the holder is alive; without one, the process probe does. */
  readonly incarnation?: RuntimeIdentity;
  /** A managed owner's runtime: the reservation is written under its current-admission revision gate, and its lease decides whether the holder is alive. */
  readonly runtime?: RuntimeIdentity;
}

/**
 * The chat start reservation of a store whose run rows are shared by several servers (the Postgres store): one transaction
 * reads the thread's reservation and runs and writes the reservation, so two servers never both start a turn on an idle
 * thread. The SQLite store has none: its reservation is the caller's own SQLite transaction (chat/send.ts).
 */
export interface StudioChatStarts {
  /**
   * Reserves the thread for `claim`; false (nothing written) when another live holder has it or the thread has a running or
   * queued run, or a run `heldLocally` says this server holds (it is cancelling or owes a rollback). A managed claim whose
   * revision is not its deployment's current admission with a live lease rejects with `Revision ownership lost`.
   */
  reserve(claim: StudioChatStartClaim, heldLocally?: (runId: string) => boolean): Promise<boolean>;
  /** Frees the thread's reservation when `server` holds it (a managed holder passes its runtime, so the delete runs in its deployment's revision lock). */
  release(threadId: string, server: string, runtime?: RuntimeIdentity): Promise<void>;
}

/** The evaluations of runs (runs/evaluations.ts), each kept under the run it scores. */
export interface StudioRunEvaluationStore {
  /** The evaluation stored under `id` for the run, if any. */
  get(runId: string, id: string): Promise<StudioRunEvaluation | undefined>;
  /**
   * Stores the evaluation unless one is stored under its id (a keyed evaluation run again); returns the one stored. `held` is the write
   * key's reservation: a store with shared keys refuses (409) to store once the key has been taken over from it.
   */
  saveOnce(evaluation: StudioRunEvaluation, held?: StudioWriteReservation): Promise<StudioRunEvaluation>;
  /** The run's evaluations, newest first. */
  list(runId: string): Promise<StudioRunEvaluation[]>;
}

/** Where a page of feedback ended: the next one goes on after it. */
export interface StudioRunFeedbackPosition { readonly createdAt: string; readonly position: number }
export interface StudioRunFeedbackPage { readonly items: readonly StudioRunFeedback[]; readonly last: StudioRunFeedbackPosition | undefined; readonly more: boolean }
export type StudioRunFeedbackScores = ReadonlyMap<string, readonly Pick<StudioRunFeedback, "key" | "score">[]>;

/** The feedback people left on runs (runs/feedback.ts), each kept with its run and deleted with it. */
export interface StudioRunFeedbackStore {
  /** Stores the item, unless its run holds `limit` items already ("full") or is not there any more ("gone"). */
  save(item: StudioRunFeedback, limit: number): Promise<"saved" | "full" | "gone">;
  /** One page, newest first. */
  page(runId: string, options: { readonly key?: string; readonly limit: number; readonly after?: StudioRunFeedbackPosition }): Promise<StudioRunFeedbackPage>;
  /** The scores left on these runs, by run id. */
  scoresFor(runIds: readonly string[]): Promise<StudioRunFeedbackScores>;
  get(runId: string, id: string): Promise<StudioRunFeedback | undefined>;
  remove(runId: string, id: string): Promise<void>;
  /** Runs with an item for the key, and with that value (compared as text) when one is given. */
  runsWith(key: string, value?: string): Promise<ReadonlySet<string>>;
}

/** The records a store keeps beside the run index and event log. */
export interface StudioRunRecords {
  readonly threads: StudioThreadsStore;
  readonly idempotency: StudioIdempotencyKeys;
  readonly writeKeys: StudioWriteKeyStore;
  readonly notices: StudioRunNoticeStore;
  /** Only a store with run rows shared by several servers has one (the Postgres store). */
  readonly chatStarts?: StudioChatStarts;
  /** The shared interrupt rows and the one-transaction thread and run delete: a store on another database (the Postgres store) has them; the SQLite store keeps both in its own file. */
  readonly interrupts?: PostgresStudioInterruptStore;
  readonly deletion?: PostgresStudioRunDeletion;
  /** Only a store whose run rows are shared by several servers has them: each run's policy, and retention that deletes aged runs here (the Postgres store). */
  readonly policies?: PostgresStudioRunPolicyStore;
  readonly retention?: PostgresStudioRunRetention;
  /** Only a store whose run rows are shared by several servers keeps the evaluations of runs itself (the Postgres store); the SQLite store's are its file's (runs/evaluations-store.ts). */
  readonly evaluations?: StudioRunEvaluationStore;
  /** As `evaluations`: the SQLite store's feedback is its file's (runs/feedback-store.ts). */
  readonly feedback?: StudioRunFeedbackStore;
  /** As `evaluations`: the SQLite store's annotation queues are its file's (annotation-queues/store.ts). */
  readonly annotationQueues?: StudioAnnotationQueueStore;
}

/** A run store with threads, keys and notices: what the SQLite dev store (`records`) and the Postgres store are. */
export type StudioRunRecordsStore = StudioRunStore & StudioRunRecords;
