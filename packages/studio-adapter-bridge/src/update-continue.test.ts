// Deterministic client/protocol contract only; Python suite supplies the real SDK proof.
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { parseDescription, type BridgeFrame } from "./protocol.js";

type Request = { entryId: string; runId: string; checkpointId: string; values: Record<string, unknown>; asNode?: string; traceparent: string; contentLane: boolean };
type Operation = (thread: string, request: Request, signal: AbortSignal | undefined) => AsyncGenerator<BridgeFrame, { readonly status: "busy" | "unsupported" } | void>;
const connection = { port: 12345, token: "fixture-token" };
const request: Request = { entryId: "chosen", runId: "edit-1", checkpointId: "sdk-root-id", values: { note: "edited" }, asNode: "agent", traceparent: "", contentLane: true };
const sse = (kind: string, value: unknown) => `event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`;
function operation(client: BridgeClient): Operation {
  const method = (client as unknown as { updateAndContinue?: Operation }).updateAndContinue;
  expect(method, "expose a single update-and-continue operation").toBeTypeOf("function");
  return method!.bind(client);
}

async function collect(stream: ReturnType<Operation>): Promise<BridgeFrame[]> {
  const frames: BridgeFrame[] = [];
  for await (const frame of stream) frames.push(frame);
  return frames;
}

const description = (capability: unknown) => ({ protocol: "omega-bridge/1", agent: { language: "python", version: null }, entries: [
  { id: "chosen", framework: "langgraph", state: "native", stateEditContinue: capability }
] });

describe("LangGraph update and continue wire", () => {
  it("sends only changed channels and honours a real node named agent without a sentinel", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new BridgeClient(connection, async (url, init) => {
      calls.push({ url, init });
      return new Response(sse("checkpoint", { checkpointId: "new-sdk-id", next: ["middle"] })
        + sse("update", { node: "middle", data: { event: "graph_update", output: { total: 10 } } })
        + sse("final", { output: { total: 113, note: "edited" } }) + sse("message", { text: "ignore after terminal" }));
    });
    const signal = new AbortController().signal;
    expect(await collect(operation(client)("thread /雪", { ...request, input: { total: 999 }, history: ["not forwarded"], multitaskStrategy: "rollback" } as Request, signal))).toEqual([
      { kind: "checkpoint", checkpointId: "new-sdk-id", next: ["middle"] },
      { kind: "update", node: "middle", data: { event: "graph_update", output: { total: 10 } } },
      { kind: "final", output: { total: 113, note: "edited" } }
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:12345/omega-bridge/v1/runs");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error", signal, headers: { authorization: "Bearer fixture-token", accept: "text/event-stream" } });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ runId: "edit-1", entryId: "chosen", threadId: "thread /雪", input: {}, previous: null, history: [],
      resume: { __omega_command__: { update: { note: "edited" }, as_node: "agent", checkpoint_id: "sdk-root-id", continue: true } },
      checkpointIdentity: true, traceparent: "", contentLane: true });
  });

  it("omits as_node for SDK inference, never invents a graph or agent sentinel", async () => {
    let sent: unknown;
    const client = new BridgeClient(connection, async (_url, init) => { sent = JSON.parse(String(init.body)); return new Response(sse("final", { output: {} })); });
    const { asNode: _omitted, ...inferred } = request;
    await collect(operation(client)("t", inferred, undefined));
    expect(sent).toMatchObject({ resume: { __omega_command__: { update: { note: "edited" }, checkpoint_id: "sdk-root-id", continue: true } } });
    expect((sent as { resume: { __omega_command__: object } }).resume.__omega_command__).not.toHaveProperty("as_node");
  });

  it("sends pauseMarker when the caller asks for it (the entry describes the capability), and never otherwise", async () => {
    const sent: unknown[] = [];
    const client = new BridgeClient(connection, async (_url, init) => { sent.push(JSON.parse(String(init.body))); return new Response(sse("final", { output: {} })); });
    await collect(operation(client)("t", { ...request, pauseMarker: true } as Request, undefined));
    await collect(operation(client)("t", request, undefined));
    expect(sent[0]).toMatchObject({ pauseMarker: true, checkpointIdentity: true });
    expect(Object.hasOwn(sent[1] as object, "pauseMarker")).toBe(false);
  });

  it("returns busy or unsupported without retrying or falling back to plain input", async () => {
    for (const [error, status] of [["thread_busy", "busy"], ["state_edit_continue_unsupported", "unsupported"]]) {
      let sent = 0;
      const client = new BridgeClient(connection, async () => { sent++; return Response.json({ error }, { status: 409 }); });
      expect(await operation(client)("t", request, undefined).next()).toEqual({ done: true, value: { status } });
      expect(sent).toBe(1);
    }
  });

  it.each(["fetch rejection", "stream truncated after a checkpoint"] as const)(
    "C123 propagates %s without retrying or falling back to a plain run", async (failure) => {
      const calls: Array<{ url: string; method: string | undefined; body: unknown }> = [];
      const lost = new Error("fixture transport lost");
      const checkpoint = { checkpointId: "committed-sdk-id", next: ["middle"] };
      let sever = () => {};
      const client = new BridgeClient(connection, async (url, init) => {
        calls.push({ url, method: init.method, body: JSON.parse(String(init.body)) as unknown });
        if (failure === "fetch rejection") throw lost;
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          controller.enqueue(new TextEncoder().encode(sse("checkpoint", checkpoint)));
          sever = () => controller.error(lost);
        } }));
      });
      const result = operation(client)("t", request, undefined);
      if (failure === "stream truncated after a checkpoint") {
        expect(await result.next()).toEqual({ done: false, value: { kind: "checkpoint", ...checkpoint } });
        sever();
      }
      await expect(result.next()).rejects.toBe(lost);
      expect(calls).toEqual([{
        url: "http://127.0.0.1:12345/omega-bridge/v1/runs", method: "POST",
        body: expect.objectContaining({ resume: { __omega_command__: {
          update: request.values, checkpoint_id: request.checkpointId, as_node: request.asNode, continue: true
        } } })
      }]);
    });

  it("retains only the exact advertised state-edit capability", () => {
    const parsed = parseDescription(description("idle-root-sdk-v1"));
    expect(parsed.entries[0]).toHaveProperty("stateEditContinue", "idle-root-sdk-v1");
    for (const unsupported of [null, true, "future-version", 1]) {
      expect(() => parseDescription(description(unsupported))).toThrow(/stateEditContinue/);
    }
    const inherited = Object.assign(Object.create({ stateEditContinue: "idle-root-sdk-v1" }), { id: "chosen" });
    expect(parseDescription({ protocol: "omega-bridge/1", agent: {}, entries: [inherited] }).entries[0]).not.toHaveProperty("stateEditContinue");
  });
});
