// Deterministic fetch fixtures only: no server, model, or external API runs.
import { describe, expect, expectTypeOf, it } from "vitest";
import type { JsonValue } from "@omega/core";
import { connect, remoteGraph, RemoteAgentError, type RemoteGraphConfig, type RemoteGraphInterrupt } from "./index.js";

const BASE = "https://agent.example/team";
interface Call {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}
function recorder(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const call = { path: url.slice(BASE.length), method: init?.method ?? "GET", init,
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined };
    calls.push(call);
    return answer(call);
  };
  return { calls, client: connect(BASE, { token: "test-token", fetch }) };
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const run = (id: string, output: JsonValue, status = "succeeded") => ({
  id, workflowId: "echo", traceId: "trace1", status, output, threadId: null, entryId: "echo", steps: [], checkpoints: []
});
const error = { code: "thread_busy", message: "The thread is busy.", details: { threadId: "t/1", reason: "running" } };
const wire = (calls: Call[]) => calls.map(({ method, path, body }) => [method, path, body]);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/** A blocking call sends the caller's signal joined with the connect bound: the same signal, or one that is not aborted unless the caller's is. */
function joinsCaller(sent: AbortSignal | null | undefined, caller: AbortSignal | undefined): void {
  if (sent === caller) return;
  expect(sent).toBeInstanceOf(AbortSignal);
  expect(sent?.aborted).toBe(caller?.aborted ?? false);
}

