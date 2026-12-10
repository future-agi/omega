import { describe, expect, it } from "vitest";
import { connect, type RemoteThreadState } from "./index.js";

const BASE = "https://agent.example/team";
const PATH = `${BASE}/studio/v1/threads/t%201%2Fa/state`;
const ID = "cp /+?&#,é";
const CHECKPOINT = `checkpointId=${encodeURIComponent(ID)}`;
const CHILD = { runId: "child-run", threadId: null, status: "paused", checkpointId: "c1", phase: "after_superstep", superstep: 1,
  values: { note: "inner" }, next: ["ask"], completed: [], output: null } as const;
const NESTED: RemoteThreadState<{ count: number }> = {
  threadId: "t 1/a", runId: "run-1",
  state: { runId: "run-1", threadId: "t 1/a", status: "paused", checkpointId: ID, phase: "after_superstep", superstep: 2,
    values: { count: 2 }, next: [], completed: ["parent"], output: null },
  subgraphs: [{ node: "parent", namespace: "parent:child", index: 0, state: CHILD,
    subgraphs: [{ node: "child", namespace: "parent:child:leaf", state: CHILD, subgraphs: [], cut: true }], cut: false }]
};
const UNAVAILABLE = { threadId: "t 1/a", runId: "run-1", state: NESTED.state, subgraphs: [],
  subgraphsUnavailable: { runKind: "omega-agent", reason: "subgraphs unavailable for this run kind" } };
// `state` answers the server's envelope; `getState` adds LangGraph's keys beside it.
const shaped = <T extends { state: unknown }>(name: "state" | "getState", body: T) => name === "state" ? body : {
  ...body, values: { count: 2 }, next: [],
  checkpoint: { thread_id: "t 1/a", checkpoint_ns: "", checkpoint_id: ID, checkpoint_map: {} },
  parent_checkpoint: null, created_at: null, metadata: {}, tasks: [], interrupts: []
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
function recorder(answer: () => Response = () => json(200, NESTED)) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const client = connect<{ count: number }>(BASE, { token: "test-token", fetch: async (url, init) => { calls.push({ url, init }); return answer(); } });
  return { client, calls };
}
const dynamic = (method: unknown) => method as (id: string, ...options: unknown[]) => Promise<unknown>;

for (const name of ["state", "getState"] as const) describe(`threads.${name} with subgraphs`, () => {
  it("sends subgraphs=true on one GET and returns the nested state unchanged", async () => {
    const { client, calls } = recorder();
    const result = await client.threads[name]("t 1/a", { subgraphs: true });
    expect(result).toEqual(shaped(name, NESTED));
    expect(result.subgraphs?.[0]?.subgraphs[0]?.cut).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${PATH}?subgraphs=true`);
    expect(calls[0]?.init).toMatchObject({ method: "GET", credentials: "omit", redirect: "manual" });
    expect(calls[0]?.init?.body).toBeUndefined();
    expect(Object.fromEntries(new Headers(calls[0]?.init?.headers))).toEqual({ accept: "application/json", authorization: "Bearer test-token" });
  });

  it("combines with a checkpoint selector: the children of that checkpoint", async () => {
    const { client, calls } = recorder();
    await client.threads[name]("t 1/a", { checkpointId: ID, subgraphs: true });
    await dynamic(client.threads[name])("t 1/a", { checkpoint: { checkpoint_id: ID }, subgraphs: true });
    expect(calls.map(call => call.url)).toEqual([`${PATH}?${CHECKPOINT}&subgraphs=true`, `${PATH}?${CHECKPOINT}&subgraphs=true`]);
  });

  it("keeps subgraphs: false and omission on the unchanged request", async () => {
    const { client, calls } = recorder();
    await client.threads[name]("t 1/a");
    await client.threads[name]("t 1/a", { subgraphs: false });
    expect(calls.map(call => call.url)).toEqual([PATH, PATH]);
  });

  it("returns subgraphsUnavailable as the server sent it", async () => {
    const { client } = recorder(() => json(200, UNAVAILABLE));
    expect(await client.threads[name]("t 1/a", { subgraphs: true })).toEqual(shaped(name, UNAVAILABLE));
  });

  it.each([["null", null], ["string", "true"], ["number", 1], ["object", {}]])("refuses a %s subgraphs value before any request", async (_label, value) => {
    const { client, calls } = recorder();
    await expect(dynamic(client.threads[name])("t 1/a", { subgraphs: value })).rejects.toMatchObject({ status: null, code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("reads subgraphs once, from an own data field", async () => {
    const { client, calls } = recorder();
    let reads = 0;
    const options = new Proxy({ subgraphs: true }, { get: (target, key) => { reads += 1; return reads === 1 ? Reflect.get(target, key) : false; } });
    await dynamic(client.threads[name])("t 1/a", options);
    expect(calls.map(call => call.url)).toEqual([`${PATH}?subgraphs=true`]);
    const inherited = Object.create(Object.defineProperty({}, "subgraphs", { get() { throw new Error("inherited subgraphs read"); } }));
    await dynamic(client.threads[name])("t 1/a", inherited);
    expect(calls[1]?.url).toBe(PATH);
    await expect(dynamic(client.threads[name])("t 1/a", Object.defineProperty({}, "subgraphs", { get() { throw new Error("accessor invoked"); } })))
      .rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(2);
  });

  it("preserves a server refusal's status, code and details without retrying", async () => {
    const details = { field: "subgraphs" };
    const { client, calls } = recorder(() => json(400, { error: { code: "invalid_request", message: "Invalid thread state parameter subgraphs", details } }));
    await expect(client.threads[name]("t 1/a", { subgraphs: true })).rejects.toMatchObject({ status: 400, code: "invalid_request", details });
    expect(calls).toHaveLength(1);
  });
});
