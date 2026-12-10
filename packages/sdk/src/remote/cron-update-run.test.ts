// Cron updates and immediate runs use the same transport and errors as the other cron methods.
// A fake fetch records the complete request; no server is started.
import { describe, expect, it } from "vitest";
import { connect, isRemoteAgentError, RemoteAgentError } from "./index.js";
import type { RemoteAgentClient, RemoteCron, RemoteCronCreate, RemoteCronOptions, RemoteRun } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";

type Patch = Partial<Pick<RemoteCronCreate, "schedule" | "timezone" | "input" | "metadata">> & { readonly paused?: boolean };

// Declare the expected methods here so these tests compile even before the client implements them.
// The assertion adds no runtime methods: a client without update/run fails when they are called.
function crons(client: RemoteAgentClient) {
  return client.crons as RemoteAgentClient["crons"] & {
    update(cronId: string, patch: Patch, options?: RemoteCronOptions): Promise<RemoteCron>;
    run(cronId: string, options?: { readonly idempotencyKey?: string; readonly signal?: AbortSignal }): Promise<RemoteRun>;
  };
}

interface Call {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

function recorder(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const call: Call = {
      url,
      path: url.startsWith(BASE) ? url.slice(BASE.length) : url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined,
      init
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

const VIEW: RemoteCron = {
  id: "cron_1", schedule: "@daily", timezone: "UTC", entry: "greet", threadId: null, paused: true,
  nextRunAt: null, lastRunAt: null, lastRunId: null, lastSkippedAt: null,
  createdAt: "2026-11-12T10:00:30.000Z", createdBy: "sha256:0123456789ab"
};
const RUN: RemoteRun = {
  id: "run_1", workflowId: "workflow_1", traceId: "trace_1", status: "running",
  createdAt: "2026-11-12T10:01:00.000Z", updatedAt: "2026-11-12T10:01:00.000Z",
  startedAt: "2026-11-12T10:01:00.000Z", endedAt: null, output: null,
  supersteps: 0, steps: [], checkpoints: [], threadId: null, entryId: "greet"
};

describe("crons.update and crons.run: request mapping", () => {
  it("maps the public method names to PATCH cron and POST cron/run, keeping pause and resume", async () => {
    const { calls, fetch } = recorder((call) => call.path.endsWith("/run") ? json(202, RUN) : json(200, VIEW));
    const client = crons(connect(BASE, { token: TOKEN, fetch }));
    const patch = Object.freeze({
      paused: true, schedule: "@daily", timezone: "UTC",
      input: Object.freeze({ name: "Ada" }), metadata: Object.freeze({ source: "manual" })
    });
    expect(await client.update("cron 1/a?#", patch)).toEqual(VIEW);
    const options = Object.freeze({ idempotencyKey: "cron-run-1" });
    expect(await client.run("cron 1/a?#", options)).toEqual(RUN);
    expect(await client.run("cron_1")).toEqual(RUN);
    await client.pause("cron_1");
    await client.resume("cron_1");
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
      ["PATCH", `${BASE}/studio/v1/crons/cron%201%2Fa%3F%23`, patch],
      ["POST", `${BASE}/studio/v1/crons/cron%201%2Fa%3F%23/run`, {}],
      ["POST", `${BASE}/studio/v1/crons/cron_1/run`, {}],
      ["PATCH", `${BASE}/studio/v1/crons/cron_1`, { paused: true }],
      ["PATCH", `${BASE}/studio/v1/crons/cron_1`, { paused: false }]
    ]);
    expect(calls.map((call) => call.headers.get("idempotency-key"))).toEqual([null, "cron-run-1", null, null, null]);
    for (const call of calls) {
      expect(call.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(call.headers.get("accept")).toBe("application/json");
      expect(call.headers.get("content-type")).toBe("application/json");
      expect(call.headers.get("prefer")).toBeNull();
      expect(call.init?.credentials).toBe("omit");
      expect(call.init?.redirect).toBe("manual");
      expect(call.url).not.toContain(TOKEN);
    }
    expect(patch).toEqual({ paused: true, schedule: "@daily", timezone: "UTC", input: { name: "Ada" }, metadata: { source: "manual" } });
    expect(options).toEqual({ idempotencyKey: "cron-run-1" });
  });

  const patches: Patch[] = [
    { paused: false }, { paused: true }, { schedule: "*/5 * * * *" }, { timezone: "Europe/Berlin" },
    { input: null }, { input: false }, { input: 0 }, { input: "" }, { input: [] }, { input: { name: "Ada" } },
    { metadata: {} }, { metadata: { nested: { source: "app" }, labels: ["a"] } }
  ];
  it.each(patches)("sends only the supplied fields: %j", async (patch) => {
    const { calls, fetch } = recorder(() => json(200, VIEW));
    expect(await crons(connect(BASE, { token: TOKEN, fetch })).update("cron_1", patch)).toEqual(VIEW);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual(patch);
  });

  it("reads only own patch fields into a fresh body, including non-enumerable fields", async () => {
    const patch = Object.create({ paused: true, schedule: "@hourly", extra: true, toJSON: () => ({ paused: true }) }) as Patch;
    Object.defineProperty(patch, "input", { value: null });
    Object.freeze(patch);
    const { calls, fetch } = recorder(() => json(200, VIEW));
    await crons(connect(BASE, { token: TOKEN, fetch })).update("cron_1", patch);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ input: null });
    expect(Reflect.ownKeys(patch)).toEqual(["input"]);
  });

  it("accepts null-prototype patch and metadata objects", async () => {
    const metadata = Object.assign(Object.create(null) as Record<string, string>, { source: "app" });
    const patch = Object.assign(Object.create(null) as Patch, { metadata });
    const { calls, fetch } = recorder(() => json(200, VIEW));
    await crons(connect(BASE, { token: TOKEN, fetch })).update("cron_1", patch);
    expect(calls[0]!.body).toEqual({ metadata: { source: "app" } });
  });

  it("reads a supplied field once and does not invoke setters", async () => {
    let reads = 0;
    const patch = Object.defineProperty({}, "paused", {
      enumerable: true,
      get: () => { reads += 1; return false; },
      set: () => { throw new Error("caller patch was mutated"); }
    });
    const { calls, fetch } = recorder(() => json(200, VIEW));
    await crons(connect(BASE, { token: TOKEN, fetch })).update("cron_1", patch);
    expect(reads).toBe(1);
    expect(calls[0]!.body).toEqual({ paused: false });
  });

  it("passes each signal and preserves an aborted caller's reason without retrying", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder((call) => {
      if (call.init?.signal?.aborted === true) throw call.init.signal.reason;
      return call.path.endsWith("/run") ? json(202, RUN) : json(200, VIEW);
    });
    const client = crons(connect(BASE, { token: TOKEN, fetch }));
    const options = { signal: controller.signal };
    await client.update("cron_1", { paused: true }, options);
    await client.run("cron_1", options);
    const reason = new Error("stopped by the caller");
    controller.abort(reason);
    await expect(client.update("cron_1", { paused: false }, options)).rejects.toBe(reason);
    await expect(client.run("cron_1", options)).rejects.toBe(reason);
    expect(calls).toHaveLength(4);
    for (const call of calls) expect(call.init?.signal).toBe(controller.signal);
  });
});

