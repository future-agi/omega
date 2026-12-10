/**
 * The EPHEMERAL live-output registry for the currently-running step of a managed task.
 *
 * This is the "honest split" (see `docs`/the executor commit path): durable task events are NEVER
 * appended mid-step (that would take the single-writer lock on every output flush — serializing the drive
 * loop and bloating the append-only log with unbounded stdout, and a mid-step-kill re-run would duplicate
 * them). Instead, live output is held in memory ONLY while a step is mid-exec, fed by the sandbox
 * provider's best-effort output observer, and exposed for the workspace projection to read. When the step
 * commits, the driver clears it and the FINAL bounded tail persists durably on the step result
 * (`TaskStepResult.outputTail`). A crash therefore loses the live view but never the durable outcome.
 *
 * Bounded by design: each stream keeps at most {@link LIVE_TAIL_CAP_BYTES} of the MOST RECENT bytes (a
 * tail, matching the durable tail), so a firehose command cannot grow memory. One step per task is live at
 * a time (steps run sequentially); a new step index replaces the prior buffer.
 */

/** Max retained bytes per stream for the live tail (and the durable {@link TaskStepResult.outputTail}). */
export const LIVE_TAIL_CAP_BYTES = 64 * 1024;

/** One stream's live tail for the running step: the most-recent {@link LIVE_TAIL_CAP_BYTES}, decoded. */
export interface LiveStepOutput {
  readonly stepIndex: number;
  readonly stream: "stdout" | "stderr";
  readonly text: string;
  /** True when earlier bytes were dropped to keep the tail bounded (the shown text is a suffix). */
  readonly truncated: boolean;
}

/** A byte-bounded "keep the last N bytes" accumulator. Decodes to a string on read. */
class TailBuffer {
  private buf: Buffer = Buffer.alloc(0);
  private dropped = false;

  constructor(private readonly capBytes: number) {}

  append(data: string): void {
    if (data.length === 0) {
      return;
    }
    const incoming = Buffer.from(data, "utf8");
    this.buf = this.buf.length === 0 ? incoming : Buffer.concat([this.buf, incoming]);
    if (this.buf.length > this.capBytes) {
      this.buf = Buffer.from(this.buf.subarray(this.buf.length - this.capBytes));
      this.dropped = true;
    }
  }

  hasBytes(): boolean {
    return this.buf.length > 0;
  }

  text(): string {
    return this.buf.toString("utf8");
  }

  truncated(): boolean {
    return this.dropped;
  }
}

interface TaskLiveBuffer {
  stepIndex: number;
  stdout?: TailBuffer;
  stderr?: TailBuffer;
}

/**
 * Holds the in-memory live tail for each task's currently-running step. Reads are synchronous and
 * lock-free (single-threaded event loop); writes come from the sandbox output observer during an exec.
 */
export class LiveStepOutputRegistry {
  private readonly capBytes: number;
  private readonly byTask = new Map<string, TaskLiveBuffer>();

  constructor(capBytes: number = LIVE_TAIL_CAP_BYTES) {
    this.capBytes = capBytes;
  }

  /** Append a decoded chunk to the running step's tail. Beginning a new step index resets the buffer. */
  append(taskId: string, stepIndex: number, stream: "stdout" | "stderr", data: string): void {
    let entry = this.byTask.get(taskId);
    if (entry === undefined || entry.stepIndex !== stepIndex) {
      entry = { stepIndex };
      this.byTask.set(taskId, entry);
    }
    if (stream === "stdout") {
      (entry.stdout ??= new TailBuffer(this.capBytes)).append(data);
    } else {
      (entry.stderr ??= new TailBuffer(this.capBytes)).append(data);
    }
  }

  /**
   * The current live tail for a task's running step, or `undefined` when no step is live. Streams are
   * returned in a FIXED order (stdout then stderr) and only when they have output, so the derived list is
   * a pure function of state and aligns 1:1 with the durable `outputTail` streams at commit time.
   */
  read(taskId: string): LiveStepOutput[] | undefined {
    const entry = this.byTask.get(taskId);
    if (entry === undefined) {
      return undefined;
    }
    const out: LiveStepOutput[] = [];
    if (entry.stdout !== undefined && entry.stdout.hasBytes()) {
      out.push({ stepIndex: entry.stepIndex, stream: "stdout", text: entry.stdout.text(), truncated: entry.stdout.truncated() });
    }
    if (entry.stderr !== undefined && entry.stderr.hasBytes()) {
      out.push({ stepIndex: entry.stepIndex, stream: "stderr", text: entry.stderr.text(), truncated: entry.stderr.truncated() });
    }
    return out.length > 0 ? out : undefined;
  }

  /** Drop a task's live buffer (its step committed or the task left `running`). Idempotent. */
  clearTask(taskId: string): void {
    this.byTask.delete(taskId);
  }
}
