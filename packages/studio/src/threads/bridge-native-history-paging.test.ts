// A history page whose mapped items span more than 100 SDK checkpoints still gets `native` on every mapped item:
// the native read continues `before` the oldest row read, and a failed later read keeps what was read already.
import { describe, expect, it } from "vitest";
import { BRIDGE_ENTRY_KIND } from "@omega/studio-adapter-bridge";
import type { StudioCheckpointState } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { withNativeHistory } from "./bridge-native-state.js";

const THREAD = { id: "t1", entryId: "graph" } as const;
const TOTAL = 230;
const idOf = (n: number): string => `sdk-${n}`;
/** Newest first, like the bridge: sdk-230 ... sdk-1. */
const rowOf = (n: number) => ({ checkpoint: { checkpoint_id: idOf(n) }, values: { n } });

function item(n: number): StudioCheckpointState {
  return { checkpoint: { id: `c${n}`, state: { bridge: { entryId: "graph", sdkCheckpoint: { threadId: "t1", checkpointNs: "", checkpointId: idOf(n) } } } } } as unknown as StudioCheckpointState;
}

function fake(failAfterReads: number = Infinity) {
  const calls: Array<{ limit: number; options: { checkpointId?: string; before?: string } }> = [];
  const app = {
    async readBridgeThreadStates(_thread: string, limit: number, options: { checkpointId?: string; before?: string }) {
      calls.push({ limit, options });
      if (calls.length > failAfterReads) throw new Error("connection reset");
      const top = options.checkpointId !== undefined ? Number(options.checkpointId.slice(4)) : Number(options.before!.slice(4)) - 1;
      const states = [];
      for (let n = top; n >= 1 && states.length < limit; n -= 1) states.push(rowOf(n));
      return { status: "ok", states };
    }
  };
  const state = { entries: new Map([["graph", { kind: BRIDGE_ENTRY_KIND }]]), executions: new Map([["graph", { fixture: { app } }]]) } as unknown as StudioServerState;
  return { state, calls };
}

describe("withNativeHistory covers every mapped item of a page", () => {
  const page = Array.from({ length: 200 }, (_, i) => item(TOTAL - i * 1)); // sdk-230 .. sdk-31: spans 200 checkpoints

  it("reads on past the first 100 rows until every mapped item has native", async () => {
    const { state, calls } = fake();
    const out = await withNativeHistory(state, THREAD, page);
    expect(out.every(entry => entry.native !== undefined)).toBe(true);
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every(call => call.limit <= 100)).toBe(true);
  });

  it("a later read that fails keeps the native values already read", async () => {
    const { state } = fake(1);
    const out = await withNativeHistory(state, THREAD, page);
    expect(out.slice(0, 100).every(entry => entry.native !== undefined)).toBe(true);
    expect(out.slice(100).every(entry => entry.native === undefined)).toBe(true);
  });
});
