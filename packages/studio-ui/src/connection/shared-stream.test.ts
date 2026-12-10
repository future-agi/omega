// One server stream per browser (shared-stream.ts), with Node's BroadcastChannel standing in for the browser's and a
// lock manager that grants in request order, as Web Locks does.
import { BroadcastChannel as NodeChannel } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STUDIO_CHANGE_DELTA, STUDIO_CHANGE_SNAPSHOT, StudioStreamRefused, studioChangeSnapshot, studioProjectState, type StudioEventStream, type StudioSseFrame,
  type StudioStreamHandlers
} from "@omega/studio-protocol/client";
import { changesCatchUp } from "../changes/changes-catch-up.js";
import { HANDOVER_MS, keyDigest, openSharedStream, type ChannelLike, type LockManagerLike } from "./shared-stream.js";

class OrderedLocks implements LockManagerLike {
  private readonly held = new Set<string>();
  private readonly lines = new Map<string, Array<() => void>>();
  request(name: string, options: { readonly signal?: AbortSignal }, callback: () => Promise<void>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const aborted = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (options.signal?.aborted === true) { aborted(); return; }
      const run = () => { void callback().then(resolve, reject).finally(() => this.release(name)); };
      if (!this.held.has(name)) { this.held.add(name); run(); return; }
      const line = this.lines.get(name) ?? [];
      line.push(run);
      this.lines.set(name, line);
      options.signal?.addEventListener("abort", () => {
        const at = line.indexOf(run);
        if (at >= 0) { line.splice(at, 1); aborted(); }
      }, { once: true });
    });
  }
  private release(name: string): void {
    const next = this.lines.get(name)?.shift();
    if (next === undefined) this.held.delete(name); else next();
  }
}

interface ServerStream {
  readonly handlers: StudioStreamHandlers;
  closed: boolean;
  send(frame: StudioSseFrame): void;
  fail(error: unknown): void;
}

/** The server side: every stream a leader opened, which the test drives. */
function server() {
  const opened: ServerStream[] = [];
  const open = (handlers: StudioStreamHandlers): StudioEventStream => {
    let settle!: { resolve: () => void; reject: (error: unknown) => void };
    const done = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
    const stream: ServerStream = {
      handlers, closed: false, send: (frame) => { if (!stream.closed) handlers.onFrame(frame); }, fail: (error) => { stream.closed = true; settle.reject(error); }
    };
    handlers.signal?.addEventListener("abort", () => { stream.closed = true; settle.resolve(); }, { once: true });
    opened.push(stream);
    return { done, lastEventId: () => undefined, close: () => settle.resolve() };
  };
  return { opened, open, live: () => opened.filter((stream) => !stream.closed) };
}

const channels: ChannelLike[] = [];
const channel = (name: string): ChannelLike => {
  const made = new NodeChannel(name) as unknown as ChannelLike;
  channels.push(made);
  return made;
};
afterEach(() => { for (const made of channels.splice(0)) made.close(); });
const settle = () => new Promise((resolve) => setTimeout(resolve, HANDOVER_MS + 50));

const thread = (id: string) => ({ id, name: id, entryId: "support", createdAt: "2026-10-17T10:00:00.000Z", runs: [] }) as never;
const snapshot = (seq: number, ids: string[]): StudioSseFrame => ({
  id: `e1:${seq}`, event: STUDIO_CHANGE_SNAPSHOT,
  data: JSON.stringify(studioChangeSnapshot(studioProjectState({ runs: [], threads: ids.map(thread), interrupts: [] }), "e1", seq))
});
const change = (seq: number, id: string): StudioSseFrame => ({
  id: `e1:${seq}`, event: STUDIO_CHANGE_DELTA,
  data: JSON.stringify({ kind: STUDIO_CHANGE_DELTA, epoch: "e1", seq, runs: [], removedRunIds: [], threads: [thread(id)], removedThreadIds: [], interrupts: [],
    removedInterruptIds: [] })
});
const replayed: StudioSseFrame = { id: undefined, event: "studio.replayed", data: "{}" };

