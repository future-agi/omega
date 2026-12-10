/**
 * One run's record of its memory writes, so a write whose outcome is unknown is never reported as done.
 *
 * A `memory_remember` call that reaches the store either ends stored (on disk, read back), refused before
 * anything was written, or with an UNKNOWN outcome: the write failed after it started, could not be
 * confirmed, or core's tool timeout gave up on it (at any point, even while it only waited for a lock). An
 * unknown outcome is an uncommitted effect, like a file write cut off by a cancel: the run is never reported as
 * `completed`, the named session is marked `interrupted` naming the call, so a later run sees it instead of a
 * clean session, and every further memory write in the run is refused before it writes anything.
 */
export type MemoryWriteOutcome = "running" | "stored" | "refused" | "unknown";

const label = (callId: string) => `memory_remember:${callId}`.slice(0, 300);

/** Raised at the end of a run that would otherwise complete with memory writes of unknown outcome. */
export class MemoryWriteUnresolvedError extends Error {
  constructor(readonly calls: readonly string[]) {
    super(`Memory write${calls.length === 1 ? "" : "s"} with an unknown outcome: ${calls.join(", ")}. ` +
      "The note may or may not be stored, so this run is not reported as completed and its session is marked interrupted. " +
      "Recall it from a granted session to see what is on disk, then continue in a new session id.");
    this.name = "MemoryWriteUnresolvedError";
  }
}

export class MemoryWriteLedger {
  private readonly calls = new Map<string, MemoryWriteOutcome>();
  /** Calls whose result the model was given while their outcome was not known; never cleared. */
  private readonly unresolved = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  /** Set once a write was stopped while it ran (core's tool timeout, a cancel or the deadline); never cleared. */
  private stopped = false;

  /**
   * True once any write in this run has an unknown outcome: it ended unknown, core reported it timed out, or
   * its signal was aborted while it ran. From then on every further memory write in the run is refused.
   */
  get refusesWrites(): boolean {
    return this.stopped || this.unresolved.size > 0 || [...this.calls.values()].includes("unknown");
  }

  /**
   * Run one call's write and record how it ended. `nothingWritten` decides which errors are refusals. Core's
   * tool timeout aborts `signal` the instant it fires, before the model is told the call timed out, so the next
   * write in the run (core runs approval-gated writes one at a time) sees {@link refusesWrites} before any lock wait.
   */
  track<T>(callId: string, write: () => Promise<T>, nothingWritten: (error: unknown) => boolean, signal?: AbortSignal): Promise<T> {
    this.calls.set(callId, "running");
    const onAbort = () => { this.stopped = true; };
    signal?.addEventListener("abort", onAbort, { once: true });
    const settled = write().then(
      (value) => { signal?.removeEventListener("abort", onAbort); this.calls.set(callId, "stored"); return value; },
      (error: unknown) => { signal?.removeEventListener("abort", onAbort); this.calls.set(callId, nothingWritten(error) ? "refused" : "unknown"); throw error; });
    const done = settled.then(() => undefined, () => undefined);
    this.inFlight.add(done);
    void done.then(() => this.inFlight.delete(done));
    return settled;
  }

  /**
   * Core reported a `memory_remember` result. Every call core timed out is unresolved (the model was told
   * only that it timed out), and so is any failed call whose write was still running or ended unknown.
   */
  reported(callId: string, ok: boolean, timedOut: boolean): void {
    const outcome = this.calls.get(callId);
    if (timedOut || (!ok && (outcome === "running" || outcome === "unknown"))) this.unresolved.add(callId);
  }

  /** Wait at most `ms` for writes still running (a timed-out or stopped call's body), so their outcome is final. */
  async settle(ms: number): Promise<void> {
    if (this.inFlight.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all([...this.inFlight]), new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); timer.unref?.(); })]);
    clearTimeout(timer);
  }

  /** `memory_remember:<callId>` for every write whose outcome is unknown or that never finished. */
  labels(): string[] {
    const ids = new Set(this.unresolved);
    for (const [id, outcome] of this.calls) if (outcome === "running" || outcome === "unknown") ids.add(id);
    return [...ids].map(label);
  }
}
