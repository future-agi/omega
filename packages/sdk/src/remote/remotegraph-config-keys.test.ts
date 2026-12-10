// RemoteGraph config keys the server does not take are refused by name before any request, not dropped:
// tags and context are refused; recursionLimit is forwarded as the run's metadata.recursionLimit, which the server honours.
// A recording fetch pins every request; no server, model or API runs. Protocol simulation, not hosted evidence.
import { describe, expect, it } from "vitest";
import { connect, remoteGraph, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
interface Call { readonly path: string; readonly method: string; readonly body: unknown }

function setup() {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push({ path: String(input).slice(BASE.length), method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined });
    return json(200, { id: "run-1", status: "succeeded", threadId: "t1", output: { ok: true }, items: [],
      threadId2: "t1", state: { values: {}, next: [] } });
  };
  return { calls, graph: remoteGraph(connect(BASE, { token: "k", fetch }), { entry: "echo" }) };
}
const CONFIG = (extra: object) => ({ configurable: { thread_id: "t1" }, ...extra }) as never;

describe("remoteGraph config keys that are not forwarded", () => {
  for (const key of ["tags", "context"]) {
    it(`refuses ${key} by name on every call before any request`, async () => {
      const value = key === "tags" ? ["a"] : { user: "u" };
      const { calls, graph } = setup();
      const config = CONFIG({ [key]: value });
      const pattern = new RegExp(key, "u");
      await expect(graph.invoke({ x: 1 }, config)).rejects.toThrowError(pattern);
      await expect(graph.invoke({ x: 1 }, config)).rejects.toBeInstanceOf(RemoteAgentError);
      await expect(graph.batch([{ x: 1 }], config)).rejects.toThrowError(pattern);
      await expect(graph.getState(config)).rejects.toThrowError(pattern);
      await expect(graph.getStateHistory(config)).rejects.toThrowError(pattern);
      await expect(graph.updateState(config, { x: 1 })).rejects.toThrowError(pattern);
      await expect((async () => { for await (const _ of graph.stream({ x: 1 }, config)) { /* none */ } })()).rejects.toThrowError(pattern);
      expect(calls).toEqual([]);
    });
    it(`refuses ${key} in withConfig and in the graph's default config, before any request`, () => {
      const { calls, graph } = setup();
      const value = key === "tags" ? ["a"] : { user: "u" };
      expect(() => graph.withConfig({ [key]: value } as never)).toThrowError(new RegExp(key, "u"));
      const client = connect(BASE, { token: "k", fetch: async () => json(200, {}) });
      expect(() => remoteGraph(client, { entry: "echo", config: { [key]: value } as never })).toThrowError(new RegExp(key, "u"));
      expect(calls).toEqual([]);
    });
  }

  it("forwards recursionLimit as metadata.recursionLimit and keeps the caller's metadata", async () => {
    const { calls, graph } = setup();
    await graph.invoke({ x: 1 }, CONFIG({ recursionLimit: 7, metadata: { a: 1 } }));
    const run = calls.find((call) => call.method === "POST");
    expect((run?.body as { metadata?: unknown }).metadata).toEqual({ a: 1, recursionLimit: 7 });
  });

  it("refuses a recursionLimit that is not a positive integer before any request", async () => {
    const { calls, graph } = setup();
    for (const bad of [0, -1, 1.5, "7", null]) {
      await expect(graph.invoke({ x: 1 }, CONFIG({ recursionLimit: bad }))).rejects.toThrowError(/recursionLimit/u);
    }
    expect(calls).toEqual([]);
  });
});
