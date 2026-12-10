import { describe, expect, it } from "vitest";
import { connect, type RemoteThreadState } from "./index.js";
import type { RemoteThreadStateOptions } from "../index.js";

const BASE = "https://agent.example/team";
const PATH = `${BASE}/studio/v1/threads/t%201%2Fa/state`;
const ID = "cp /+?&#,é";
const QUERY = `?checkpointId=${encodeURIComponent(ID)}`;
const STATE: RemoteThreadState<{ count: number }> = {
  threadId: "t 1/a", runId: "old-run",
  state: { runId: "old-run", threadId: "t 1/a", status: "paused", checkpointId: ID,
    phase: "after_superstep", superstep: 1, values: { count: 1 }, next: ["answer"], completed: ["start"], output: null }
};
// `state` answers the server's envelope; `getState` adds LangGraph's keys beside it.
const shaped = (name: "state" | "getState") => name === "state" ? STATE : {
  ...STATE, values: { count: 1 }, next: ["answer"],
  checkpoint: { thread_id: "t 1/a", checkpoint_ns: "", checkpoint_id: ID, checkpoint_map: {} },
  parent_checkpoint: null, created_at: null, metadata: {}, tasks: [], interrupts: []
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
function recorder(answer: (init?: RequestInit) => Response | Promise<Response> = () => json(200, STATE)) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const client = connect<{ count: number }>(BASE, { token: "test-token", fetch: async (url, init) => {
    calls.push({ url, init });
    return answer(init);
  } });
  return { client, calls };
}
// Runtime calls keep these contracts runnable against the previous signatures.
const dynamic = (method: unknown) => method as (id: string, ...options: unknown[]) => Promise<unknown>;

