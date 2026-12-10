import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const CREATE = { dataset: "support-questions", entry: "support", preset: { id: "fast", version: 2 }, evaluators: [{ ref: "tone@1" }], name: "Fast preset" };
const EXPERIMENT = { protocol: "studio-experiments/1", id: "exp-1", name: "Fast preset", status: "running", total: 3, done: 0, extra: "kept", results: [] };
const LIST = { protocol: "studio-experiments/1", experiments: [{ id: "exp-1" }] };
const COMPARISON = { protocol: "studio-experiments/1", baselineId: "exp-0", candidateId: "exp-1", verdict: "better", changes: [], rows: [] };
const ID = "exp /?#é";
const ENCODED = "exp%20%2F%3F%23%C3%A9";

interface Options { signal?: AbortSignal | undefined; idempotencyKey?: unknown }
interface Experiments {
  start(body: unknown, options?: Options): Promise<unknown>;
  list(query?: unknown, options?: Options): Promise<unknown>;
  get(id: unknown, options?: Options): Promise<unknown>;
  compare(id: unknown, baseline: unknown, options?: Options): Promise<unknown>;
}

function recorder(value: unknown = EXPERIMENT, status = 200) {
  const calls: { url: string; method: string; headers: Headers; body: unknown; init?: RequestInit }[] = [];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined, ...(init === undefined ? {} : { init }) });
    return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  } });
  return { calls, experiments: (client as unknown as { experiments: Experiments }).experiments };
}

const operations: Array<[string, (resource: Experiments, signal?: AbortSignal) => Promise<unknown>, string, string, unknown, unknown, number]> = [
  ["start", (r, signal) => r.start(CREATE, { signal }), "POST", "", CREATE, EXPERIMENT, 202],
  ["list", (r, signal) => r.list({ dataset: "support-questions", entry: "support" }, { signal }), "GET", "?dataset=support-questions&entry=support", undefined, LIST, 200],
  ["get", (r, signal) => r.get(ID, { signal }), "GET", `/${ENCODED}`, undefined, EXPERIMENT, 200],
  ["compare", (r, signal) => r.compare(ID, "base /?#é", { signal }), "GET", `/${ENCODED}/compare?baseline=base+%2F%3F%23%C3%A9`, undefined, COMPARISON, 200]
];

