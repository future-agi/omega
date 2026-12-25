import { describe, expect, it } from "vitest";
import { createPostTurnFoldTracker, createSaveRecord, createSerialLane, runPostTurnSteps } from "./post-turn-settle.js";

describe("runPostTurnSteps — contained, ordered post-turn bookkeeping", () => {
  it("runs every step in order; a throwing or rejecting step is reported and never skips the next", async () => {
    const ran: string[] = [];
    const failed: string[] = [];
    await runPostTurnSteps([
      { name: "merge receipt", run: async () => { ran.push("merge"); throw new Error("disk full"); } },
      { name: "checkpoint", run: () => { ran.push("checkpoint"); throw new Error("sync throw"); } },
      { name: "rsi", run: async () => { ran.push("rsi"); } },
    ], (name) => failed.push(name));
    expect(ran).toEqual(["merge", "checkpoint", "rsi"]);
    expect(failed).toEqual(["merge receipt", "checkpoint"]);
  });

  it("never rejects, even when the reporter itself throws", async () => {
    await expect(runPostTurnSteps(
      [{ name: "x", run: () => Promise.reject(new Error("boom")) }],
      () => { throw new Error("reporter broke"); },
    )).resolves.toBeUndefined();
  });
});

describe("createSerialLane — writes land in submit order and never poison the lane", () => {
  it("is busy while a task runs or waits, also after one failed", async () => {
    const lane = createSerialLane();
    expect(lane.busy()).toBe(false);
    void lane.run(() => Promise.reject(new Error("first fails")));
    const second = lane.run(() => Promise.resolve("second"));
    expect(lane.busy()).toBe(true);
    await second;
    expect(lane.busy()).toBe(false);
  });

  it("runs tasks one at a time in call order, containing a rejection", async () => {
    const lane = createSerialLane();
    const order: string[] = [];
    let releaseFirst: () => void = () => {};
    const first = lane.run(() => new Promise<string>((resolve) => {
      releaseFirst = () => { order.push("first"); resolve("a"); };
    }));
    const second = lane.run(async () => { order.push("second"); throw new Error("write failed"); });
    const third = lane.run(async () => { order.push("third"); return "c"; });
    await Promise.resolve();
    expect(order).toEqual([]);
    releaseFirst();
    await expect(first).resolves.toBe("a");
    await expect(second).resolves.toBeUndefined();
    await expect(third).resolves.toBe("c");
    expect(order).toEqual(["first", "second", "third"]);
  });

  it("idle() waits for everything queued so far", async () => {
    const lane = createSerialLane();
    let done = false;
    void lane.run(async () => { await new Promise((r) => setTimeout(r, 10)); done = true; });
    await lane.idle();
    expect(done).toBe(true);
  });
});

describe("createPostTurnFoldTracker — one fold at a time, releasable by Esc", () => {
  it("claims one slot; a second begin while in flight is refused", () => {
    const fold = createPostTurnFoldTracker();
    const ticket = fold.begin();
    expect(ticket).toBeDefined();
    expect(fold.begin()).toBeUndefined();
    expect(fold.inFlight()).toBe(true);
    expect(fold.holdsHud()).toBe(true);
    expect(fold.end(ticket!)).toEqual({ disowned: false });
    expect(fold.inFlight()).toBe(false);
  });

  it("disown releases the HUD but keeps the fold in flight until it ends", () => {
    const fold = createPostTurnFoldTracker();
    const ticket = fold.begin()!;
    expect(fold.disown()).toBe(true);
    expect(fold.disown()).toBe(false); // nothing left to release
    expect(fold.holdsHud()).toBe(false);
    expect(fold.inFlight()).toBe(true); // history may still be rewritten — input must wait
    expect(fold.end(ticket)).toEqual({ disowned: true });
    expect(fold.inFlight()).toBe(false);
  });

  it("ignores a stale ticket and a disown with nothing running", () => {
    const fold = createPostTurnFoldTracker();
    expect(fold.disown()).toBe(false);
    const first = fold.begin()!;
    fold.end(first);
    const second = fold.begin()!;
    expect(fold.end(first)).toBeUndefined();
    expect(fold.inFlight()).toBe(true);
    expect(fold.end(second)).toEqual({ disowned: false });
  });
});

describe("createSaveRecord — what became of the write that was waited for", () => {
  it("still says saved when the next write starts the moment the first one ends", async () => {
    const lane = createSerialLane();
    const record = createSaveRecord();
    let end = (): void => {};
    void lane.run(() => record.watch(async () => ({ saved: true })));
    const first = lane.idle().then(() => record.saved());
    void lane.run(() => record.watch(() => new Promise<{ saved: boolean }>((resolve) => { end = () => resolve({ saved: false }); })));
    expect(await first).toBe(true);
    expect(lane.busy()).toBe(true);
    end();
    await lane.idle();
    expect(record.saved()).toBe(false);
  });

  it("says not saved after a write that threw, until one lands", async () => {
    const record = createSaveRecord();
    await expect(record.watch(() => Promise.reject(new Error("disk full")))).rejects.toThrow("disk full");
    expect(record.saved()).toBe(false);
    await record.watch(async () => ({ saved: true }));
    expect(record.saved()).toBe(true);
  });
});