for (const name of ["state", "getState"] as const) describe(`threads.${name} checkpoint reads`, () => {
  it("encodes exactly one checkpointId and preserves the whole historical state", async () => {
    const { client, calls } = recorder();
    const options = Object.freeze({ checkpointId: ID } satisfies RemoteThreadStateOptions);
    expect(await dynamic(client.threads[name])("t 1/a", options)).toEqual(shaped(name));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(PATH + QUERY);
    expect(calls[0]?.init).toMatchObject({ method: "GET", credentials: "omit", redirect: "manual" });
    expect(calls[0]?.init?.body).toBeUndefined();
    expect(Object.fromEntries(new Headers(calls[0]?.init?.headers))).toEqual({ accept: "application/json", authorization: "Bearer test-token" });
  });

  it.each([undefined, {}, { subgraphs: false }, { checkpointId: undefined }, { checkpoint: undefined }])(
    "keeps the no-checkpoint request byte-identical for %j", async (options) => {
      const { client, calls } = recorder();
      await client.threads[name]("t 1/a");
      await dynamic(client.threads[name])("t 1/a", options);
      expect(calls[1]).toEqual(calls[0]);
      expect(calls[1]?.url).toBe(PATH);
    });

  it.each([
    { checkpoint: { checkpoint_id: ID } }, { checkpoint: { checkpointId: ID } },
    { checkpointId: ID, checkpoint: { checkpoint_id: ID, checkpointId: ID }, subgraphs: false }
  ])("maps matching checkpoint aliases %j without mutating them", async (options) => {
    const before = JSON.stringify(options);
    const { client, calls } = recorder();
    expect(await dynamic(client.threads[name])("t 1/a", options)).toEqual(shaped(name));
    expect(calls.map(call => call.url)).toEqual([PATH + QUERY]);
    expect(JSON.stringify(options)).toBe(before);
  });

  it.each([
    ["nonboolean subgraphs", { subgraphs: null }],
    ["unknown key", { metadata: undefined }], ["top-level conflict", { checkpointId: "one", checkpoint: { checkpoint_id: "two" } }],
    ["nested conflict", { checkpoint: { checkpoint_id: "one", checkpointId: "two" } }],
    ["unknown checkpoint key", { checkpoint: { checkpoint_id: ID, namespace: "other" } }],
    ["empty checkpoint", { checkpoint: {} }], ["blank id", { checkpointId: " \t" }],
    ["numeric id", { checkpointId: 3 }], ["null options", null], ["array options", []],
    ["null checkpoint", { checkpoint: null }]
  ])("refuses %s before dispatch", async (_label, options) => {
    const { client, calls } = recorder();
    await expect(dynamic(client.threads[name])("t 1/a", options)).rejects.toMatchObject({ status: null, code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("sends the validated value even when a later read would differ (Proxy)", async () => {
    const { client, calls } = recorder();
    // The own data descriptor says ID; an ordinary read through the Proxy would say "other".
    const options = new Proxy({ checkpointId: ID }, { get: () => "other" });
    const nested = new Proxy({ checkpoint_id: ID }, { get: () => "other" });
    await dynamic(client.threads[name])("t 1/a", options);
    await dynamic(client.threads[name])("t 1/a", { checkpoint: nested });
    expect(calls.map((call) => call.url)).toEqual([PATH + QUERY, PATH + QUERY]);
  });

  it("masks a bearer passed by mistake as the checkpoint id in error messages", async () => {
    const token = "synthetic~bearer-0123456789abcdef";
    const client = connect<{ count: number }>(BASE, { token, fetch: async () => new Response("down", { status: 500 }) });
    const error = await dynamic(client.threads[name])("t 1/a", { checkpointId: token }).catch((caught: unknown) => caught);
    const text = `${String((error as Error).message)} ${JSON.stringify(error)}`;
    expect(text).not.toContain(token);
    expect(text).not.toContain(encodeURIComponent(token));
    expect(text).not.toContain("synthetic%7Ebearer");
  });

  it("refuses extra positional arguments", async () => {
    const { client, calls } = recorder();
    await expect(dynamic(client.threads[name])("t 1/a", undefined, true)).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it("ignores inherited options and nested aliases without invoking getters", async () => {
    const inherited = Object.create(Object.defineProperties({}, {
      checkpointId: { get() { throw new Error("inherited checkpoint read"); } },
      signal: { get() { throw new Error("inherited signal read"); } },
      subgraphs: { get() { throw new Error("inherited subgraphs read"); } }
    }));
    const { client, calls } = recorder();
    await dynamic(client.threads[name])("t 1/a", inherited);
    const checkpoint = Object.create(inherited);
    Object.defineProperty(checkpoint, "checkpoint_id", { value: ID, enumerable: true });
    await dynamic(client.threads[name])("t 1/a", { checkpoint });
    expect(calls.map(call => call.url)).toEqual([PATH, PATH + QUERY]);
  });

  it("rejects own accessors and nonenumerable unknown keys without executing getters", async () => {
    const { client, calls } = recorder();
    for (const options of [
      Object.defineProperty({}, "checkpointId", { get() { throw new Error("accessor invoked"); } }),
      { checkpoint: Object.defineProperty({}, "checkpoint_id", { get() { throw new Error("accessor invoked"); } }) },
      Object.defineProperty({}, "unknown", { value: true }), { [Symbol("unknown")]: true }
    ]) await expect(dynamic(client.threads[name])("t 1/a", options)).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toEqual([]);
  });

  it.each([404, 400, 503])("preserves status %i, code and details without retrying", async (status) => {
    const code = status === 404 ? "checkpoint_not_found" : status === 400 ? "invalid_request" : "unavailable";
    const details = { checkpointId: ID, field: "checkpointId" };
    const { client, calls } = recorder(() => json(status, { error: { code, message: "Cannot read checkpoint", details } }));
    await expect(dynamic(client.threads[name])("t 1/a", { checkpointId: ID })).rejects.toMatchObject({ status, code, details });
    expect(calls).toHaveLength(1);
  });

  it.each(["fetch", "body"])("propagates cancellation during %s with the same signal and reason", async (phase) => {
    const controller = new AbortController();
    const reason = new Error("cancelled by caller");
    const { client, calls } = recorder(async (init) => {
      expect(init?.signal).toBe(controller.signal);
      if (phase === "fetch") {
        controller.abort(reason);
        throw reason;
      }
      return new Response(new ReadableStream({ start(stream) { controller.abort(reason); stream.error(reason); } }));
    });
    await expect(dynamic(client.threads[name])("t 1/a", { checkpointId: ID, signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
  });

  it("passes an already aborted signal without retrying", async () => {
    const controller = new AbortController();
    const reason = new Error("already cancelled");
    controller.abort(reason);
    const { client, calls } = recorder((init) => { expect(init?.signal).toBe(controller.signal); throw reason; });
    await expect(dynamic(client.threads[name])("t 1/a", { signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
  });
});
