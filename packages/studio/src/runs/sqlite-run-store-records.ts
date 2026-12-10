// The SQLite records behind the run store seam (runs/run-store-records.ts): today's thread store, idempotency stores and
// notice queue, unchanged. Each method calls the SQLite class at once, so its statement runs at the same point and under
// the same rules as before; only its result (or its error) arrives as a promise. `enqueue` is new: one owner-fenced write.

import type { StudioWriteKeys } from "../idempotency/write-keys.js";
import { sqliteWrite, type SqliteConnection } from "../store/sqlite.js";
import { ownRuntime, runtimeKey } from "../store/revision-ownership.js";
import type { StudioIdempotencyStore } from "../threads/idempotency.js";
import { recordDeletedThreadId, threadIdDeleted } from "../threads/deleted-thread-ids.js";
import { sqliteRunProjectMap } from "../projects/run-projects.js";
import type { StudioThreadStore } from "../threads/thread-store.js";
import { insertNotice, StudioRunOwnershipLost, type StudioRunNotices, type StudioRunOwner } from "./run-index.js";
import type {
  StudioIdempotencyKeys, StudioRunNoticeInsert, StudioRunNoticeStore, StudioRunRecords, StudioThreadsStore, StudioWriteKeyStore
} from "./run-store-records.js";

/** Runs `body` now; its value or its throw is handed back as a promise. */
function now<T>(body: () => T): Promise<T> {
  try {
    return Promise.resolve(body());
  } catch (error) {
    return Promise.reject(error);
  }
}

export class SqliteStudioThreadsStore implements StudioThreadsStore {
  constructor(private readonly sqlite: StudioThreadStore, private readonly db: SqliteConnection) {}

  create: StudioThreadsStore["create"] = (row) => now(() => this.sqlite.create(row));
  get: StudioThreadsStore["get"] = (id) => now(() => this.sqlite.get(id));
  list: StudioThreadsStore["list"] = () => now(() => this.sqlite.list());
  update: StudioThreadsStore["update"] = (id, update, at) => now(() => this.sqlite.update(id, update, at));
  bindEntry: StudioThreadsStore["bindEntry"] = (id, entryId) => now(() => this.sqlite.bindEntry(id, entryId));
  delete: StudioThreadsStore["delete"] = (id, deletedAt) => now(() => sqliteWrite(this.db, () => {
    const gone = this.sqlite.delete(id);
    if (gone && deletedAt !== undefined) recordDeletedThreadId(this.db, id, deletedAt);
    return gone;
  }));
  link: StudioThreadsStore["link"] = (link) => now(() => this.sqlite.link(link));
  recordRun: StudioThreadsStore["recordRun"] = (link, thread) => now(() => sqliteWrite(this.db, () => {
    if (thread?.create !== undefined && this.sqlite.get(thread.create.id) === undefined) this.sqlite.create(thread.create);
    else if (thread?.bindEntry !== undefined) this.sqlite.bindEntry(thread.bindEntry.threadId, thread.bindEntry.entryId);
    this.sqlite.link(link);
    if (thread?.projectId !== undefined) sqliteRunProjectMap(this.db).tag(link.runId, thread.projectId);
  }));
  createWithLinks: StudioThreadsStore["createWithLinks"] = (row, links) => now(() => sqliteWrite(this.db, () => {
    this.sqlite.create(row);
    for (const link of links) this.sqlite.link(link);
  }));
  linkOf: StudioThreadsStore["linkOf"] = (runId) => now(() => this.sqlite.linkOf(runId));
  changeSignature: StudioThreadsStore["changeSignature"] = () => now(() => this.sqlite.changeSignature());
  links: StudioThreadsStore["links"] = () => now(() => this.sqlite.links());
  runsOf: StudioThreadsStore["runsOf"] = (threadId) => now(() => this.sqlite.runsOf(threadId));
  unlinkThread: StudioThreadsStore["unlinkThread"] = (threadId) => now(() => this.sqlite.unlinkThread(threadId));
  recordDeletedId: StudioThreadsStore["recordDeletedId"] = (threadId, at) => now(() => recordDeletedThreadId(this.db, threadId, at));
  deletedId: StudioThreadsStore["deletedId"] = (threadId) => now(() => threadIdDeleted(this.db, threadId));
}

export class SqliteStudioIdempotencyKeys implements StudioIdempotencyKeys {
  constructor(private readonly sqlite: StudioIdempotencyStore) {}

