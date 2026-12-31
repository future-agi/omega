// The items a run's stream carries (a tree's events, a society's frames, a turn's agent runs, a run's handoffs): one
// concern. It reads the run's `custom` or `events` stream from the start (the stored part replays from the run's durable log, then live frames follow while the run
// executes) and keeps each valid item once, in order. A dropped stream resumes after the last frame it got; nothing
// is synthesised.

import { useEffect, useState } from "react";
import type { StudioModeFrame } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";

export type ItemStreamState = "idle" | "reading" | "live" | "ended" | "failed";

export interface StreamItems<T> {
  readonly items: readonly T[];
  readonly state: ItemStreamState;
}

export type FrameItemKey = string | number;

/** O(1) indexed stream dedupe for replay logs. The fallback keeps legacy equality semantics. */
export class FrameItemAccumulator<T> {
  public readonly items: T[] = [];
  private readonly keys = new Set<FrameItemKey>();

  public constructor(
    private readonly same: (a: T, b: T) => boolean,
    private readonly key?: (item: T) => FrameItemKey,
  ) {}

  public add(item: T): boolean {
    if (this.key !== undefined) {
      const key = this.key(item);
      if (this.keys.has(key)) return false;
      this.keys.add(key);
    } else if (this.items.some((have) => this.same(have, item))) {
      return false;
    }
    this.items.push(item);
    return true;
  }
}

/** The connection when a provider is mounted, else undefined (a turn also renders on its own). */
function connectionIfMounted(): ReturnType<typeof useConnection> | undefined {
  try { return useConnection(); } catch { return undefined; }
}

/** What follows one stream: which of its modes, how to take an item out of a frame, and when to read it. */
export interface FrameItemsSpec<T> {
  readonly runId: string | undefined;
  readonly mode: "custom" | "events";
  /** An item out of a frame, or undefined for a frame that carries none. */
  readonly read: (frame: StudioModeFrame) => T | undefined;
  /** Whether two items are one: the second is dropped when no key is supplied. */
  readonly same: (a: T, b: T) => boolean;
  /** Stable sequence/index key. Supplying this keeps replay dedupe O(1) instead of scanning prior items. */
  readonly key?: (item: T) => FrameItemKey;
  /** A change (a Continue) reads the stream again. */
  readonly follow?: number;
  /** False reads nothing. */
  readonly enabled?: boolean;
}

/** Follows `runId`'s frames of one mode, none without a connection that can stream a run. */
export function useFrameItems<T>({ runId, mode, read, same, key, follow = 0, enabled = true }: FrameItemsSpec<T>): StreamItems<T> {
  const value = connectionIfMounted();
  const connection = value?.connection, epoch = value?.epoch;
  const [got, setRead] = useState<{ readonly runId: string | undefined } & StreamItems<T>>({ runId: undefined, items: [], state: "idle" });
  const ready = value?.gate?.kind === "ready" && enabled;
  useEffect(() => {
    if (runId === undefined || !ready || connection === undefined || typeof connection.api?.streamRunModes !== "function") return;
    setRead({ runId, items: [], state: "reading" });
    const controller = new AbortController();
    const accumulator = new FrameItemAccumulator(same, key);
    let publishTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let publishedLength = 0;
    const publish = () => {
      publishTimer = undefined;
      if (disposed) return;
      if (accumulator.items.length === publishedLength) return;
      publishedLength = accumulator.items.length;
      const snapshot = [...accumulator.items];
      setRead((current) => current.runId !== runId ? current : { ...current, items: snapshot });
    };
    const schedulePublish = () => {
      if (publishTimer !== undefined) return;
      // A replay can deliver thousands of frames in one turn. Publish one immutable
      // snapshot per turn so consumers keep their identity contract without copying
      // the complete replay for every frame.
      publishTimer = setTimeout(publish, 0);
    };
    const publishBeforeState = () => {
      if (publishTimer !== undefined) {
        clearTimeout(publishTimer);
        publishTimer = undefined;
      }
      publish();
    };
    const stream = connection.api.streamRunModes(runId, [mode], {
      lastEventId: "0",
      signal: controller.signal,
      onFrame: (frame) => {
        if (frame.event === "studio.replayed") {
          publishBeforeState();
          setRead((current) => ({ ...current, state: "live" }));
          return;
        }
        if (frame.event === "studio.end") {
          publishBeforeState();
          setRead((current) => ({ ...current, state: "ended" }));
          return;
        }
        if (frame.event !== mode) return;
        let parsed: StudioModeFrame;
        try { parsed = JSON.parse(frame.data) as StudioModeFrame; } catch { return; }
        const item = read(parsed);
        if (item === undefined || !accumulator.add(item)) return;
        schedulePublish();
      },
      onReconnect: (_attempt, error) => { if (error !== undefined) connection.report(error); }
    });
    stream.done.catch(() => { if (!controller.signal.aborted) setRead((current) => ({ ...current, state: "failed" })); });
    return () => {
      disposed = true;
      if (publishTimer !== undefined) clearTimeout(publishTimer);
      publishTimer = undefined;
      controller.abort();
    };
  // `read` and `same` stay the same pair for a screen's life, so they are not dependencies.
  }, [connection, runId, epoch, ready, follow, mode]);
  return got.runId === runId && enabled ? { items: got.items, state: got.state } : { items: [], state: runId === undefined ? "idle" : "reading" };
}
