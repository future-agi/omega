// The SDK checkpoint ids of Omega's bridge bookkeeping (`bridge.sdkCheckpoint`) reach no answer of the client from @omega/sdk/langgraph: not a run record's checkpoints, not
// the frames of a run's event stream, not a list of runs. connect() and the root Client answer them as the server sends them. A fake fetch answers; no server, no model.
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "../langgraph/index.js";
import { connect } from "./index.js";

const BASE = "https://agent.example/team";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const sdk = (tag: string) => ({ threadId: "t1", checkpointNs: "", checkpointId: `NATIVE-SDK-${tag}` });
const state = (tag: string, extra: object = { entryId: "graph" }) => ({ count: 1, bridge: { ...extra, sdkCheckpoint: sdk(tag) } });
const checkpoint = (id: string, tag: string, extra?: object) => ({ id, phase: "after_superstep", superstep: 1, createdAt: "2026-01-02T00:00:00.000Z", nextNodeIds: [], state: state(tag, extra) });
const RUN = { id: "r1", status: "succeeded", threadId: "t1", entryId: "graph", output: { count: 1 }, steps: [], checkpoints: [checkpoint("cp1", "A"), checkpoint("cp2", "B", {}), checkpoint("cp3", "C")] };
const NATIVE_ID = /NATIVE-|sdkCheckpoint/u;

function fetcher(answer: (method: string, path: string) => Response) {
  const fetch = async (url: string, init?: { method?: string }): Promise<Response> => answer(init?.method ?? "GET", url.slice(BASE.length));
  return fetch;
}
const nativePayload = (tag: string) => ({ config: { configurable: { checkpoint_ns: "", thread_id: "t1", checkpoint_id: `NATIVE-CFG-${tag}` } },
  parent_config: { configurable: { checkpoint_ns: "", thread_id: "t1", checkpoint_id: `NATIVE-PARENT-${tag}` } }, values: { count: 1 }, metadata: { source: "loop", step: 1, parents: { "": `NATIVE-PARENTS-${tag}` } }, next: [], tasks: [] });
const modeFrames = (mode: string, data: unknown) => `id: 1\nevent: ${mode}\ndata: ${JSON.stringify({ mode, runId: "r1", seq: 1, ns: [], data })}\n\n`
  + `event: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId: "r1", status: "succeeded" })}\n\n`;
let streamOverride: string | undefined;
const frames = () => {
  const events = [{ kind: "checkpoint", checkpoint: checkpoint("cp1", "A") }, { kind: "checkpoint", checkpoint: checkpoint("cp2", "B", {}) }, { kind: "state", values: state("C") }];
  const body = events.map((data, index) => `id: ${index + 1}\nevent: events\ndata: ${JSON.stringify({ mode: "events", runId: "r1", seq: index + 1, ns: [], data })}\n\n`).join("")
    + `event: studio.end\ndata: ${JSON.stringify({ kind: "studio.end", runId: "r1", status: "succeeded" })}\n\n`;
  return body;
};
const answers = (method: string, path: string): Response => {
  const route = path.split("?")[0];
  if (method === "GET" && route === "/studio/v1/runs/r1") return json(RUN);
  if (method === "GET" && route === "/studio/v1/threads/t1/runs") return json({ runs: [RUN] });
  if (method === "POST" && route === "/studio/v1/threads/t1/runs") return json({ ...RUN, status: "running" }, 202);
  if (method === "POST" && route === "/studio/v1/runs") return json({ ...RUN, status: "running" }, 202);
  if (method === "GET" && route === "/studio/v1/runs/r1/stream") return new Response(streamOverride ?? frames(), SSE);
  return json({ error: { code: "not_found", message: route } }, 404);
};
const subpath = () => new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch: fetcher(answers) } });
const root = () => connect(BASE, { token: "t", fetch: fetcher(answers) });
const collect = async (iterable: AsyncIterable<unknown>): Promise<unknown[]> => { const parts: unknown[] = []; for await (const part of iterable) parts.push(part); return parts; };

afterEach(() => { streamOverride = undefined; });

