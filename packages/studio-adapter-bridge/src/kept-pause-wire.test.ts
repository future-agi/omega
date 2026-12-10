// K3b bridge layer (#9272): a kept stateless pause names its thread on the terminal interrupt frame, an answer to an expired
// pause is a visible status (410 pause_expired), and a run refused past the cap says so. Wire checks, deterministic; the
// real-SDK proof is test_langgraph_stateless_pause_keep.py and stateless.live.test.ts.
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { parseFrame, type BridgeFrame } from "./protocol.js";

const connection = { port: 12345, token: "fixture-token" };
const request = { runId: "r", entryId: "chosen", threadId: "r", input: {}, previous: null, history: [], resume: { value: "ship" }, traceparent: "00-00000000000000000000000000000001-0000000000000001-01", contentLane: true };

async function frames(response: Response): Promise<BridgeFrame[]> {
  const client = new BridgeClient(connection, async () => response);
  const seen: BridgeFrame[] = [];
  for await (const frame of client.run(request as never, undefined)) seen.push(frame);
  return seen;
}

describe("a kept stateless pause on the wire", () => {
  it("KEPT-FRAME-CARRIES-KEPT-AND-THREAD: the terminal interrupt frame keeps `kept` and `threadId`", () => {
    expect(parseFrame("interrupt", { value: "approval", kept: "paused", threadId: "run-1" })).toEqual({ kind: "interrupt", value: "approval", kept: "paused", threadId: "run-1" });
    expect(parseFrame("interrupt", { value: "approval" })).toEqual({ kind: "interrupt", value: "approval" });
  });
  it("KEPT-FRAME-REFUSES-OTHER-KEPT: only \"paused\" is a kept marker", () => {
    expect(() => parseFrame("interrupt", { value: "x", kept: "forever", threadId: "run-1" })).toThrow();
  });
  it("KEPT-EXPIRED-IS-A-FRAME: a 410 pause_expired refusal is the error frame code pause_expired, with fixed text", async () => {
    const got = await frames(Response.json({ error: "pause_expired", message: "anything the child says" }, { status: 410 }));
    expect(got).toEqual([{ kind: "error", code: "pause_expired", message: "This kept pause expired and was deleted." }]);
  });
});
