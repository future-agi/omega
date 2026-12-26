// What is deleted leaves the store's file too, not only its tables. Each connection overwrites what it deletes
// (`secure_delete`, as core's stores do on the same file). Older copies are then left in two places: in the write-ahead
// log until a checkpoint empties it, and in the free pages of a store that a version without the pragma wrote.
import type { SqliteConnection } from "./sqlite.js";

/** Several deletes one after another share one pass. */
const SOON_MS = 200;
const LONGEST_PAUSE_MS = 60_000;
/** A store up to this size is written anew once, as it opens; that takes well under a second. */
const REWRITE_MAX_BYTES = 64 * 1024 * 1024;
/** Of a larger one so many pages are given back at a time (some 20 ms), with a pause for the server's own work. */
const STEP_PAGES = 512;
const STEP_PAUSE_MS = 20;
/**
 * The application id in the file's header ("OmSt"): what was deleted before connections overwrote it has been cleared. A new
 * store has it from the start. It is no row and no table, so the schema and its version stay as they are.
 */
export const CLEARED_STORE = 0x4f6d5374;

/**
 * Gives freed pages back: incremental_vacuum when the store is incremental (exec steps it to the end; a prepared statement
 * would free one page per step), then a TRUNCATE checkpoint, so the file shrinks and its log is empty. Never waits for
 * another connection and never throws. False when somebody kept the log from being emptied: old copies may still be in it.
 */
export function giveBackFreedSpace(db: SqliteConnection): boolean {
  return withoutWaiting(db, () => {
    try {
      if (pragma(db, "auto_vacuum") === 2) db.exec("PRAGMA incremental_vacuum;");
    } catch {
      return false;
    }
    return emptyLog(db);
  });
}

/**
 * Once for a store of an older version, as it opens: clears what was deleted, or replaced by a newer copy, before connections
 * overwrote it. A larger store is left to {@link FreedSpace.clearOld}, and a busy one to the next time.
 */
export function clearOldDeletions(db: SqliteConnection, maxBytes = REWRITE_MAX_BYTES): void {
  try {
    if (
      pragma(db, "application_id") === CLEARED_STORE ||
      pragma(db, "page_count") * pragma(db, "page_size") > maxBytes
    )
      return;
    if (
      withoutWaiting(db, () => {
        db.exec("VACUUM;");
        return emptyLog(db);
      })
    )
      db.exec(`PRAGMA application_id = ${CLEARED_STORE};`);
  } catch {
    /* the store works as it is */
  }
}

/** The passes after a person's deletes: soon, and again until the log could be emptied. */
export class FreedSpace {
  private timer: NodeJS.Timeout | undefined;
  private pause = SOON_MS;
  private old: NodeJS.Timeout | undefined;

  constructor(private readonly db: SqliteConnection) {}

  /** Call it with every delete, also inside its transaction: the pass runs after the commit. */
  soon(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pause = giveBackFreedSpace(this.db)
        ? SOON_MS
        : Math.min(LONGEST_PAUSE_MS, this.pause * 2);
      if (this.pause !== SOON_MS) this.soon();
    }, this.pause);
    this.timer.unref();
  }

  /**
   * A large store of an older version: its free pages, which hold nearly all of what was deleted before, are given back in small
   * steps while the server runs, and the rest after the next start. Single remains can stay in the gaps of pages that are in use,
   * until those are written again; only a store that is written anew has none. A large store that is not incremental cannot give
   * pages back: they keep what is in them until they are used again, so it is never marked as cleared.
   */
  clearOld(pause = STEP_PAUSE_MS): void {
    try {
      if (
        pragma(this.db, "application_id") === CLEARED_STORE ||
        pragma(this.db, "auto_vacuum") !== 2
      )
        return;
    } catch {
      return;
    }
    this.old = setTimeout(() => {
      let next = LONGEST_PAUSE_MS;
      try {
        const left = withoutWaiting(this.db, () => {
          this.db.exec(`PRAGMA incremental_vacuum(${STEP_PAGES});`);
          return pragma(this.db, "freelist_count");
        });
        if (left > 0) next = STEP_PAUSE_MS;
        else if (withoutWaiting(this.db, () => emptyLog(this.db))) {
          this.db.exec(`PRAGMA application_id = ${CLEARED_STORE};`);
          return;
        }
      } catch {
        /* somebody writes: later */
      }
      this.clearOld(next);
    }, pause);
    this.old.unref();
  }

  /** Before the connection closes: a pass that waits is done now. */
  close(): void {
    clearTimeout(this.old);
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    giveBackFreedSpace(this.db);
  }
}

function emptyLog(db: SqliteConnection): boolean {
  try {
    return Number(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy ?? 0) === 0;
  } catch {
    return false;
  }
}

function withoutWaiting<T>(db: SqliteConnection, work: () => T): T {
  const timeout = pragma(db, "busy_timeout", "timeout");
  db.exec("PRAGMA busy_timeout = 0;");
  try {
    return work();
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout};`);
  }
}

function pragma(db: SqliteConnection, name: string, column = name): number {
  return Number(db.prepare(`PRAGMA ${name}`).get()?.[column] ?? 0);
}