describe("crons.update: local validation", () => {
  const invalidPatches: Array<[string, unknown]> = [
    ["null", null], ["undefined", undefined], ["an array", []], ["a string", "@daily"],
    ["a number", 1], ["a boolean", true], ["a function", () => ({ paused: true })],
    ["an empty object", {}], ["an object with no own fields", Object.create({ paused: true })],
    ["an unknown field", { entry: "other" }], ["an extra field", { paused: true, entry: "other" }],
    ["a snake-case alias", { time_zone: "UTC" }],
    ["an own toJSON", { paused: true, toJSON: () => ({ paused: false }) }],
    ["a non-enumerable extra field", Object.defineProperty({ paused: true }, "extra", { value: true })],
    ["a symbol field", { paused: true, [Symbol("extra")]: true }],
    ["an own prototype field", JSON.parse('{"paused":true,"__proto__":{}}') as unknown],
    ...[undefined, null, "true", 0, {}].map((paused): [string, unknown] => [`paused=${String(paused)}`, { paused }]),
    ...[undefined, null, "", 5, false, []].map((schedule): [string, unknown] => [`schedule=${String(schedule)}`, { schedule }]),
    ...[undefined, null, "", 5, false, []].map((timezone): [string, unknown] => [`timezone=${String(timezone)}`, { timezone }]),
    ...[undefined, null, [], "text", 1, false, new Date(0), new Map(), Object.create({ source: "app" })].map(
      (metadata): [string, unknown] => [`metadata=${String(metadata)}`, { metadata }]
    )
  ];

  it.each(invalidPatches)("refuses %s as invalid_request before any request", async (_label, patch) => {
    const { calls, fetch } = recorder(() => json(200, VIEW));
    const error = await refusal(crons(connect(BASE, { token: TOKEN, fetch })).update("cron_1", patch as Patch));
    expect([error.status, error.code]).toEqual([null, "invalid_request"]);
    expect(isRemoteAgentError(error, "invalid_request")).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("crons.update and crons.run: server refusals", () => {
  const cases: Array<[string, number, Record<string, unknown>, (client: ReturnType<typeof crons>) => Promise<unknown>]> = [
    ["schedule validation", 400, { code: "invalid_cron", message: "Invalid cron schedule.", details: { field: "schedule" } },
      (client) => client.update("cron_1", { schedule: "@yearly" })],
    ["timezone validation", 400, { code: "invalid_cron", message: "Invalid cron timezone.", details: { field: "timezone" } },
      (client) => client.update("cron_1", { timezone: "Not/AZone" })],
    ["a missing cron update", 404, { code: "cron_not_found", message: "No such cron.", details: { cronId: "missing" } },
      (client) => client.update("missing", { paused: false })],
    ["a missing cron run", 404, { code: "cron_not_found", message: "No such cron.", details: { cronId: "missing" } },
      (client) => client.run("missing")],
    ["a forbidden update", 403, { code: "forbidden", message: "Cron updates are not permitted.", details: { action: "update" } },
      (client) => client.update("cron_1", { input: null })],
    ["a forbidden run", 403, { code: "forbidden", message: "Runs are not permitted on this thread.", details: { action: "create" } },
      (client) => client.run("cron_1", { idempotencyKey: "cron-run-1" })],
    ["an unavailable update", 503, { code: "service_unavailable", message: "Try later.", details: { retryable: true } },
      (client) => client.update("cron_1", { metadata: {} })],
    ["an unavailable run", 503, { code: "service_unavailable", message: "Try later.", details: { retryable: true } },
      (client) => client.run("cron_1", { idempotencyKey: "cron-run-1" })]
  ];

  it.each(cases)("preserves status, code and details for %s without retrying", async (_label, status, error, call) => {
    const { calls, fetch } = recorder(() => json(status, { error }));
    const refused = await refusal(call(crons(connect(BASE, { token: TOKEN, fetch }))));
    expect([refused.status, refused.code, refused.details]).toEqual([status, error.code, error.details]);
    expect(refused.message).toContain(String(error.message));
    expect(isRemoteAgentError(refused, String(error.code))).toBe(true);
    expect(calls).toHaveLength(1);
  });

  const operations: Array<[string, (client: ReturnType<typeof crons>) => Promise<unknown>]> = [
    ["update", (client) => client.update("cron_1", { paused: false })],
    ["run", (client) => client.run("cron_1", { idempotencyKey: "cron-run-1" })]
  ];

  it.each(operations)("does not retry %s after a proxy's non-JSON 503", async (_label, call) => {
    const { calls, fetch } = recorder(() => new Response("<html>Service unavailable</html>", { status: 503 }));
    const error = await refusal(call(crons(connect(BASE, { token: TOKEN, fetch }))));
    expect([error.status, error.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(1);
  });

  it.each(operations)("does not retry %s after a network error", async (_label, call) => {
    const { calls, fetch } = recorder(() => { throw new TypeError("fetch failed"); });
    const error = await refusal(call(crons(connect(BASE, { token: TOKEN, fetch }))));
    expect([error.status, error.code]).toEqual([null, "network_error"]);
    expect(calls).toHaveLength(1);
  });

  it.each(operations)("keeps the token out of a %s refusal", async (_label, call) => {
    const token = "synthetic-cron-token";
    const { fetch } = recorder(() => json(400, { error: { code: "invalid_cron", message: `bad ${token}`, details: { echo: token } } }));
    const error = await refusal(call(crons(connect(BASE, { token, fetch }))));
    for (const text of [error.message, JSON.stringify(error), JSON.stringify(error.details)]) expect(text).not.toContain(token);
  });
});
