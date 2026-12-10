// RemoteGraph.getStateHistory takes the options @langchain/langgraph's RemoteGraph takes: `before` as a config
// ({ configurable: { checkpoint_id } }) or a cursor, `filter` (sent as the metadata filter) and `limit` (default 10).
// A fake agent server records every request; no server, model or API runs. Protocol simulation, not hosted evidence.
import { describe, expect, it } from "vitest";
import { connect, remoteGraph } from "./index.js";

const BASE = "https://agent.example";
function setup() {
  const calls: string[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? "GET"} ${decodeURIComponent(input.slice(BASE.length))}`);
    return new Response(JSON.stringify({ order: "newest_first", before: null, items: [{ runId: "r1", threadId: "t1", checkpoint: { id: "c1" } }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, graph: remoteGraph(connect(BASE, { token: "k", fetch }), { entry: "echo" }) };
}
const CONFIG = { configurable: { thread_id: "t1" } };

describe("remoteGraph.getStateHistory options", () => {
  it("sends limit 10 by default, as the oracle does", async () => {
    const { calls, graph } = setup();
    await graph.getStateHistory(CONFIG);
    expect(calls).toEqual(["GET /studio/v1/threads/t1/history?limit=10"]);
  });
  it("an explicit limit wins", async () => {
    const { calls, graph } = setup();
    await graph.getStateHistory(CONFIG, { limit: 3 });
    expect(calls).toEqual(["GET /studio/v1/threads/t1/history?limit=3"]);
  });
  it("before as a config sends its checkpoint id and not '[object Object]'", async () => {
    const { calls, graph } = setup();
    await graph.getStateHistory(CONFIG, { before: { configurable: { checkpoint_id: "c2" } } });
    expect(calls).toEqual(["GET /studio/v1/threads/t1/history?limit=10&before=c2"]);
  });
  it("before as a cursor string is unchanged", async () => {
    const { calls, graph } = setup();
    await graph.getStateHistory(CONFIG, { before: "c9", limit: 2 });
    expect(calls).toEqual(["GET /studio/v1/threads/t1/history?limit=2&before=c9"]);
  });
  it("filter is sent as the metadata filter", async () => {
    const { calls, graph } = setup();
    await graph.getStateHistory(CONFIG, { filter: { source: "loop" } });
    expect(calls).toEqual(['GET /studio/v1/threads/t1/history?limit=10&metadata={"source":"loop"}']);
  });
  it("refuses a before config without a checkpoint id and a bad filter or limit before any request", async () => {
    const { calls, graph } = setup();
    for (const options of [{ before: { configurable: {} } }, { before: {} }, { before: 5 }, { filter: [1] }, { filter: "x" }]) {
      await expect(graph.getStateHistory(CONFIG, options as never)).rejects.toThrowError(/before|filter/u);
    }
    expect(calls).toEqual([]);
  });
});
