import { AsyncLocalStorage } from "node:async_hooks";
/**
 * For the `delete` of a store that can erase several records in one write: the function that does, given their ids. It answers the ids that were live and
 * that it erased; their text has left the operation log in the same write. `links: "keep"` leaves the links that name them, as `delete` does. It is known
 * by itself, not by a property (`CallsForRecords`), so a `delete` that stands in its place gets the records one by one.
 */
export const memoryEraseTogether = new WeakMap<
  object,
  (store: object, ids: readonly string[], links?: "cut" | "keep") => Promise<ReadonlySet<string>>
>();
/** The `deleteLink` and `redactMemoryOperations` of such a store: a verified erase in one write stands in for them too. */
export const memoryEraseSteps = new WeakSet<object>();
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * Records that are saved in one memory file at the same time share one write. Each write of the file reads, seals and replaces the whole document, so
 * the records that wait while one write runs go to disk together with the next one. A caller is told only when its own record is on disk. What a call
 * carries with it (whether it belongs to a dream, the clock of its run) stays with its own record: no record is written as another caller's.
 */

interface WaitingPut {
  /** Puts the record in the document that is being written. `again`: a write that held it failed, so it may be there already. */
  readonly apply: (again: boolean) => void;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  readonly until: number;
  /** Runs `work` as the call that put this record. */
  readonly asItsCall: <T>(work: () => T) => T;
}

export class SharedMemoryPuts {
  private readonly waiting: WaitingPut[] = [];
  private writing = false;

  /** `write` publishes the document once: it calls what it is given inside the lock of the file, or fails. Each record waits `timeoutMs` for that lock. */
  constructor(
    private readonly write: (
      apply: () => void,
      options: { readonly lockTimeoutMs: number },
    ) => Promise<void>,
    private readonly timeoutMs: number,
  ) {}

  private joining: Promise<unknown> = Promise.resolve();
  private lastTime = Number.NEGATIVE_INFINITY;
  /**
   * `record`, with a later time than the one before it: of two records that contradict each other the newer one counts, and two in one millisecond, or
   * after the clock was set back, would have no newer one. A clock set back by more than a day is taken as it is.
   */
  inOrder<T extends { readonly createdAt: string; readonly updatedAt: string }>(record: T): T {
    const now = Date.parse(record.createdAt);
    const follows = now > this.lastTime || this.lastTime - now > DAY_MS;
    this.lastTime = follows ? now : this.lastTime + 1;
    if (follows) return record;
    const time = new Date(this.lastTime).toISOString();
    return { ...record, createdAt: time, updatedAt: time };
  }

  /**
   * Settles when the record is on disk, or with the reason why it is not. `prepare` reads what the record needs and gives the change that puts it in the
   * document; the next record is prepared after it, so records are written in the order of the calls. It does not wait for the write of this one.
   */
  async put(prepare: () => Promise<(again: boolean) => void>): Promise<void> {
    const asItsCall = AsyncLocalStorage.snapshot();
    const joined = this.joining
      .then(prepare)
      .then((apply) => ({ onDisk: this.enqueue(apply, asItsCall) }));
    this.joining = joined.catch(() => undefined);
    await (await joined).onDisk;
  }

  private enqueue(apply: WaitingPut["apply"], asItsCall: WaitingPut["asItsCall"]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const until = performance.now() + this.timeoutMs;
      this.waiting.push({ apply, resolve, reject, until, asItsCall });
      if (!this.writing) void this.writeAll();
    });
  }

  private async writeAll(): Promise<void> {
    this.writing = true;
    while (this.waiting.length > 0) await this.writeOnce();
    this.writing = false;
  }

  private async writeOnce(): Promise<void> {
    const first = this.waiting[0]!;
    const together: WaitingPut[] = [];
    try {
      const applyAll = (): void => {
        together.push(...this.waiting.splice(0)); // all that came before the lock was taken
        for (const put of together) put.asItsCall(() => put.apply(false));
      };
      await first.asItsCall(() => this.write(applyAll, remaining(first)));
      for (const put of together) put.resolve();
    } catch (error) {
      // The lock was not taken, or the store refused before it: only the one that asked is told, and the next one asks for itself.
      if (together.length === 0) this.waiting.splice(this.waiting.indexOf(first), 1);
      if (together.length <= 1) return first.reject(error);
      // One of them can be the reason, so each is written alone, in order, and is told what happened to it.
      for (const put of together) {
        try {
          await put.asItsCall(() =>
            this.write(() => put.apply(true), { lockTimeoutMs: this.timeoutMs }),
          );
          put.resolve();
        } catch (reason) {
          put.reject(reason);
        }
      }
    }
  }
}

const remaining = (put: WaitingPut): { readonly lockTimeoutMs: number } => ({
  lockTimeoutMs: Math.max(0, put.until - performance.now()),
});
