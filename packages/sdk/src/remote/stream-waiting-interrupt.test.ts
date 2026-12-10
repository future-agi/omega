// With frameView "langgraph", a run that ends waiting surfaces its pending interrupts as {"__interrupt__": [{ id, value }]}
// in the updates and values parts before `end`, as LangGraph's stream does. A fake agent server; no model or API runs.
import { describe, expect, it } from "vitest";
import { connect, remoteGraph } from "./index.js";

const BASE = "https://agent.example";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const frame = (id: string, mode: string, data: unknown) =>
  `id: ${id}\nevent: ${mode}\ndata: ${JSON.stringify({ mode, runId: "r1", seq: 1, ns: [], data })}\n\n`;
const end = (status: string) => `event: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId: "r1", status })}\n\n`;
const PENDING = { id: "int-1", runId: "r1", threadId: "t1", entryId: "e", workflowId: "w", kind: "wait", nodeId: "ask", label: null,
  key: "k", checkpointId: "cp-1", reason: "Which plan?", input: { plan: "a" }, answerSchema: null, decisions: ["answer"],
  status: "pending", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", expiresAt: null, resolution: null };

function setup(status: string, pending: unknown[] = [PENDING], frames = "") {
  const calls: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const call = `${init?.method ?? "GET"} ${input.slice(BASE.length)}`;
    calls.push(call);
    if (call.startsWith("GET /studio/v1/presets/")) return new Response(JSON.stringify({ id: "e" }), { status: 200, headers: { "content-type": "application/json" } });
    if (call.startsWith("POST ")) return new Response(JSON.stringify({ id: "r1", status: "running", threadId: "t1" }), { status: 202 });
    if (call.startsWith("GET /studio/v1/interrupts")) return new Response(JSON.stringify({ interrupts: pending, pending: pending.length, lastEventId: null }), { status: 200 });
    const body = frames !== "" ? frames : call.includes("values") ? frame("1", "values", { checkpointId: "c", superstep: 0, values: { n: 1 } }) : "";
    return new Response(body + end(status), SSE);
  };
  const client = connect(BASE, { token: "k", fetch });
  return { calls, client, graph: remoteGraph(client, { entry: "e" }) };
}
const drain = async (stream: AsyncIterable<unknown>) => { const out: Array<{ event: string; data: unknown }> = []; for await (const part of stream) out.push(part as never); return out; };
const ITEM = { id: "int-1", value: { plan: "a" } };

describe("waiting run, frameView langgraph", () => {
  it("graph.stream: updates and values carry __interrupt__ before end", async () => {
    const { graph } = setup("waiting");
    const parts = await drain(graph.stream({ x: 1 }, undefined, { streamMode: ["updates", "values"], frameView: "langgraph" }));
    expect(parts.map((part) => part.event)).toEqual(["metadata", "values", "updates", "values", "end"]);
    expect(parts[2]!.data).toEqual({ __interrupt__: [ITEM] });
    expect(parts[3]!.data).toEqual({ __interrupt__: [ITEM] });
  });
  it("only the requested modes get the part", async () => {
    const { graph } = setup("waiting");
    const parts = await drain(graph.stream({ x: 1 }, undefined, { streamMode: "values", frameView: "langgraph" }));
    expect(parts.map((part) => part.event)).toEqual(["metadata", "values", "values", "end"]);
  });
  it("runs.stream(threadId, assistantId, payload) does the same", async () => {
    const { client } = setup("waiting");
    const parts = await drain(client.runs.stream("t1", "e", { input: { x: 1 }, streamMode: ["updates"], frameView: "langgraph" }));
    expect(parts.map((part) => part.event)).toEqual(["metadata", "updates", "end"]);
    expect(parts[1]!.data).toEqual({ __interrupt__: [ITEM] });
  });
  it("joinStream does the same", async () => {
    const { client } = setup("waiting");
    const parts = await drain(client.runs.joinStream("r1", { streamMode: "updates", frameView: "langgraph" }));
    expect(parts.map((part) => part.event)).toEqual(["metadata", "updates", "end"]);
  });
  it("a succeeded run, an omega view and a waiting run with nothing pending add no part and no request", async () => {
    const done = setup("succeeded");
    expect((await drain(done.graph.stream({ x: 1 }, undefined, { streamMode: "values", frameView: "langgraph" }))).map((part) => part.event)).toEqual(["metadata", "values", "end"]);
    expect(done.calls.some((call) => call.startsWith("GET /studio/v1/interrupts"))).toBe(false);
    const omega = setup("waiting");
    expect((await drain(omega.graph.stream({ x: 1 }, undefined, { streamMode: "values" }))).some((part) => JSON.stringify(part.data).includes("__interrupt__"))).toBe(false);
    const none = setup("waiting", []);
    expect((await drain(none.graph.stream({ x: 1 }, undefined, { streamMode: "values", frameView: "langgraph" }))).map((part) => part.event)).toEqual(["metadata", "values", "end"]);
  });
});

