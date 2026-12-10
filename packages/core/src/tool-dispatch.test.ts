import { describe, expect, it } from "vitest";
import { dispatchToolCalls } from "./index.js";

type Call = { id: string; serial: boolean; ms: number };

/** A controllable executor that records start/end order + tracks peak concurrency. */
function executor() {
  const startOrder: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const execute = async (call: Call, index: number) => {
    startOrder.push(call.id);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((r) => setTimeout(r, call.ms));
    inFlight -= 1;
    return `${call.id}@${index}`;
  };
  return { execute, startOrder, peak: () => peak };
}

const isSerial = (c: Call) => c.serial;

describe("dispatchToolCalls (concurrent, order-preserving tool dispatch)", () => {
  it("concurrency 1 runs everything sequentially in input order (byte-identical to today)", async () => {
    const calls: Call[] = [
      { id: "a", serial: false, ms: 5 },
      { id: "b", serial: false, ms: 1 },
      { id: "c", serial: false, ms: 3 }
    ];
    const ex = executor();
    const results = await dispatchToolCalls(calls, { execute: ex.execute, isSerial, concurrency: 1 });
    expect(results).toEqual(["a@0", "b@1", "c@2"]); // results in input order
    expect(ex.startOrder).toEqual(["a", "b", "c"]); // strictly sequential
    expect(ex.peak()).toBe(1);
  });

  it("fans out read-only calls with bounded concurrency, results still in input order", async () => {
    const calls: Call[] = [
      { id: "a", serial: false, ms: 20 },
      { id: "b", serial: false, ms: 5 },
      { id: "c", serial: false, ms: 5 },
      { id: "d", serial: false, ms: 5 }
    ];
    const ex = executor();
    const results = await dispatchToolCalls(calls, { execute: ex.execute, isSerial, concurrency: 3 });
    // results preserve input order even though b/c/d finish before a
    expect(results).toEqual(["a@0", "b@1", "c@2", "d@3"]);
    // at most 3 in flight, and clearly more than 1 (parallelism happened)
    expect(ex.peak()).toBeGreaterThan(1);
    expect(ex.peak()).toBeLessThanOrEqual(3);
  });

  it("serial calls are BARRIERS: nothing overlaps a serial call; order preserved", async () => {
    const calls: Call[] = [
      { id: "r1", serial: false, ms: 10 },
      { id: "r2", serial: false, ms: 10 },
      { id: "WRITE", serial: true, ms: 5 }, // barrier
      { id: "r3", serial: false, ms: 10 }
    ];
    const ex = executor();
    const results = await dispatchToolCalls(calls, { execute: ex.execute, isSerial, concurrency: 4 });
    expect(results).toEqual(["r1@0", "r2@1", "WRITE@2", "r3@3"]);
    // WRITE starts only after r1+r2 finished, and r3 starts only after WRITE — verify start order:
    // r1,r2 (parallel) come first, then WRITE, then r3.
    expect(ex.startOrder.indexOf("WRITE")).toBeGreaterThan(ex.startOrder.indexOf("r1"));
    expect(ex.startOrder.indexOf("WRITE")).toBeGreaterThan(ex.startOrder.indexOf("r2"));
    expect(ex.startOrder.indexOf("r3")).toBeGreaterThan(ex.startOrder.indexOf("WRITE"));
  });

  it("all-serial turn runs fully sequentially even at high concurrency", async () => {
    const calls: Call[] = [
      { id: "x", serial: true, ms: 3 },
      { id: "y", serial: true, ms: 3 }
    ];
    const ex = executor();
    await dispatchToolCalls(calls, { execute: ex.execute, isSerial, concurrency: 8 });
    expect(ex.peak()).toBe(1);
    expect(ex.startOrder).toEqual(["x", "y"]);
  });

  it("propagates an executor rejection", async () => {
    const calls: Call[] = [{ id: "ok", serial: false, ms: 1 }, { id: "boom", serial: false, ms: 1 }];
    await expect(
      dispatchToolCalls(calls, {
        execute: async (c) => {
          if (c.id === "boom") throw new Error("tool blew up");
          return c.id;
        },
        isSerial,
        concurrency: 2
      })
    ).rejects.toThrow("tool blew up");
  });
});