  begin: StudioIdempotencyKeys["begin"] = (key, fingerprint) => now(() => this.sqlite.begin(key, fingerprint));
  attach: StudioIdempotencyKeys["attach"] = (key, resource, resourceId) => now(() => this.sqlite.attach(key, resource, resourceId));
  complete: StudioIdempotencyKeys["complete"] = (key, status) => now(() => this.sqlite.complete(key, status));
  abandon: StudioIdempotencyKeys["abandon"] = (key) => now(() => this.sqlite.abandon(key));
  forget: StudioIdempotencyKeys["forget"] = (resourceIds) => now(() => this.sqlite.forget(resourceIds));
}

export class SqliteStudioWriteKeyStore implements StudioWriteKeyStore {
  constructor(private readonly sqlite: StudioWriteKeys) {}

  begin: StudioWriteKeyStore["begin"] = (key, fingerprint) => now(() => this.sqlite.begin(key, fingerprint));
  complete: StudioWriteKeyStore["complete"] = (reservation, status, body, receiptId) =>
    now(() => this.sqlite.complete(reservation, status, JSON.stringify(body), receiptId));
  abandon: StudioWriteKeyStore["abandon"] = (reservation) => now(() => this.sqlite.abandon(reservation));
}

export class SqliteStudioRunNoticeStore implements StudioRunNoticeStore {
  constructor(private readonly sqlite: StudioRunNotices, private readonly db: SqliteConnection) {}

  /** One write: the owner fence (attempt and runtime, as every owner write of the index), then the insert (for the run's attempt) unless queued. */
  enqueue(runId: string, owner: StudioRunOwner, notice: StudioRunNoticeInsert): Promise<string | undefined> {
    return now(() => sqliteWrite(this.db, () => {
      if (this.db.prepare("SELECT 1 AS owned FROM studio_runs WHERE id = ? AND owner_attempt = ? AND owner_runtime IS ?")
        .get(runId, owner.attempt, runtimeKey(ownRuntime(owner))) === undefined) throw new StudioRunOwnershipLost(runId);
      return insertNotice(this.db, runId, notice);
    }));
  }
  forRun: StudioRunNoticeStore["forRun"] = (runId) => now(() => this.sqlite.forRun(runId));
  get: StudioRunNoticeStore["get"] = (noticeId) => now(() => this.sqlite.get(noticeId));
  due: StudioRunNoticeStore["due"] = (at, limit) => now(() => this.sqlite.due(at, limit));
  pendingCount: StudioRunNoticeStore["pendingCount"] = () => now(() => this.sqlite.pendingCount());
  sent: StudioRunNoticeStore["sent"] = (noticeId, at, accepted, status) => now(() => this.sqlite.sent(noticeId, at, accepted, status));
  rejected: StudioRunNoticeStore["rejected"] = (noticeId, at, status, code) => now(() => this.sqlite.rejected(noticeId, at, status, code));
  retryLater: StudioRunNoticeStore["retryLater"] = (noticeId, nextTryAt, status, code) => now(() => this.sqlite.retryLater(noticeId, nextTryAt, status, code));
  expire: StudioRunNoticeStore["expire"] = (createdBefore, at) => now(() => this.sqlite.expire(createdBefore, at));
  capPending: StudioRunNoticeStore["capPending"] = (max, at) => now(() => this.sqlite.capPending(max, at));
  purge: StudioRunNoticeStore["purge"] = (settledBefore) => now(() => this.sqlite.purge(settledBefore));
  deleteForRun: StudioRunNoticeStore["deleteForRun"] = (runId) => now(() => this.sqlite.deleteForRun(runId));
}

/** The SQLite dev store's records behind the seam. */
export class SqliteStudioRunRecords implements StudioRunRecords {
  readonly threads: SqliteStudioThreadsStore;
  readonly idempotency: SqliteStudioIdempotencyKeys;
  readonly writeKeys: SqliteStudioWriteKeyStore;
  readonly notices: SqliteStudioRunNoticeStore;

  constructor(parts: {
    readonly db: SqliteConnection; readonly threads: StudioThreadStore; readonly idempotency: StudioIdempotencyStore;
    readonly writeKeys: StudioWriteKeys; readonly notices: StudioRunNotices;
  }) {
    this.threads = new SqliteStudioThreadsStore(parts.threads, parts.db);
    this.idempotency = new SqliteStudioIdempotencyKeys(parts.idempotency);
    this.writeKeys = new SqliteStudioWriteKeyStore(parts.writeKeys);
    this.notices = new SqliteStudioRunNoticeStore(parts.notices, parts.db);
  }
}
