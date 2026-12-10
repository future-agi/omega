// Deterministic wire fixtures only. No live server or model provider is used.
import { describe, expect, it } from "vitest";
import { asTool, connect, remoteGraph } from "./index.js";
import type { RemoteModelList, RemoteRun, RemoteRunRequest, RemoteThreadCreate, RemoteThreadUpdate } from "../index.js";
import type { RemoteGraphConfig } from "./graph.js";

const BASE = "https://agent.example/team";
const MODEL = "fixture/model-a";
const OTHER = "fixture/model-b";
const selection: NonNullable<RemoteRun["model"]> = { requested: MODEL, effective: MODEL, source: "run" };
const models: RemoteModelList = { models: [
  { id: MODEL, provider: "fixture", displayName: "Model A", available: true },
  { id: OTHER, provider: "fixture", displayName: "Model B", available: false, reason: "no_credentials" }
] };
const run = {
  id: "r1", workflowId: "support", traceId: "trace1", status: "succeeded", output: "done",
  threadId: null, entryId: "support", steps: [], checkpoints: [], model: selection
};
interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly headers: Headers;
}
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
function recorder(answer?: (call: Call) => Response) {
  const calls: Call[] = [];
  const client = connect(BASE, { token: "test-token", fetch: async (url, init) => {
    const call: Call = {
      method: init?.method ?? "GET", path: url.slice(BASE.length), headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined
    };
    calls.push(call);
    if (answer !== undefined) return answer(call);
    if (call.method === "GET" && call.path.includes("/stream")) {
      return new Response('event: studio.end\ndata: {"status":"succeeded"}\n\n', {
        headers: { "content-type": "text/event-stream" }
      });
    }
    if (call.path.startsWith("/studio/v1/presets/")) return json({ id: "p1", entryId: "support" });
    return json(run);
  } });
  return { client, calls };
}
async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const part of stream) void part;
}

