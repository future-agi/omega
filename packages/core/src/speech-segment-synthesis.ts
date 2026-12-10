/**
 * Synthesize segments of an answer while more of it is still being written, and hand back their
 * audio strictly in order.
 *
 * Up to `concurrency` segments synthesize at once: the one whose audio is going out and the next
 * ones. A segment that finishes early waits, buffered, until every segment before it has gone out,
 * so a player receives segment 0's events, then segment 1's, and so on, never interleaved. `stop()`
 * aborts every request in flight (they share one `AbortSignal`) and starts no more; it is how a
 * barge-in cancels the speech still pending.
 */
import type { OmegaSpeechProvider, OmegaSpeechSynthesizeInput } from "./speech.js";

/** What the synthesizer reports, in playback order. */
export type OmegaSpeechSegmentEvent =
  | { readonly kind: "segment.started"; readonly segmentIndex: number; readonly text: string }
  | {
      readonly kind: "segment.audio_delta";
      readonly segmentIndex: number;
      readonly audio: Uint8Array;
      readonly format: string;
      readonly contentType: string;
    }
  | {
      readonly kind: "segment.completed";
      readonly segmentIndex: number;
      readonly text: string;
      readonly audio: Uint8Array;
      readonly format: string;
      readonly contentType: string;
    };

export interface OrderedSegmentSynthesisOptions {
  readonly speech: OmegaSpeechProvider;
  /** Synthesis settings shared by every segment (voice, format, model, speed). */
  readonly synthesize?: Omit<OmegaSpeechSynthesizeInput, "text" | "signal">;
  readonly signal: AbortSignal;
  readonly concurrency: number;
  /** Called with each event, in playback order. */
  readonly onEvent: (event: OmegaSpeechSegmentEvent) => void;
  /** Called once, with the first segment that fails. */
  readonly onError: (error: unknown) => void;
  /** Called once, when the first segment starts synthesizing. */
  readonly onFirstStart?: () => void;
  /** Called once, after `close()`, when every segment's audio has gone out. */
  readonly onDone: (segments: readonly Extract<OmegaSpeechSegmentEvent, { kind: "segment.completed" }>[]) => void;
}

interface Job {
  readonly index: number;
  readonly text: string;
  done: boolean;
  readonly held: OmegaSpeechSegmentEvent[];
  completed?: Extract<OmegaSpeechSegmentEvent, { kind: "segment.completed" }>;
}

export class OrderedSegmentSynthesis {
  private readonly options: OrderedSegmentSynthesisOptions;
  private readonly jobs: Job[] = [];
  private nextToStart = 0;
  private emitting = 0;
  private closed = false;
  private stopped = false;
  private finished = false;

  constructor(options: OrderedSegmentSynthesisOptions) {
    this.options = options;
  }

  /** How many segments have been added. */
  get size(): number {
    return this.jobs.length;
  }

  /** Add the next segment to speak. */
  add(text: string): void {
    if (this.closed || this.stopped) return;
    this.jobs.push({ index: this.jobs.length, text, done: false, held: [] });
    this.pump();
  }

  /** No more segments will be added; `onDone` fires once the last one has gone out. */
  close(): void {
    this.closed = true;
    this.checkDone();
  }

  /** Start nothing more and forward nothing more. Requests in flight see the shared signal abort. */
  stop(): void {
    this.stopped = true;
  }

  private pump(): void {
    while (
      !this.stopped &&
      !this.options.signal.aborted &&
      this.nextToStart < this.jobs.length &&
      this.nextToStart < this.emitting + this.options.concurrency
    ) {
      const job = this.jobs[this.nextToStart]!;
      this.nextToStart += 1;
      if (job.index === 0) this.options.onFirstStart?.();
      void this.run(job);
    }
  }

  private async run(job: Job): Promise<void> {
    this.deliver(job, { kind: "segment.started", segmentIndex: job.index, text: job.text });
    try {
      const input: OmegaSpeechSynthesizeInput = { ...(this.options.synthesize ?? {}), text: job.text, signal: this.options.signal };
      const { speech } = this.options;
      let result: { audio: Uint8Array; format: string; contentType: string } | undefined;
      if (speech.synthesizeStream !== undefined) {
        for await (const event of speech.synthesizeStream(input)) {
          if (this.stopped) return;
          if (event.kind === "speech.synthesis.audio_delta") {
            this.deliver(job, { kind: "segment.audio_delta", segmentIndex: job.index, audio: event.audio, format: event.format, contentType: event.contentType });
          } else {
            result = event.result;
          }
        }
        if (result === undefined) {
          throw new Error(`Speech provider ${speech.id} synthesis stream ended without a completion event.`);
        }
      } else {
        result = await speech.synthesize(input);
        if (this.stopped) return;
        this.deliver(job, { kind: "segment.audio_delta", segmentIndex: job.index, audio: result.audio, format: result.format, contentType: result.contentType });
      }
      if (this.stopped) return;
      job.completed = {
        kind: "segment.completed",
        segmentIndex: job.index,
        text: job.text,
        audio: result.audio,
        format: result.format,
        contentType: result.contentType
      };
      job.done = true;
      this.deliver(job, job.completed);
      if (job.index === this.emitting) this.advance();
    } catch (error) {
      if (this.stopped) return;
      this.stopped = true;
      this.options.onError(error);
    }
  }

  private deliver(job: Job, event: OmegaSpeechSegmentEvent): void {
    if (this.stopped) return;
    if (job.index === this.emitting) {
      this.options.onEvent(event);
    } else {
      job.held.push(event);
    }
  }

  /** The emitting segment is done: release the held events of the segments after it, in order. */
  private advance(): void {
    this.emitting += 1;
    while (this.emitting < this.jobs.length) {
      const job = this.jobs[this.emitting]!;
      for (const event of job.held.splice(0)) this.options.onEvent(event);
      if (!job.done) break;
      this.emitting += 1;
    }
    this.pump();
    this.checkDone();
  }

  private checkDone(): void {
    if (this.finished || this.stopped || !this.closed || this.emitting < this.jobs.length) return;
    this.finished = true;
    this.options.onDone(this.jobs.map((job) => job.completed!));
  }
}

/** A queue a producer pushes to and one async consumer reads from, in order. */
export class AsyncItemQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(item: T) => void> = [];

  push(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter(item);
      return;
    }
    this.items.push(item);
  }

  next(): Promise<T> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve(item);
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }
}
