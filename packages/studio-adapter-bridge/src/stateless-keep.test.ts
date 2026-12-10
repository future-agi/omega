// Deterministic wire contract for a kept stateless run (`onCompletion: "keep"`); no child, framework or network.
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { BridgeProtocolError, parseFrame, type BridgeFrame, type BridgeRunRequest } from "./protocol.js";

const connection = { port: 12345, token: "fixture-token" };
const request: BridgeRunRequest = {
  entryId: "chosen", runId: "kept-1", threadId: null, input: {}, previous: null, history: [], resume: null,
  traceparent: "", contentLane: true, onCompletion: "keep"
};
const sse = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
async function collect(client: BridgeClient): Promise<BridgeFrame[]> {
  const frames: BridgeFrame[] = [];
  for await (const frame of client.run(request, undefined)) frames.push(frame);
  return frames;
}
const answering = (headers: Record<string, string>, body: string, seen?: RequestInit[]) =>
  new BridgeClient(connection, async (_url, init) => {
    seen?.push(init);
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", ...headers } });
  });

describe("stateless keep wire (onCompletion)", () => {
  it("sends onCompletion in the run body", async () => {
    const seen: RequestInit[] = [];
    await collect(answering({}, sse("final", { output: 1 }), seen));
    expect(JSON.parse(String(seen[0]!.body))).toMatchObject({ runId: "kept-1", threadId: null, onCompletion: "keep" });
  });

  it("makes the thread id header the run's first frame, then carries it on the terminal frame", async () => {
    const frames = await collect(answering({ "Omega-Bridge-Thread-Id": "kept-1" }, sse("interrupt", { value: "approval", threadId: "kept-1" })));
    expect(frames).toEqual([{ kind: "thread", threadId: "kept-1" }, { kind: "interrupt", value: "approval", threadId: "kept-1" }]);
    const done = await collect(answering({ "Omega-Bridge-Thread-Id": "kept-1" }, sse("final", { output: { v: 1 }, threadId: "kept-1" })));
    expect(done).toEqual([{ kind: "thread", threadId: "kept-1" }, { kind: "final", output: { v: 1 }, threadId: "kept-1" }]);
    const failed = await collect(answering({ "Omega-Bridge-Thread-Id": "kept-1" }, sse("error", { message: "boom", code: null, threadId: "kept-1" })));
    expect(failed.at(-1)).toEqual({ kind: "error", message: "boom", code: null, threadId: "kept-1" });
  });

  it("emits no thread frame without the header, and leaves terminal frames as they were", async () => {
    expect(await collect(answering({}, sse("final", { output: 1 })))).toEqual([{ kind: "final", output: 1 }]);
    expect(await collect(answering({}, sse("interrupt", { value: "x" })))).toEqual([{ kind: "interrupt", value: "x" }]);
  });

  it("refuses a thread id that is not a plain token, in the header or a terminal frame", async () => {
    await expect(collect(answering({ "Omega-Bridge-Thread-Id": "has space" }, sse("final", { output: 1 })))).rejects.toBeInstanceOf(BridgeProtocolError);
    for (const bad of ["", "a b", "x".repeat(201), 1, null, {}]) {
      expect(() => parseFrame("final", { output: 1, threadId: bad })).toThrow(BridgeProtocolError);
    }
    expect(parseFrame("final", { output: 1, threadId: "ok-1" })).toEqual({ kind: "final", output: 1, threadId: "ok-1" });
  });
});