describe("experiments", () => {
  it.each(operations)("%s sends one exact request and returns the complete JSON", async (_name, operation, method, suffix, body, answer, status) => {
    const { calls, experiments } = recorder(answer, status);
    const signal = new AbortController().signal;
    expect(await operation(experiments, signal)).toEqual(answer);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.url, call.method, call.body]).toEqual([`${BASE}/studio/v1/experiments${suffix}`, method, body]);
    expect(Object.fromEntries(call.headers)).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }) });
    expect(call.init?.signal).toBe(signal);
    expect(call.init?.credentials).toBe("omit");
    expect(call.init?.redirect).toBe("manual");
  });

  it("list sends only the filters it was given, and reads them as own fields", async () => {
    const { calls, experiments } = recorder(LIST);
    await experiments.list();
    await experiments.list({ dataset: "a" });
    await experiments.list({ entry: "b", dataset: undefined, other: "ignored" });
    await experiments.list(Object.create({ dataset: "inherited" }) as Record<string, unknown>);
    expect(calls.map((call) => call.url)).toEqual([
      `${BASE}/studio/v1/experiments`, `${BASE}/studio/v1/experiments?dataset=a`, `${BASE}/studio/v1/experiments?entry=b`, `${BASE}/studio/v1/experiments`
    ]);
  });

  it("start sends the body unchanged and starts nothing else", async () => {
    const { calls, experiments } = recorder(EXPERIMENT, 202);
    const body = { dataset: "d", entry: "e", preset: null };
    await experiments.start(body);
    expect(calls[0]!.body).toEqual({ dataset: "d", entry: "e", preset: null });
    expect(calls[0]!.headers.has("idempotency-key")).toBe(false);
  });

  it("start sends an Idempotency-Key only when one is given, and reads it once as an own field", async () => {
    const { calls, experiments } = recorder(EXPERIMENT, 202);
    await experiments.start(CREATE, { idempotencyKey: "start-1" });
    await experiments.start(CREATE, { idempotencyKey: undefined });
    await experiments.start(CREATE, Object.create({ idempotencyKey: "inherited" }) as Options);
    expect(calls.map((call) => call.headers.get("idempotency-key"))).toEqual(["start-1", null, null]);
    let reads = 0;
    const options = new Proxy({ idempotencyKey: "once" }, { get: (target, key) => { reads += 1; return reads === 1 ? Reflect.get(target, key) : "twice"; } });
    await experiments.start(CREATE, options);
    expect(calls[3]!.headers.get("idempotency-key")).toBe("once");
  });

  it.each([["empty", ""], ["blank", " \t"], ["number", 5], ["null", null], ["object", {}]])("refuses a %s idempotency key before any request", async (_label, key) => {
    const { calls, experiments } = recorder(EXPERIMENT, 202);
    const error = await experiments.start(CREATE, { idempotencyKey: key }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteAgentError);
    expect([(error as RemoteAgentError).code, (error as RemoteAgentError).status]).toEqual(["invalid_request", null]);
    expect(calls).toHaveLength(0);
  });

  it("sends the body it validated: a getter is refused and a toJSON method is not called", async () => {
    const { calls, experiments } = recorder(EXPERIMENT, 202);
    let reads = 0;
    const accessor = { entry: "e", get dataset() { reads += 1; return reads === 1 ? "d" : ""; } };
    const refused = await experiments.start(accessor).then(() => undefined, (caught: unknown) => caught);
    expect((refused as RemoteAgentError).code).toBe("invalid_request");
    expect(reads).toBe(0);
    expect(calls).toHaveLength(0);
    await experiments.start({ dataset: "d", entry: "e", toJSON() { return { dataset: "", entry: "", evil: 1 }; } });
    expect(calls[0]!.body).toEqual({ dataset: "d", entry: "e" });
  });

  it("refuses bad arguments before any request", async () => {
    const { calls, experiments } = recorder();
    const refusals: Array<() => Promise<unknown>> = [
      () => experiments.start(null), () => experiments.start([]), () => experiments.start("exp"),
      () => experiments.start({ entry: "e" }), () => experiments.start({ dataset: "", entry: "e" }), () => experiments.start({ dataset: 1, entry: "e" }),
      () => experiments.start({ dataset: "d" }), () => experiments.start({ dataset: "d", entry: "" }),
      () => experiments.start(Object.create({ dataset: "d", entry: "e" })),
      () => experiments.list(null), () => experiments.list([]), () => experiments.list({ dataset: "" }), () => experiments.list({ entry: 5 }),
      () => experiments.get(""), () => experiments.get(undefined), () => experiments.get(7),
      () => experiments.compare("", "b"), () => experiments.compare("a", ""), () => experiments.compare("a", undefined), () => experiments.compare(null, "b")
    ];
    for (const refusal of refusals) {
      const error = await refusal().then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(RemoteAgentError);
      expect((error as RemoteAgentError).code).toBe("invalid_request");
      expect((error as RemoteAgentError).status).toBeNull();
    }
    expect(calls).toHaveLength(0);
  });

  it("keeps the status and code of a server refusal and does not retry", async () => {
    for (const [status, code] of [[404, "dataset_not_found"], [409, "experiment_conflict"], [422, "invalid_experiment"], [401, "unauthorized"]] as const) {
      for (const [, operation] of operations) {
        const { calls, experiments } = recorder({ error: { code, message: "Server refusal" } }, status);
        const error = await operation(experiments).then(() => undefined, (caught: unknown) => caught);
        expect(error).toBeInstanceOf(RemoteAgentError);
        expect([(error as RemoteAgentError).status, (error as RemoteAgentError).code]).toEqual([status, code]);
        expect(calls).toHaveLength(1);
      }
    }
  });

  it("is on the LangGraph-style Client too", async () => {
    const { Client } = await import("./client.js");
    const calls: string[] = [];
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN }) as unknown as { experiments: unknown };
    expect(typeof (client.experiments as Experiments).get).toBe("function");
    expect(calls).toHaveLength(0);
  });
});