/** A tab following the stream: what it was told, in order. */
function tab(name: string, locks: LockManagerLike, open: (handlers: StudioStreamHandlers) => StudioEventStream) {
  const frames: StudioSseFrame[] = [];
  const reconnects: unknown[] = [];
  const controller = new AbortController();
  const stream = openSharedStream({
    name, open, locks, channel, catchUp: changesCatchUp,
    handlers: { signal: controller.signal, onFrame: (frame) => frames.push(frame), onReconnect: (_attempt, error) => reconnects.push(error) }
  });
  const ended = stream.done.then(() => "resolved", (error: unknown) => error);
  return { frames, reconnects, ended, leave: () => controller.abort(), events: () => frames.map((frame) => `${frame.event}${frame.id === undefined ? "" : ` ${frame.id}`}`) };
}

describe("one server stream per browser, shared by its tabs", () => {
  it("uses a cryptographic participant id in its coordination messages", async () => {
    const messages: unknown[] = [];
    const uuid = vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("00000000-0000-4000-8000-000000000001");
    const locks = new OrderedLocks();
    const remote = server();
    let stream: StudioEventStream | undefined;
    try {
      stream = openSharedStream({ name: "crypto-id", locks, open: remote.open, catchUp: changesCatchUp,
        handlers: { onFrame: () => undefined },
        channel: () => ({ onmessage: null, close: () => undefined, postMessage: (message) => { messages.push(message); } }) });
      expect(uuid).toHaveBeenCalledOnce();
      expect(messages).toContainEqual({ t: "hello", from: "00000000-0000-4000-8000-000000000001" });
      expect(messages).toContainEqual({ t: "leader", from: "00000000-0000-4000-8000-000000000001" });
    } finally { stream?.close(); await stream?.done; uuid.mockRestore(); }
  });
  it("three tabs hold one server stream; each reads every frame, and one that joins late starts from a snapshot of what was said", async () => {
    const locks = new OrderedLocks();
    const { opened, open } = server();
    const one = tab("g", locks, open);
    await settle();
    expect(opened).toHaveLength(1);
    opened[0]!.send(snapshot(3, ["t1"]));
    opened[0]!.send(replayed);
    opened[0]!.send(change(4, "t2"));
    await settle();
    const two = tab("g", locks, open);
    const three = tab("g", locks, open);
    await settle();
    opened[0]!.send(change(5, "t3"));
    await settle();
    expect(opened, "still one server stream").toHaveLength(1);
    expect(one.events()).toEqual(["studio.snapshot e1:3", "studio.replayed", "studio.changes e1:4", "studio.changes e1:5"]);
    for (const late of [two, three]) {
      expect(late.events()).toEqual(["studio.snapshot e1:4", "studio.replayed", "studio.changes e1:5"]);
      // The catch-up is the project as the leader holds it: both threads said before it joined.
      expect(JSON.parse(late.frames[0]!.data).threads.map((item: { id: string }) => item.id).sort()).toEqual(["t1", "t2"]);
    }
    for (const each of [one, two, three]) each.leave();
    expect(await Promise.all([one.ended, two.ended, three.ended])).toEqual(["resolved", "resolved", "resolved"]);
  });

  it("when the leader's tab closes, the next tab opens the stream again from the last id seen, and the others go on reading", async () => {
    const locks = new OrderedLocks();
    const { opened, open, live } = server();
    const one = tab("g", locks, open);
    await settle();
    opened[0]!.send(snapshot(1, ["t1"]));
    const two = tab("g", locks, open);
    const three = tab("g", locks, open);
    await settle();
    opened[0]!.send(change(2, "t2"));
    await settle();
    one.leave();
    await settle();
    expect(live()).toHaveLength(1);
    expect(opened).toHaveLength(2);
    expect(opened[1]!.handlers.lastEventId).toBe("e1:2");
    opened[1]!.send(snapshot(2, ["t1", "t2"]));
    opened[1]!.send(change(3, "t3"));
    await settle();
    for (const each of [two, three]) expect(each.events().slice(-2)).toEqual(["studio.snapshot e1:2", "studio.changes e1:3"]);
    expect(one.events()).not.toContain("studio.changes e1:3");
    expect(await one.ended).toBe("resolved");
    two.leave();
    three.leave();
  });

  it("the leader's reconnects reach every tab, a drop nothing answered as a TypeError, so each asks its own server at once", async () => {
    const locks = new OrderedLocks();
    const { opened, open } = server();
    const one = tab("g", locks, open);
    const two = tab("g", locks, open);
    await settle();
    opened[0]!.handlers.onReconnect?.(1, new TypeError("Load failed"));
    opened[0]!.handlers.onReconnect?.(2, undefined);
    await settle();
    for (const each of [one, two]) {
      expect(each.reconnects[0]).toBeInstanceOf(TypeError);
      expect(each.reconnects[1]).toBeUndefined();
    }
    one.leave();
    two.leave();
  });

  it("a refusal reaches each tab as its own: the next tab in line opens the stream itself and hears it too", async () => {
    const locks = new OrderedLocks();
    const { opened, open } = server();
    const one = tab("g", locks, open);
    const two = tab("g", locks, open);
    await settle();
    opened[0]!.fail(new StudioStreamRefused(401, "unauthorized"));
    const first = await one.ended;
    expect(first).toBeInstanceOf(StudioStreamRefused);
    await settle();
    expect(opened, "tab two asked the server itself").toHaveLength(2);
    opened[1]!.fail(new StudioStreamRefused(401, "unauthorized"));
    const second = await two.ended;
    expect([(first as StudioStreamRefused).status, (second as StudioStreamRefused).status]).toEqual([401, 401]);
  });

  it("a leader that gave up (nothing answered) ends its own tab's stream as a TypeError; the next tab goes on following", async () => {
    const locks = new OrderedLocks();
    const { opened, open } = server();
    const one = tab("g", locks, open);
    const two = tab("g", locks, open);
    await settle();
    opened[0]!.send(snapshot(1, ["t1"]));
    opened[0]!.fail(new TypeError("Load failed"));
    expect(await one.ended).toBeInstanceOf(TypeError);
    await settle();
    expect(opened).toHaveLength(2);
    expect(opened[1]!.handlers.lastEventId).toBe("e1:1");
    opened[1]!.send(snapshot(2, ["t1", "t2"]));
    await settle();
    expect(two.events()).toEqual(["studio.snapshot e1:1", "studio.snapshot e1:2"]);
    // Tab one's page opens it again a moment later (ProjectProvider): it joins as a follower and starts from a snapshot.
    const again = tab("g", locks, open);
    await settle();
    expect(opened).toHaveLength(2);
    expect(again.events()).toEqual(["studio.snapshot e1:2"]);
    two.leave();
    again.leave();
  });

  it("tabs with another key or server are another group; without Web Locks each tab opens its own stream", async () => {
    const locks = new OrderedLocks();
    const { opened, open } = server();
    expect(keyDigest("key-a")).not.toBe(keyDigest("key-b"));
    expect(keyDigest("key-a")).toBe(keyDigest("key-a"));
    expect(keyDigest("key-a")).not.toContain("key-a");
    const a = tab(`changes ${keyDigest("key-a")}`, locks, open);
    const b = tab(`changes ${keyDigest("key-b")}`, locks, open);
    await settle();
    expect(opened).toHaveLength(2);
    a.leave();
    b.leave();
    // A page that is not a secure context has no `navigator.locks`.
    vi.stubGlobal("navigator", {});
    try {
      const alone = server();
      const direct = openSharedStream({ name: "g", open: alone.open, catchUp: changesCatchUp, handlers: { onFrame: () => undefined } });
      expect(alone.opened).toHaveLength(1);
      expect(alone.opened[0]!.handlers.signal).toBeUndefined();
      direct.close();
    } finally { vi.unstubAllGlobals(); }
  });
});
