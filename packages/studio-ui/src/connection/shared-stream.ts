// One server stream per browser, shared by every Studio tab that follows it: one concern. A browser keeps at most six
// HTTP/1.1 connections to one host, and an open stream holds one for as long as the page lives; with one stream per tab
// per kind, a third tab had no connection left for its reads and never loaded (s1-u1 verify2). So the tabs of one
// browser that follow the same stream with the same key elect one leader (a Web Lock): it alone holds the server
// stream and passes every frame to the others (a BroadcastChannel). Each tab still sees the stream as its own:
//  - frames in the server's order; a tab that joins late is first sent what the leader has delivered so far, shaped by
//    the stream's `catchUp` (the change stream sends one snapshot made from what the leader holds);
//  - the leader's reconnects, a drop nothing answered as a `TypeError`, so every tab asks its own server at once;
//  - when the leader's stream ends (its tab is left, or the server refused it, or it gave up), the next tab in line
//    takes the lock and opens the stream itself, from the last id the tabs saw. So a tab's `done` settles only from a
//    stream it opened itself: a refusal reaches each tab as its own answer, never as another tab's report.
// Tabs with another key, or on another server, are another group. Without Web Locks or BroadcastChannel (a page that is
// not a secure context) each tab opens its own stream, as before.

import type { StudioEventStream, StudioSseFrame, StudioStreamHandlers } from "@omega/studio-protocol/client";

/** What a tab that joins late is sent first: kept by the leader from the frames it delivered. */
export interface StreamCatchUp {
  push(frame: StudioSseFrame): void;
  frames(): readonly StudioSseFrame[];
}

/** The part of the Web Locks API this needs (`navigator.locks`). */
export interface LockManagerLike {
  request(name: string, options: { readonly signal?: AbortSignal }, callback: () => Promise<void>): Promise<unknown>;
}

/** The part of BroadcastChannel this needs. */
export interface ChannelLike {
  postMessage(message: unknown): void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  close(): void;
}

export interface SharedStreamOptions {
  /** The group: tabs that pass the same name share one server stream (see `StudioConnection.streamGroup`). */
  readonly name: string;
  /** Opens the server stream, in the leader's tab. */
  open(handlers: StudioStreamHandlers): StudioEventStream;
  readonly handlers: StudioStreamHandlers;
  readonly catchUp: () => StreamCatchUp;
  /** Defaults to `navigator.locks` and `BroadcastChannel`; tests pass their own. */
  readonly locks?: LockManagerLike | undefined;
  readonly channel?: ((name: string) => ChannelLike) | undefined;
}

/**
 * How long a tab that followed a leader waits once the lock is its own before it opens the stream: the old leader's
 * last frames, posted before it let go, are read first, so the stream resumes after the last id the tabs saw.
 */
export const HANDOVER_MS = 50;

type Message =
  | { readonly t: "hello"; readonly from: string }
  | { readonly t: "leader"; readonly from: string }
  | { readonly t: "frame"; readonly frame: StudioSseFrame }
  | { readonly t: "catch-up"; readonly to: string; readonly frames: readonly StudioSseFrame[] }
  | { readonly t: "reconnect"; readonly attempt: number; readonly network: boolean };

