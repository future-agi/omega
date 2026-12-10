// Deterministic fake-fetch contracts; no server or provider runs.
import { runInNewContext } from "node:vm";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteRun, RemoteRunOptions, RemoteRunRequest, RemoteRuns } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const ANSWER = [
  { id: "z-first", status: "queued", threadId: null, output: null },
  { id: "a-second", status: "running", threadId: null, output: { untouched: true } }
];
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

function setup(answer: () => Response | Promise<Response> = () => json({ runs: ANSWER })) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    calls.push({ url, init });
    return answer();
  } });
  return { client, calls };
}

async function refusal(promise: Promise<unknown>, status: number | null, code: string) {
  await expect(promise).rejects.toBeInstanceOf(RemoteAgentError);
  await expect(promise).rejects.toMatchObject({ status, code });
}

const invalidBatches: Array<[string, unknown]> = [
  ["undefined", undefined], ["null", null], ["object", {}], ["array-like object", { 0: { input: "one" }, length: 1 }],
  ["string", "runs"], ["number", 1], ["boolean", true],
  ["empty array", []], ["101 items", Array.from({ length: 101 }, () => ({ input: "too many" }))],
  ["sparse array", new Array(1)], ["null item", [null]], ["undefined item", [undefined]],
  ["array item", [[]]], ["string item", ["input"]], ["number item", [1]], ["boolean item", [false]],
  ["function item", [() => ({ input: "one" })]], ["Date item", [new Date(0)]],
  ["class instance", [new (class Run { input = "one"; })()]],
  ["custom prototype", [Object.assign(Object.create({ inherited: true }) as object, { input: "one" })]],
  ["null-rooted custom prototype", [Object.assign(Object.create(Object.create(null)) as object, { input: "one" })]],
  ["custom prototype copying Object as its constructor", [Object.assign(Object.create(Object.assign(Object.create(null) as object, { constructor: Object })) as object, { input: "one" })]],
  ["cross-realm class instance", [runInNewContext('new (class Run { input = "one"; })()')]],
  ["thread id", [{ input: "one", threadId: "thread-1" }]],
  ["null thread id", [{ input: "one", threadId: null }]],
  ["empty thread id", [{ input: "one", threadId: "" }]],
  ["thread after valid item", [{ input: "one" }, { input: "two", threadId: "thread-2" }]]
];