describe("RemoteGraph.batch", () => {
  it("waits for each invoke to settle, including its join, before starting the next input", async () => {
    const joined = deferred<void>();
    const release = deferred<Response>();
    let posts = 0;
    const { client, calls } = recorder((call) => {
      if (call.method === "POST") {
        posts += 1;
        return json(run(`r${posts}`, posts === 1 ? null : { answer: 2 }, posts === 1 ? "running" : "succeeded"));
      }
      joined.resolve();
      return release.promise;
    });
    const result = remoteGraph(client).batch(["first", "second"]);
    try {
      await joined.promise;
      expect(wire(calls)).toEqual([
        ["POST", "/studio/v1/runs", { input: "first" }], ["GET", "/studio/v1/runs/r1/join", undefined]
      ]);
    } finally { release.resolve(json(run("r1", { answer: 1 }))); }
    expect(await result).toEqual([{ answer: 1 }, { answer: 2 }]);
    expect(wire(calls)).toEqual([
      ["POST", "/studio/v1/runs", { input: "first" }], ["GET", "/studio/v1/runs/r1/join", undefined],
      ["POST", "/studio/v1/runs", { input: "second" }]
    ]);
  });

  it("broadcasts config and merges defaults and withConfig just as invoke does, without mutation", async () => {
    const { client, calls } = recorder(() => json(run("r1", "ok")));
    const defaults = { metadata: { base: 1, replace: "base" }, model: "default" };
    const config = { configurable: { thread_id: "t /1" }, metadata: { call: 3, replace: "call" }, model: "override" };
    const before = structuredClone({ defaults, config });
    const signal = new AbortController().signal;
    const graph = remoteGraph(client, { entry: "echo", assistant: "p1", config: defaults })
      .withConfig({ metadata: { bound: 2 }, signal });
    expect(await graph.batch(["a", null], config)).toEqual(["ok", "ok"]);
    expect(wire(calls)).toEqual(["a", null].map((input) => ["POST", "/studio/v1/threads/t%20%2F1/runs", {
      input, entry: "echo", preset: { id: "p1" }, model: "override", metadata: { base: 1, bound: 2, call: 3, replace: "call" }
    }]));
    for (const call of calls) {
      joinsCaller(call.init?.signal, signal);
      expect(call.init?.credentials).toBe("omit");
      expect(call.init?.redirect).toBe("manual");
      expect(new Headers(call.init?.headers).get("authorization")).toBe("Bearer test-token");
      expect(new Headers(call.init?.headers).get("idempotency-key")).toBeNull();
    }
    expect({ defaults, config }).toEqual(before);
  });

  it("pairs per-input configs in order, inheriting defaults where omitted", async () => {
    const { client, calls } = recorder(() => json(run("r1", false)));
    const graph = remoteGraph(client, { config: { configurable: { thread_id: "base" }, metadata: { base: true } } });
    const configs: RemoteGraphConfig[] = [{ configurable: { thread_id: "t/1" }, metadata: { item: 1 } }, {}];
    const before = structuredClone(configs);
    expect(await graph.batch([0, { text: "two" }], configs)).toEqual([false, false]);
    expect(wire(calls)).toEqual([
      ["POST", "/studio/v1/threads/t%2F1/runs", { input: 0, metadata: { base: true, item: 1 } }],
      ["POST", "/studio/v1/threads/base/runs", { input: { text: "two" }, metadata: { base: true } }]
    ]);
    expect(configs).toEqual(before);
  });

  it.each([undefined, {}, []] as Array<RemoteGraphConfig | RemoteGraphConfig[] | undefined>)(
    "empty inputs with config %j return an empty result without requests", async (config) => {
      const { client, calls } = recorder(() => json(run("unused", null)));
      expect(await remoteGraph(client).batch([], config)).toEqual([]);
      expect(calls).toHaveLength(0);
    }
  );

  it.each([false, true])("mismatched configs are invalid_request before any request (returnExceptions=%s)", async (returnExceptions) => {
    const { client, calls } = recorder(() => json(run("unused", null)));
    // Even the assistant lookup must not start; an empty input list still requires equal config length.
    const graph = remoteGraph(client, { assistant: "p1" });
    for (const [inputs, config] of [[[1, 2], [{}]], [[1], [{}, {}]], [[], [{}]]] as [JsonValue[], RemoteGraphConfig[]][]) {
      const result = graph.batch(inputs, config, { returnExceptions });
      await expect(result).rejects.toBeInstanceOf(RemoteAgentError);
      await expect(result).rejects.toMatchObject({ status: null, code: "invalid_request" });
    }
    expect(calls).toHaveLength(0);
  });

  it.each([undefined, { returnExceptions: false as const }])("stops at the first refusal with options %j, without retries", async (options) => {
    let posts = 0;
    const { client, calls } = recorder(() => ++posts === 1 ? json(run("r1", "first")) : json({ error }, 409));
    const result = remoteGraph(client).batch(["first", "refused", "never"], undefined, options);
    await expect(result).rejects.toBeInstanceOf(RemoteAgentError);
    await expect(result).rejects.toMatchObject({ status: 409, code: error.code, details: error.details });
    expect(wire(calls)).toEqual([
      ["POST", "/studio/v1/runs", { input: "first" }], ["POST", "/studio/v1/runs", { input: "refused" }]
    ]);
  });

  it("returns refusals in their slots and continues without retries when returnExceptions is true", async () => {
    let posts = 0;
    const { client, calls } = recorder(() => {
      posts += 1;
      if (posts === 2) return json({ error }, 409);
      if (posts === 3) return json(run("r3", null, "failed"));
      return json(run(`r${posts}`, posts));
    });
    const results = await remoteGraph(client).batch([1, 2, 3, 4], undefined, { returnExceptions: true });
    expect(results).toHaveLength(4);
    expect(results[0]).toBe(1);
    expect(results[1]).toBeInstanceOf(RemoteAgentError);
    expect(results[1]).toMatchObject({ status: 409, code: error.code, details: error.details });
    expect(results[2]).toBeInstanceOf(RemoteAgentError);
    expect(results[2]).toMatchObject({ status: null, code: "run_not_succeeded", details: { runId: "r3", status: "failed" } });
    expect(results[3]).toBe(4);
    expect(calls.map((call) => call.body)).toEqual([1, 2, 3, 4].map((input) => ({ input })));
  });

  it("keeps waiting interrupts as results rather than errors", async () => {
    const approvals = [{ id: "approval1", nodeId: "review", input: { plan: "a" } }];
    const { client, calls } = recorder((call) => call.path.startsWith("/studio/v1/interrupts") ? json({ interrupts: [] })
      : json({ ...run("r1", null, "waiting"), approvals }));
    const items = [{ id: "approval1", value: { plan: "a" } }];
    expect(await remoteGraph(client).batch([null, false])).toEqual([
      { __interrupt__: items, runId: "r1" }, { __interrupt__: items, runId: "r1" }
    ]);
    expect(calls.filter((call) => !call.path.startsWith("/studio/v1/interrupts"))).toHaveLength(2);
  });

  it("exposes result types for default, false, true and dynamic exception options", async () => {
    const { client } = recorder(() => json(run("r1", null)));
    const graph = remoteGraph(client);
    type Output = JsonValue | RemoteGraphInterrupt;
    expectTypeOf(await graph.batch([])).toEqualTypeOf<Output[]>();
    expectTypeOf(await graph.batch([], undefined, { returnExceptions: false })).toEqualTypeOf<Output[]>();
    expectTypeOf(await graph.batch([], undefined, { returnExceptions: true })).toEqualTypeOf<(Output | RemoteAgentError)[]>();
    const options: { returnExceptions?: boolean } = {};
    expectTypeOf(await graph.batch([], undefined, options)).toEqualTypeOf<(Output | RemoteAgentError)[]>();
  });
});