export function openSharedStream(options: SharedStreamOptions): StudioEventStream {
  const locks = options.locks ?? defaultLocks();
  const makeChannel = options.channel ?? defaultChannel();
  if (locks === undefined || makeChannel === undefined) return options.open(options.handlers);
  const { handlers } = options;
  const id = globalThis.crypto.randomUUID();
  const channel = makeChannel(options.name);
  const closed = new AbortController();
  const queued = new AbortController();
  let role: "follower" | "leader" = "follower";
  // A follower delivers frames once it is caught up: its catch-up came, or a new leader started from the beginning.
  let caughtUp = false;
  let lastId: string | undefined;
  // This tab has heard from a leader: when the lock passes to it, it lets that leader's last frames arrive first.
  let heard = false;
  let answer: ((to: string) => void) | undefined;
  let settle: { resolve: () => void; reject: (error: unknown) => void } | undefined;
  const done = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
  let finished = false;
  const finish = (error?: unknown) => {
    if (finished) return;
    finished = true;
    queued.abort();
    channel.onmessage = null;
    channel.close();
    handlers.signal?.removeEventListener("abort", close);
    if (error === undefined) settle!.resolve(); else settle!.reject(error);
  };
  const close = () => { closed.abort(); if (role === "follower") finish(); };
  if (handlers.signal?.aborted === true) close(); else handlers.signal?.addEventListener("abort", close, { once: true });
  const deliver = (frame: StudioSseFrame) => {
    if (frame.id !== undefined) lastId = frame.id;
    if (!closed.signal.aborted) handlers.onFrame(frame);
  };
  const post = (message: Message) => { try { channel.postMessage(message); } catch { /* the channel closed with the page */ } };

  channel.onmessage = (event) => {
    const message = asMessage(event.data);
    if (message === undefined || closed.signal.aborted) return;
    if (role === "leader") { if (message.t === "hello") answer?.(message.from); return; }
    if (message.t !== "hello") heard = true;
    switch (message.t) {
      case "frame":
        if (caughtUp) deliver(message.frame); else if (message.frame.id !== undefined) lastId = message.frame.id;
        return;
      case "catch-up":
        if (message.to !== id || caughtUp) return;
        caughtUp = true;
        for (const frame of message.frames) deliver(frame);
        return;
      case "leader": caughtUp = true; return;
      case "reconnect":
        handlers.onReconnect?.(message.attempt, message.network ? new TypeError("The tab that holds the stream lost its connection") : undefined);
        return;
      default: return;
    }
  };

  async function lead(): Promise<void> {
    if (heard) await new Promise((resolve) => setTimeout(resolve, HANDOVER_MS));
    if (closed.signal.aborted || finished) return;
    role = "leader";
    const kept = options.catchUp();
    answer = (to) => post({ t: "catch-up", to, frames: kept.frames() });
    post({ t: "leader", from: id });
    const stream = options.open({
      signal: closed.signal, ...(lastId === undefined ? {} : { lastEventId: lastId }),
      onFrame: (frame) => { kept.push(frame); post({ t: "frame", frame }); deliver(frame); },
      onReconnect: (attempt, error) => {
        post({ t: "reconnect", attempt, network: error instanceof TypeError });
        handlers.onReconnect?.(attempt, error);
      },
      ...(handlers.onHeartbeat === undefined ? {} : { onHeartbeat: handlers.onHeartbeat })
    });
    // Whatever ended it (this tab closed it, the server refused it, the reader gave up), this tab answers as it would
    // for a stream of its own; leaving `lead` hands the lock to the next tab in line, which opens the stream itself.
    try {
      await stream.done;
      finish();
    } catch (error) {
      finish(closed.signal.aborted ? undefined : error);
    }
  }

  post({ t: "hello", from: id });
  locks.request(options.name, { signal: queued.signal }, lead).catch((error: unknown) => {
    // Left the line (this tab closed it): nothing more to do. Anything else (no lock to be had): follow no more.
    if (!queued.signal.aborted) finish(error);
  });
  return { done, lastEventId: () => lastId, close };
}

function asMessage(data: unknown): Message | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const t = (data as { t?: unknown }).t;
  return typeof t === "string" && ["hello", "leader", "frame", "catch-up", "reconnect"].includes(t) ? data as Message : undefined;
}

function defaultLocks(): LockManagerLike | undefined {
  const locks = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
  return typeof locks?.request === "function" ? locks : undefined;
}

function defaultChannel(): ((name: string) => ChannelLike) | undefined {
  return typeof BroadcastChannel === "function" ? (name) => new BroadcastChannel(name) as unknown as ChannelLike : undefined;
}

/** A short, stable digest of a key for a group's name (cyrb53): the key itself is never put in a lock's name. */
export function keyDigest(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