describe("runs.createBatch", () => {
  it("reuses the create request type and returns a mutable array of run views", () => {
    expectTypeOf<Parameters<RemoteRuns["createBatch"]>[0]>().toEqualTypeOf<readonly RemoteRunRequest[]>();
    expectTypeOf<Parameters<RemoteRuns["createBatch"]>[1]>().toEqualTypeOf<Pick<RemoteRunOptions, "idempotencyKey" | "signal"> | undefined>();
    expectTypeOf<ReturnType<RemoteRuns["createBatch"]>>().toEqualTypeOf<Promise<RemoteRun[]>>();
    expect(setup().client.runs.createBatch).toBeTypeOf("function");
  });

  it("posts one runs envelope with the batch key and signal, preserving response order", async () => {
    const { client, calls } = setup();
    const controller = new AbortController();
    const runs = Object.freeze([
      Object.freeze({ input: { question: "one" }, entry: "support", preset: { id: "p1", version: 2 }, model: "model-1", metadata: { source: "batch" }, multitaskStrategy: "enqueue" as const }),
      Object.freeze({ input: ["two"], onDisconnect: "continue" as const, afterSeconds: 2, webhook: "https://hooks.example/run" })
    ]);
    const options = Object.freeze({ idempotencyKey: "batch-key", signal: controller.signal });
    expect(await client.runs.createBatch(runs, options)).toEqual(ANSWER);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(`${BASE}/studio/v1/runs/batch`);
    expect(call.init?.method).toBe("POST");
    expect(JSON.parse(call.init?.body as string)).toEqual({ runs });
    expect(Object.fromEntries(new Headers(call.init?.headers))).toEqual({
      accept: "application/json", authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "idempotency-key": "batch-key"
    });
    expect(call.init?.signal).toBe(controller.signal);
    expect(call.init?.credentials).toBe("omit");
    expect(call.init?.redirect).toBe("manual");
  });

  it.each([1, 100])("accepts the %i-item boundary without options or a Prefer header", async (size) => {
    const answer = Array.from({ length: size }, (_, index) => ({ ...ANSWER[0], id: `r-${index}` }));
    const { client, calls } = setup(() => json({ runs: answer }));
    const runs = Array.from({ length: size }, (_, input) => ({ input }));
    expect(await client.runs.createBatch(runs)).toEqual(answer);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ runs });
    expect(Object.fromEntries(new Headers(calls[0]!.init?.headers))).toEqual({
      accept: "application/json", authorization: `Bearer ${TOKEN}`, "content-type": "application/json"
    });
    expect(calls[0]!.init?.signal).toBeUndefined();
  });

  it("accepts plain and null-prototype objects, leaving input validation to the server", async () => {
    const { client, calls } = setup();
    const runs = [{}, Object.assign(Object.create(null) as object, { input: "null prototype" }), { input: null, threadId: undefined }];
    await client.runs.createBatch(runs as RemoteRunRequest[]);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ runs: [{}, { input: "null prototype" }, { input: null }] });
  });

  it("ignores inherited batch options and keeps own ones", async () => {
    const { client, calls } = setup();
    const inherited = Object.create({ idempotencyKey: "inherited-key", signal: new AbortController().signal }) as object;
    await client.runs.createBatch([{ input: "one" }], inherited as Parameters<typeof client.runs.createBatch>[1]);
    expect(new Headers(calls[0]!.init?.headers).has("idempotency-key")).toBe(false);
    expect(calls[0]!.init?.signal ?? undefined).toBeUndefined();
  });

  it("accepts plain request objects from another realm", async () => {
    const { client, calls } = setup();
    const runs: RemoteRunRequest[] = runInNewContext('[{ input: "another realm" }]');
    await client.runs.createBatch(runs);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ runs: [{ input: "another realm" }] });
  });

  it("maps breakpoint aliases just like create without changing caller objects", async () => {
    const { client, calls } = setup();
    const request = Object.freeze({ input: "one", interruptBefore: Object.freeze(["review"]), breakpoints: Object.freeze({ after: Object.freeze(["draft"]) }) });
    await client.runs.createBatch(Object.freeze([request]));
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ runs: [{ input: "one", breakpoints: { before: ["review"], after: ["draft"] } }] });
    expect(request.interruptBefore).toEqual(["review"]);
    expect(request.breakpoints).toEqual({ after: ["draft"] });
  });

  it.each(invalidBatches)("rejects %s before any request", async (_label, runs) => {
    const { client, calls } = setup();
    await refusal(client.runs.createBatch(runs as readonly RemoteRunRequest[]), null, "invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("validates all breakpoint aliases before sending a batch", async () => {
    const { client, calls } = setup();
    await refusal(client.runs.createBatch([{ input: "valid" }, { input: "invalid", interruptAfter: [""] }]), null, "invalid_request");
    expect(calls).toHaveLength(0);
  });

  it.each([400, 401, 403, 413, 503])("preserves %i refusal details without retrying", async (status) => {
    const code = status === 400 ? "invalid_request" : `batch_${status}`;
    const details = { path: "$.runs[1].input", reason: "fixture" };
    const { client, calls } = setup(() => json({ error: { code, message: "Batch refused.", details } }, status));
    const promise = client.runs.createBatch([{ input: "one" }, { input: "two" }]);
    await refusal(promise, status, code);
    await expect(promise).rejects.toMatchObject({ details });
    expect(calls).toHaveLength(1);
  });

  it("preserves cancellation reasons from the shared request path", async () => {
    const controller = new AbortController();
    const reason = new Error("stop batch request");
    const { client, calls } = setup(() => { controller.abort(reason); throw reason; });
    await expect(client.runs.createBatch([{ input: "one" }], { signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
  });

  it("does not use inherited response runs", async () => {
    const { client, calls } = setup();
    const parse = vi.spyOn(JSON, "parse").mockReturnValueOnce(Object.create({ runs: ANSWER }));
    try {
      await refusal(client.runs.createBatch([{ input: "one" }]), null, "invalid_response");
    } finally {
      parse.mockRestore();
    }
    expect(calls).toHaveLength(1);
  });

  it.each([null, {}, { runs: null }, { runs: {} }])("rejects a malformed response envelope %j", async (answer) => {
    const { client, calls } = setup(() => json(answer));
    await refusal(client.runs.createBatch([{ input: "one" }]), null, "invalid_response");
    expect(calls).toHaveLength(1);
  });
});