describe("the client from @omega/sdk/langgraph answers no SDK checkpoint id on a run", () => {
  it("runs.get: the checkpoints' state holds no sdkCheckpoint, and a bridge with other fields keeps them", async () => {
    const run = await subpath().runs.get("t1", "r1") as unknown as typeof RUN;
    expect(JSON.stringify(run)).not.toMatch(NATIVE_ID);
    expect(run.checkpoints[0]!.state).toEqual({ count: 1, bridge: { entryId: "graph" } });
    expect(run.checkpoints[1]!.state).toEqual({ count: 1 });
    expect(run.checkpoints.map((item) => item.id)).toEqual(["cp1", "cp2", "cp3"]);
  });
  it("runs.list: the same", async () => {
    const list = await subpath().runs.list("t1");
    expect(JSON.stringify(list)).not.toMatch(NATIVE_ID);
  });
  it("runs.stream with the events mode: no frame holds an sdkCheckpoint", async () => {
    const stream = await subpath().runs.stream(null, "graph", { input: {}, streamMode: ["events"] } as never);
    const parts = await collect(stream as unknown as AsyncIterable<unknown>);
    expect(parts.length).toBeGreaterThan(0);
    expect(JSON.stringify(parts)).not.toMatch(NATIVE_ID);
  });
  it("runs.joinStream: the same", async () => {
    const parts = await collect(subpath().runs.joinStream("t1", "r1", { streamMode: ["events"] } as never) as unknown as AsyncIterable<unknown>);
    expect(parts.length).toBeGreaterThan(0);
    expect(JSON.stringify(parts)).not.toMatch(NATIVE_ID);
  });
});

describe("the client from @omega/sdk/langgraph answers no native checkpoint id in a checkpoint payload of a stream", () => {
  const read = async (client: { runs: { joinStream: (...args: never[]) => unknown } }, mode: string): Promise<string> =>
    JSON.stringify(await collect(client.runs.joinStream("t1" as never, "r1" as never, { streamMode: [mode] } as never) as AsyncIterable<unknown>));
  const cases: Array<[string, unknown]> = [
    ["checkpoints", nativePayload("A")],
    ["debug", { type: "checkpoint", step: 1, timestamp: "2026-01-01T00:00:00Z", payload: nativePayload("B") }],
    ["events", { kind: "studio.langgraph", metadata: { mode: "debug", ns: [], data: { type: "checkpoint", step: 1, payload: nativePayload("C") } } }]
  ];
  it.each(cases)("%s: the checkpoint ids are left out, the thread, namespace and values stay", async (mode, data) => {
    streamOverride = modeFrames(mode, data);
    const text = await read(subpath() as never, mode);
    expect(text).not.toMatch(NATIVE_ID);
    expect(text).toContain('"thread_id":"t1"');
    expect(text).toContain('"values":{"count":1}');
  });
  it.each(cases)("%s: connect() keeps them", async (mode, data) => {
    streamOverride = modeFrames(mode, data);
    expect(await read(root() as never, mode)).toMatch(/NATIVE-CFG-|NATIVE-PARENT-/u);
  });
});

describe("connect() answers a run as the server sends it", () => {
  it("get keeps the bookkeeping", async () => {
    expect(JSON.stringify(await root().runs.get("r1"))).toMatch(/NATIVE-SDK-A/u);
  });
  it("the event stream keeps it", async () => {
    const parts = await collect(root().runs.joinStream("r1", { streamMode: ["events"] } as never) as unknown as AsyncIterable<unknown>);
    expect(JSON.stringify(parts)).toMatch(/NATIVE-SDK-A/u);
  });
});

describe("the thread state of the client from @omega/sdk/langgraph answers the values and next of the native view", () => {
  const waiting = { threadId: "t1", runId: "r1", state: { runId: "r1", threadId: "t1", status: "waiting", checkpointId: "cp9", values: { input: { log: [] }, steps: [], bridge: { entryId: "graph", sdkCheckpoint: sdk("W") }, values: { log: ["a"] } },
    next: ["agent"], completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], updatedAt: "2026-01-02T00:00:00.000Z" },
  native: { values: { log: ["a"] }, next: ["ask"], checkpoint: { thread_id: "t1", checkpoint_ns: "", checkpoint_id: "NATIVE-W", checkpoint_map: null }, metadata: {}, created_at: "2026-01-02T00:00:00.000Z", parent_checkpoint: null, tasks: [], interrupts: [] } };
  const answer = (method: string, path: string): Response => (method === "GET" && path.split("?")[0] === "/studio/v1/threads/t1/state" ? json(waiting) : json({ error: { code: "not_found", message: path } }, 404));
  it("values and next are the graph's, and no native id is in the answer", async () => {
    const state = await new Client({ apiUrl: BASE, apiKey: "t", callerOptions: { fetch: fetcher(answer) } }).threads.getState("t1") as unknown as { values: unknown; next: string[]; checkpoint: { checkpoint_id: string } };
    expect(state.values).toEqual({ log: ["a"] });
    expect(state.next).toEqual(["ask"]);
    expect(state.checkpoint.checkpoint_id).toBe("cp9");
    expect(JSON.stringify(state)).not.toMatch(NATIVE_ID);
  });
  it("connect() answers the server's own values and next", async () => {
    const state = await connect(BASE, { token: "t", fetch: fetcher(answer) }).threads.getState("t1") as unknown as { values: { values: unknown }; next: string[] };
    expect(state.next).toEqual(["agent"]);
    expect(state.values.values).toEqual({ log: ["a"] });
  });
});
