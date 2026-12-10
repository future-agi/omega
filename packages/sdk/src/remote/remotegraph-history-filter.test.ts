// RemoteGraph.getStateHistory checks its `filter` as threads.getHistory checks its `metadata` (a plain JSON object holding only JSON values), on the client
// of connect() and on the client of @omega/sdk/langgraph alike, and both answer the same checkpoints for the same page. A fake agent server records every
// request; no server, model or API runs. Protocol simulation.
import { describe, expect, it } from "vitest";
import { connect, remoteGraph, RemoteAgentError } from "./index.js";
import { Client as LangGraphClient } from "../langgraph/index.js";

const BASE = "https://agent.example";
const ITEMS = [
  { runId: "r2", threadId: "t1", checkpoint: { id: "c2", state: { n: 2 } }, metadata: { step: 2 } },
  { runId: "r1", threadId: "t1", checkpoint: { id: "c1", state: { n: 1 } }, metadata: { step: 1 } }
];
function fakeFetch(calls: string[]) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push(`${init?.method ?? "GET"} ${decodeURIComponent(input.slice(BASE.length))}`);
    return new Response(JSON.stringify({ order: "newest_first", before: null, items: ITEMS }), { status: 200, headers: { "content-type": "application/json" } });
  };
}
const CONFIG = { configurable: { thread_id: "t1" } };
const clients = (calls: string[]) => ({
  connect: connect(BASE, { token: "k", fetch: fakeFetch(calls) }),
  langgraph: new LangGraphClient({ apiUrl: BASE, apiKey: "k", callerOptions: { fetch: fakeFetch(calls) } })
});

describe("getStateHistory validates its filter as threads.getHistory does", () => {
  const BAD: Array<[string, unknown]> = [["undefined value", { a: undefined }], ["NaN", { a: Number.NaN }], ["a Date", { a: new Date(0) }], ["a bigint", { a: 1n }]];
  for (const [clientName] of [["connect"], ["langgraph"]] as const) {
    for (const [name, filter] of BAD) {
      it(`${clientName} client: a filter with ${name} is refused with invalid_request before any request, as getHistory refuses it`, async () => {
        const calls: string[] = [];
        const client = clients(calls)[clientName as "connect" | "langgraph"];
        const history = await (client.threads.getHistory("t1", { metadata: filter } as never) as Promise<unknown>).then(() => undefined, (error: unknown) => error);
        expect(history).toBeInstanceOf(RemoteAgentError);
        calls.length = 0;
        const error = await remoteGraph(client as never, { entry: "echo" }).getStateHistory(CONFIG, { filter } as never).then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(RemoteAgentError);
        expect((error as RemoteAgentError).code).toBe("invalid_request");
        expect((error as RemoteAgentError).code).toBe((history as RemoteAgentError).code);
        expect((error as RemoteAgentError).message).toBe((history as RemoteAgentError).message);
        expect(calls).toEqual([]);
      });
    }
  }

  it("a valid filter keeps its URL", async () => {
    const calls: string[] = [];
    await remoteGraph(clients(calls).connect, { entry: "echo" }).getStateHistory(CONFIG, { filter: { source: "loop", n: 1, nested: { ok: [1, "a", null, true] } } });
    expect(calls).toEqual(['GET /studio/v1/threads/t1/history?limit=10&metadata={"source":"loop","n":1,"nested":{"ok":[1,"a",null,true]}}']);
  });
});

describe("remoteGraph on connect() and on the @omega/sdk/langgraph client answer the same state history", () => {
  const PAGES: Array<[string, Record<string, unknown>]> = [
    ["default", {}], ["limit", { limit: 3 }], ["before string", { before: "c2", limit: 2 }],
    ["before config", { before: { configurable: { checkpoint_id: "c2" } } }], ["filter", { filter: { source: "loop" } }]
  ];
  for (const [name, page] of PAGES) {
    it(`${name}: the same items and the same request`, async () => {
      const callsA: string[] = [], callsB: string[] = [];
      const a = await remoteGraph(clients(callsA).connect, { entry: "echo" }).getStateHistory(CONFIG, page as never);
      const b = await remoteGraph(clients(callsB).langgraph as never, { entry: "echo" }).getStateHistory(CONFIG, page as never);
      expect(b).toEqual(a);
      expect(b).toEqual(ITEMS);
      expect(callsB).toEqual(callsA);
      expect(callsA).toHaveLength(1);
    });
  }
});