// A bridge entry's server already sends LangGraph's `__interrupt__` frame for a pause, with the LangGraph interrupt id.
describe("waiting run of a bridge entry, frameView langgraph", () => {
  const serverItem = { value: { plan: "a" }, id: "lg-1", response_schema: null };
  const serverFrames = (modes: string[], item: unknown = serverItem) => modes.map((mode, index) => frame(String(index + 1), mode,
    mode === "values" ? { checkpointId: "c", superstep: 0, values: { n: 1, __interrupt__: [item] } } : { __interrupt__: [item] })).join("");
  const interruptParts = (parts: Array<{ event: string; data: unknown }>, mode: string) => parts.filter((part) => part.event === mode &&
    typeof part.data === "object" && part.data !== null && "__interrupt__" in part.data).flatMap((part) => (part.data as { __interrupt__: unknown[] }).__interrupt__);
  const BRIDGE_ROW = { ...PENDING, key: "langgraph:id:lg-1" };

  it("keeps the server's frame and adds no second one, naming the row's id when the server's id is not a row id", async () => {
    const { graph } = setup("waiting", [BRIDGE_ROW], serverFrames(["updates", "values"]));
    const parts = await drain(graph.stream({ x: 1 }, undefined, { streamMode: ["updates", "values"], frameView: "langgraph" }));
    expect(interruptParts(parts, "updates")).toEqual([{ ...serverItem, id: "int-1" }]);
    expect(interruptParts(parts, "values")).toEqual([{ ...serverItem, id: "int-1" }]);
    expect(parts.map((part) => part.event)).toEqual(["metadata", "updates", "values", "end"]);
  });
  it("keeps a server id that already names a row, and one that matches no row", async () => {
    const same = setup("waiting", [BRIDGE_ROW], serverFrames(["updates"], { ...serverItem, id: "int-1" }));
    expect(interruptParts(await drain(same.graph.stream({ x: 1 }, undefined, { streamMode: "updates", frameView: "langgraph" })), "updates"))
      .toEqual([{ ...serverItem, id: "int-1" }]);
    const other = setup("waiting", [BRIDGE_ROW], serverFrames(["updates"], { ...serverItem, id: "lg-other" }));
    expect(interruptParts(await drain(other.graph.stream({ x: 1 }, undefined, { streamMode: "updates", frameView: "langgraph" })), "updates"))
      .toEqual([{ ...serverItem, id: "lg-other" }]);
  });
  it("adds the client's frame only in a mode the server sent none in", async () => {
    const { graph } = setup("waiting", [BRIDGE_ROW], serverFrames(["updates"]));
    const parts = await drain(graph.stream({ x: 1 }, undefined, { streamMode: ["updates", "values"], frameView: "langgraph" }));
    expect(interruptParts(parts, "updates")).toHaveLength(1);
    expect(interruptParts(parts, "values")).toEqual([{ id: "int-1", value: { plan: "a" } }]);
  });
  it("leaves the server's frame unchanged when the run did not end waiting", async () => {
    const { graph } = setup("succeeded", [BRIDGE_ROW], serverFrames(["updates"]));
    const parts = await drain(graph.stream({ x: 1 }, undefined, { streamMode: "updates", frameView: "langgraph" }));
    expect(interruptParts(parts, "updates")).toEqual([serverItem]);
  });
});
