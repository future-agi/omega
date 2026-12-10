// The parent-worker framing on an in-memory channel pair: calls are answered once (result or error), notices
// arrive, foreign messages are ignored, and closing fails every pending and later call. No model is involved.
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "@omega/studio-protocol";
import { STUDIO_IPC_PROTOCOL, StudioIpc, StudioIpcRemoteError, type StudioIpcChannel } from "./ipc.js";

interface Calls { add: [{ a: number; b: number }, number]; fail: [Record<string, never>, null]; slow: [Record<string, never>, string] }
interface Notices { ping: { n: number } }

/** Two ends of one channel; messages cross as JSON, as Node's IPC carries them. */
function pair(): [StudioIpcChannel & EventEmitter, StudioIpcChannel & EventEmitter] {
  const a = new EventEmitter() as StudioIpcChannel & EventEmitter;
  const b = new EventEmitter() as StudioIpcChannel & EventEmitter;
  const link = (from: EventEmitter & StudioIpcChannel, to: EventEmitter) => {
    from.send = (message, callback) => { setImmediate(() => to.emit("message", JSON.parse(JSON.stringify(message)))); callback?.(null); return true; };
  };
  link(a, b);
  link(b, a);
  return [a, b];
}

describe("Studio worker IPC", () => {
  it("answers each call with its result or the thrown error (name, code, status, details kept)", async () => {
    const [left, right] = pair();
    const caller = new StudioIpc<Calls, Record<string, never>, Notices, Record<string, never>>(left);
    const callee = new StudioIpc<Record<string, never>, Calls, Record<string, never>, Notices>(right);
    callee.handle("add", ({ a, b }) => a + b);
    callee.handle("fail", () => { throw new StudioProtocolError("entry_unavailable", "not here", 409, { entryId: "x" }); });
    expect(await caller.call("add", { a: 2, b: 3 })).toBe(5);
    const error = await caller.call("fail", {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StudioIpcRemoteError);
    expect(error).toMatchObject({ name: "StudioProtocolError", message: "not here", code: "entry_unavailable", status: 409, details: { entryId: "x" } });
  });

  it("delivers notices, ignores frames of other protocols, and fails pending and later calls on close", async () => {
    const [left, right] = pair();
    const caller = new StudioIpc<Calls, Record<string, never>, Notices, Record<string, never>>(left);
    const callee = new StudioIpc<Record<string, never>, Calls, Record<string, never>, Notices>(right);
    const pings: number[] = [];
    callee.onNotice("ping", ({ n }) => pings.push(n));
    callee.handle("slow", () => new Promise<string>(() => undefined));
    caller.notify("ping", { n: 1 });
    right.emit("message", { p: "someone-else/1", t: "note", m: "ping", d: { n: 99 } });
    right.emit("message", { p: STUDIO_IPC_PROTOCOL, t: "note", m: "ping", d: { n: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pings).toEqual([2, 1]);
    const pending = caller.call("slow", {});
    const gone = new Error("the worker exited");
    caller.close(gone);
    await expect(pending).rejects.toBe(gone);
    await expect(caller.call("add", { a: 1, b: 1 })).rejects.toBe(gone);
    expect(caller.closed).toBe(true);
  });

  it("answers a call whose reply cannot be sent with a typed error, not a call that waits", async () => {
    const [left, right] = pair();
    const send = right.send!;
    // The callee's channel refuses the success frame, as Node's does when the reply is past the engine's longest string.
    right.send = (message, callback) => {
      if ((message as { t?: unknown }).t === "ok") { callback?.(new RangeError("Invalid string length")); return false; }
      return send(message, callback);
    };
    const caller = new StudioIpc<Calls, Record<string, never>, Notices, Record<string, never>>(left);
    const callee = new StudioIpc<Record<string, never>, Calls, Record<string, never>, Notices>(right);
    callee.handle("slow", () => "a reply the channel refuses");
    const error = await caller.call("slow", {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StudioIpcRemoteError);
    expect(error).toMatchObject({
      name: "StudioIpcReplyNotSentError", code: "ipc_reply_not_sent",
      message: 'The reply to the IPC call "slow" could not be sent: RangeError: Invalid string length'
    });
  }, 5_000);

  it("fails a call whose frame cannot be sent", async () => {
    const channel = new EventEmitter() as StudioIpcChannel & EventEmitter;
    channel.send = (_message, callback) => { callback?.(new Error("channel closed")); return false; };
    const ipc = new StudioIpc<Calls, Record<string, never>, Notices, Record<string, never>>(channel);
    await expect(ipc.call("add", { a: 1, b: 2 })).rejects.toThrow("channel closed");
  });
});
