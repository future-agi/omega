// One server stream per run on a page, read by every part that follows the run: one concern. A browser keeps at most six
// HTTP/1.1 connections to one host and an open stream holds one. A page that shows a run holds three already (the dev and
// the change stream, and the run's agent events, a stream in its own mode). The run and, twice, the calls of the step the
// story shows running each opened one more of the same run, so all six were taken and nothing else got through until the
// run ended: a Stop pressed meanwhile did nothing. Streams in a mode (`streamRunModes`) are not shared here.
// Each reader still sees the stream as its own:
//  - a reader is sent only events after the id it asked for, each once;
//  - a reader that joins late is first sent the events it missed, then the replay barrier if it passed;
//  - reconnects and the stream's failure reach every reader; closing one reader leaves the others', the last closes it;
//  - an ended stream is not joined: the next reader (of a continued run) opens a new one.
// A running step's live text asks for the events after the calls list it read. After a reload the run's stream may still
// be loading what came before (seconds, for a long run on a slow link), so those readers share a second stream that starts
// at their id. Once one of the two has every event the other has sent, it takes that one's readers and the other is closed.
// What is kept for late readers is bounded; past the bound the stream goes on, and a late reader opens another.

import type {
  StudioEventStream,
  StudioSseFrame,
  StudioStreamHandlers,
} from "@omega/studio-protocol/client";

type Open = (runId: string, handlers: StudioStreamHandlers) => StudioEventStream;

/** The characters of event data kept for readers that join late. */
export const KEPT_CHARS = 8 * 1024 * 1024;

interface Reader {
  readonly handlers: StudioStreamHandlers;
  /** Ends its stream: as the server ended it, or with the failure. */
  readonly finish: (failure?: { readonly error: unknown }) => void;
  /** The stream it reads now. */
  shared: Shared;
  /** False until the reader was sent what came before it joined. */
  caughtUp: boolean;
  /** The id it asked for, then the last one it was sent. */
  last: string | undefined;
  /** The stream it read before had sent it the barrier: the next one says nothing new. */
  hadBarrier: boolean;
}

interface Shared {
  readonly stream: StudioEventStream;
  /** The stream sends the events after this id. */
  readonly start: number;
  /** The id of the last event it sent. */
  last: number;
  readonly readers: Set<Reader>;
  readonly frames: StudioSseFrame[];
  kept: number;
  /** Past the bound: no reader joins it any more. */
  full: boolean;
  /** The latest `studio.replayed` frame: sent once to a late reader, after the events. */
  barrier: StudioSseFrame | undefined;
}