// These assertions fail by test name on BASE (the existing barrel still loads).
// Raw request passthrough and omission/error cases are compatibility controls;
// their runtime behavior already works on BASE, but their new DTO fields do not.
describe("remote model selection", () => {
  it("run create, wait and stream carry a supplied model and omit an unset model", async () => {
    const { client, calls } = recorder();
    const chosen: RemoteRunRequest = { input: "hello", model: MODEL };
    for (const options of [{}, { threadId: "t 1" }]) {
      for (const request of [chosen, { input: "hello" }]) {
        expect((await client.runs.create(request, options)).model).toEqual(selection);
        expect((await client.runs.wait(request, options)).model).toEqual(selection);
        const stream = await client.runs.stream(request, options);
        expect(stream.run.model).toEqual(selection);
        await drain(stream);
      }
    }
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map(({ path, body }) => [path, body])).toEqual([
      ...Array.from({ length: 3 }, () => ["/studio/v1/runs", { input: "hello", model: MODEL }]),
      ...Array.from({ length: 3 }, () => ["/studio/v1/runs", { input: "hello" }]),
      ...Array.from({ length: 3 }, () => ["/studio/v1/threads/t%201/runs", { input: "hello", model: MODEL }]),
      ...Array.from({ length: 3 }, () => ["/studio/v1/threads/t%201/runs", { input: "hello" }])
    ]);
  });

  it("thread create and update forward a model, preserve null clears and omit unset models", async () => {
    const { client, calls } = recorder(() => json({ id: "t1" }));
    const create: RemoteThreadCreate = { entryId: "support", model: MODEL };
    const update: RemoteThreadUpdate = { model: OTHER };
    await client.threads.create(create);
    await client.threads.create({ model: null });
    await client.threads.create();
    await client.threads.update("t 1", update);
    await client.threads.update("t 1", { model: null });
    await client.threads.update("t 1", { name: "renamed" });
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/studio/v1/threads", { entryId: "support", model: MODEL }],
      ["POST", "/studio/v1/threads", { model: null }],
      ["POST", "/studio/v1/threads", {}],
      ["PATCH", "/studio/v1/threads/t%201", { model: OTHER }],
      ["PATCH", "/studio/v1/threads/t%201", { model: null }],
      ["PATCH", "/studio/v1/threads/t%201", { name: "renamed" }]
    ]);
  });

  it("graph invoke forwards default, withConfig and per-call models without mutating defaults", async () => {
    const { client, calls } = recorder();
    const config: RemoteGraphConfig = { model: MODEL, metadata: { origin: "graph" } };
    const graph = remoteGraph(client, { assistant: "p1", config });
    const derived = graph.withConfig({ model: OTHER, configurable: { thread_id: "t 1" } });
    expect(await derived.invoke("inherited")).toBe("done");
    await derived.invoke("overridden", { model: "fixture/model-c" });
    await graph.invoke("original");
    await remoteGraph(client).invoke("unset");
    expect(calls.filter((call) => call.method === "POST").map(({ path, body }) => [path, body])).toEqual([
      ["/studio/v1/threads/t%201/runs", {
        input: "inherited", entry: "support", preset: { id: "p1" }, metadata: { origin: "graph" }, model: OTHER
      }],
      ["/studio/v1/threads/t%201/runs", {
        input: "overridden", entry: "support", preset: { id: "p1" }, metadata: { origin: "graph" }, model: "fixture/model-c"
      }],
      ["/studio/v1/runs", {
        input: "original", entry: "support", preset: { id: "p1" }, metadata: { origin: "graph" }, model: MODEL
      }],
      ["/studio/v1/runs", { input: "unset" }]
    ]);
    expect(config).toEqual({ model: MODEL, metadata: { origin: "graph" } });
  });

  it("graph stream forwards inherited and per-call models and omits an unset model", async () => {
    const { client, calls } = recorder();
    const graph = remoteGraph(client, { config: { model: MODEL } });
    await drain(graph.stream("inherited"));
    await drain(graph.withConfig({ model: OTHER }).stream("derived"));
    await drain(graph.stream("override", { model: OTHER, configurable: { thread_id: "t1" } }));
    await drain(remoteGraph(client).stream("unset"));
    expect(calls.filter((call) => call.method === "POST").map(({ path, body }) => [path, body])).toEqual([
      ["/studio/v1/runs", { input: "inherited", model: MODEL }],
      ["/studio/v1/runs", { input: "derived", model: OTHER }],
      ["/studio/v1/threads/t1/runs", { input: "override", model: OTHER }],
      ["/studio/v1/runs", { input: "unset" }]
    ]);
  });

  it("asTool forwards its model on every run and omits an unset model", async () => {
    const { client, calls } = recorder();
    const tool = asTool(client, {
      name: "support", description: "Answers support questions.", assistant: "p1", threadId: "t1", model: MODEL
    });
    expect(await tool.execute({ input: "first" }, {} as never)).toBe("done");
    await tool.execute({ input: "second" }, {} as never);
    await asTool(client, { name: "default", description: "Default agent." }).execute({ input: "unset" }, {} as never);
    expect(calls.filter((call) => call.method === "POST").map(({ path, body }) => [path, body])).toEqual([
      ["/studio/v1/threads/t1/runs", { input: "first", entry: "support", preset: { id: "p1" }, model: MODEL }],
      ["/studio/v1/threads/t1/runs", { input: "second", entry: "support", preset: { id: "p1" }, model: MODEL }],
      ["/studio/v1/runs", { input: "unset" }]
    ]);
  });

  it("listModels reads the typed list without an entry filter", async () => {
    const { client, calls } = recorder(() => json(models));
    expect(client.listModels, "the remote client must expose listModels").toBeTypeOf("function");
    const result: RemoteModelList = await client.listModels();
    expect(result).toEqual(models);
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", "/studio/v1/models", undefined]
    ]);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer test-token");
  });

  it("listModels encodes an entryId filter without changing the typed list", async () => {
    const { client, calls } = recorder(() => json(models));
    expect(client.listModels, "the remote client must expose listModels").toBeTypeOf("function");
    const result: RemoteModelList = await client.listModels("support bot/a?b&c");
    expect(result).toEqual(models);
    expect(calls.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["GET", "/studio/v1/models?entryId=support+bot%2Fa%3Fb%26c", undefined]
    ]);
  });

  it.each([
    [400, "model_unknown"], [422, "model_unavailable"]
  ] as const)("preserves %s %s model selection errors", async (status, code) => {
    const details = { field: "model", model: MODEL };
    const { client } = recorder(() => json({ error: { code, message: "Model cannot be selected.", details } }, status));
    await expect(client.runs.create({ input: "hello", model: MODEL })).rejects.toMatchObject({ status, code, details });
    await expect(remoteGraph(client).invoke("hello", { model: MODEL })).rejects.toMatchObject({ status, code, details });
    const tool = asTool(client, { name: "support", description: "Support.", model: MODEL });
    await expect(tool.execute({ input: "hello" }, {} as never)).rejects.toMatchObject({ status, code, details });
  });
});
