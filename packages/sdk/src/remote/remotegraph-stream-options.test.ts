// RemoteGraph.stream takes LangGraph's `subgraphs` and our `frameView`, wired to client.runs.stream. A fake agent server
// records every request; no server, model or API runs. Protocol simulation, not hosted evidence.
import { describe, expect, it } from "vitest";
import { connect, remoteGraph } from "./index.js";

const BASE = "https://agent.example";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const frame = (id: string, mode: string, data: unknown) =>
  `id: ${id}\nevent: ${mode}\ndata: ${JSON.stringify({ mode, runId: "r1", seq: 1, ns: [], data })}\n\n`;
const end = `event: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId: "r1", status: "succeeded" })}\n\n`;

function setup() {
  const calls: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? "GET"} ${input.slice(BASE.length)}`);
    return init?.method === "POST"
      ? new Response(JSON.stringify({ id: "r1", status: "running", threadId: "t1" }), { status: 202 })
      : new Response(frame("1", "values", { checkpointId: "c", superstep: 0, values: { n: 2 } }) + end, SSE);
  };
  return { calls, graph: remoteGraph(connect(BASE, { token: "k", fetch }), { entry: "echo" }) };
}
const drain = async (stream: AsyncIterable<unknown>): Promise<unknown[]> => { const out: unknown[] = []; for await (const part of stream) out.push(part); return out; };

describe("remoteGraph.stream frameView and subgraphs", () => {
  it("frameView langgraph yields { event, data } parts with the state as data", async () => {
    const { graph } = setup();
    const parts = await drain(graph.stream({ x: 1 }, undefined, { streamMode: "values", frameView: "langgraph" })) as Array<{ event: string; data: unknown }>;
    expect(parts[0]).toMatchObject({ event: "metadata" });
    expect(parts.find((part) => part.event === "values")).toMatchObject({ event: "values", data: { n: 2 } });
  });

  it("without frameView the parts keep the server's frames", async () => {
    const { graph } = setup();
    const parts = await drain(graph.stream({ x: 1 }, undefined, { streamMode: "values" })) as Array<{ event: string; data: unknown }>;
    expect(parts.find((part) => part.event === "values")?.data).toMatchObject({ mode: "values", data: { values: { n: 2 } } });
  });

  it("subgraphs false leaves nested frames out of the stream request; true keeps the default", async () => {
    const off = setup();
    await drain(off.graph.stream({ x: 1 }, undefined, { streamMode: "values", subgraphs: false }));
    expect(off.calls.at(-1)).toBe("GET /studio/v1/runs/r1/stream?streamMode=values&subgraphs=false");
    const on = setup();
    await drain(on.graph.stream({ x: 1 }, undefined, { streamMode: "values", subgraphs: true }));
    expect(on.calls.at(-1)).toBe("GET /studio/v1/runs/r1/stream?streamMode=values");
  });

  it("refuses a bad frameView or subgraphs by name before any request, on a Command too", async () => {
    const { calls, graph } = setup();
    for (const options of [{ frameView: "x" }, { subgraphs: "no" }, { subgraphs: null }]) {
      await expect(drain(graph.stream({ x: 1 }, undefined, options as never))).rejects.toThrowError(/frameView|subgraphs/u);
      await expect(drain(graph.stream({ resume: 1 }, { configurable: { thread_id: "t1" } }, options as never))).rejects.toThrowError(/frameView|subgraphs/u);
    }
    expect(calls).toEqual([]);
  });
});
