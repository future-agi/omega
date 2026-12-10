// A tiny in-process FIFO for read-modify-write file stores: each task starts after the previous one
// settled, and one task's failure never poisons the next. Cross-process writers are out of scope (a
// file store is single-writer by design); this exists because two saves started in the SAME process
// used to race on one temp file and fail with ENOENT, or read the same snapshot and lose an update.
export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