export function sharedRunStreams(open: Open, keptChars: number = KEPT_CHARS): Open {
  const runs = new Map<string, Set<Shared>>();

  const forget = (runId: string, shared: Shared) => {
    const streams = runs.get(runId);
    if (streams?.delete(shared) === true && streams.size === 0) runs.delete(runId);
  };

  const start = (runId: string, from: string): Shared => {
    const end = (failure?: { readonly error: unknown }) => {
      forget(runId, shared);
      for (const reader of [...shared.readers]) {
        try {
          catchUp(reader);
          reader.finish(failure);
        } catch (error) {
          reader.finish({ error });
        }
      }
    };
    const stream = open(runId, {
      lastEventId: from,
      onFrame: (frame) => {
        if (frame.event === "studio.replayed") shared.barrier = frame;
        else if (!shared.full || [...shared.readers].some((reader) => !reader.caughtUp)) {
          shared.frames.push(frame);
          shared.kept += frame.data.length;
        } else shared.frames.length = 0;
        if (shared.kept > keptChars) shared.full = true;
        if (frame.event === "studio.end") forget(runId, shared);
        if (frame.id !== undefined) reached(runId, shared, Number(frame.id));
        eachReader(shared.readers, (reader) => {
          if (reader.caughtUp) deliver(reader, frame);
        });
      },
      onHeartbeat: () => eachReader(shared.readers, (reader) => reader.handlers.onHeartbeat?.()),
      onReconnect: (attempt, error) =>
        eachReader(shared.readers, (reader) => reader.handlers.onReconnect?.(attempt, error)),
    });
    const shared: Shared = {
      stream,
      start: Number(from),
      last: Number(from),
      readers: new Set(),
      frames: [],
      kept: 0,
      full: false,
      barrier: undefined,
    };
    runs.set(runId, (runs.get(runId) ?? new Set()).add(shared));
    stream.done.then(
      () => end(),
      (error: unknown) => end({ error }),
    );
    return shared;
  };

  /** `shared` sends event `id` next: a stream of the run whose last event it now has reached gives it its readers. */
  const reached = (runId: string, shared: Shared, id: number) => {
    const before = shared.last;
    shared.last = id;
    // A closed stream can have events still on its way: it takes no reader, it would send them nothing more.
    if (runs.get(runId)?.has(shared) !== true) return;
    for (const other of [...(runs.get(runId) ?? [])]) {
      if (other === shared || other.last < before || other.last > id) continue;
      forget(runId, other);
      for (const reader of [...other.readers]) {
        try {
          catchUp(reader);
          if (!other.readers.delete(reader)) continue;
          reader.shared = shared;
          shared.readers.add(reader);
          if (other.barrier === undefined) {
            if (shared.barrier !== undefined) deliver(reader, shared.barrier);
          } else if (shared.barrier === undefined) reader.hadBarrier = true;
        } catch (error) {
          reader.finish({ error });
        }
      }
      other.stream.close();
    }
  };

  /** The stream a reader from `from` joins: one that has got there, else one that soon will (not one still loading the run). */
  const joined = (runId: string, from: number): Shared | undefined => {
    const streams = [...(runs.get(runId) ?? [])].filter(
      (shared) => !shared.full && shared.start <= from,
    );
    return (
      streams.find((shared) => shared.last >= from) ??
      streams.find((shared) => shared.start > 0 || shared.barrier !== undefined)
    );
  };

  return (runId, handlers) => {
    const from = handlers.lastEventId ?? "0";
    if (handlers.signal?.aborted === true || !/^\d+$/.test(from)) return open(runId, handlers);
    const running = joined(runId, Number(from));
    let settle: () => void = () => undefined,
      fail: (error: unknown) => void = () => undefined;
    const done = new Promise<void>((resolve, reject) => {
      settle = resolve;
      fail = reject;
    });
    const reader: Reader = {
      handlers,
      finish: (failure) => {
        reader.shared.readers.delete(reader);
        handlers.signal?.removeEventListener("abort", close);
        if (failure === undefined) settle();
        else fail(failure.error);
      },
      shared: running ?? start(runId, from),
      caughtUp: running === undefined,
      last: handlers.lastEventId,
      hadBarrier: false,
    };
    reader.shared.readers.add(reader);
    const close = () => {
      const { shared } = reader;
      if (!shared.readers.has(reader)) return;
      reader.finish();
      if (shared.readers.size > 0) return;
      forget(runId, shared);
      shared.stream.close();
    };
    handlers.signal?.addEventListener("abort", close, { once: true });
    // After the caller has its stream: nothing is sent to a reader before streamRun returned, as on a stream of its own.
    void Promise.resolve()
      .then(() => catchUp(reader))
      .catch((error: unknown) => {
        reader.finish({ error });
      });
    return { done, lastEventId: () => reader.last, close };
  };
}

/** Sends a reader what its stream sent before it joined; a reader that has it already, nothing. */
function catchUp(reader: Reader): void {
  if (reader.caughtUp) return;
  reader.caughtUp = true;
  const { shared } = reader;
  const send = (frame: StudioSseFrame) => {
    if (shared.readers.has(reader)) deliver(reader, frame);
  };
  const missed = [...shared.frames];
  const end = missed.findIndex((frame) => frame.event === "studio.end");
  missed.slice(0, end < 0 ? undefined : end).forEach(send);
  if (shared.barrier !== undefined) send(shared.barrier);
  if (end >= 0) send(missed[end]!);
}

function deliver(reader: Reader, frame: StudioSseFrame): void {
  if (frame.id !== undefined) {
    if (Number(frame.id) <= Number(reader.last ?? 0)) return;
    reader.last = frame.id;
  } else if (frame.event === "studio.replayed" && reader.hadBarrier) {
    reader.hadBarrier = false;
    return;
  }
  reader.handlers.onFrame(frame);
}

/** Tells every reader still following, also when one throws; the first failure is thrown on, as a single reader's would be. */
function eachReader(readers: ReadonlySet<Reader>, tell: (reader: Reader) => void): void {
  const failures: unknown[] = [];
  for (const reader of [...readers]) {
    if (!readers.has(reader)) continue;
    try {
      tell(reader);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}
