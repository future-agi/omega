// Transport contracts for scoring stored runs: no server or evaluator executes here.
import { describe, expect, it } from "vitest";
import { connect } from "./client.js";
import { RemoteAgentError } from "./errors.js";
import type { RemoteFetch } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const RUN_ID = "run /café?#%";
const PATH = "/studio/v1/runs/run%20%2Fcaf%C3%A9%3F%23%25/evaluations";
// Deliberately opaque nested fixtures: this suite tests transport, not evaluator-schema validation.
const REQUEST = { evaluators: [{ fixture: { text: "café", values: [0, false, null] } }] };
const EVALUATION = {
  protocol: "fixture/run-evaluations", id: "evaluation-2", runId: RUN_ID,
  evaluators: [{ fixture: { version: 2 } }], score: 0, passed: false,
  judges: [{ fixture: { score: 0, passed: false } }], createdAt: "2026-11-15T10:00:00.000Z"
};
const HISTORY = {
  protocol: EVALUATION.protocol,
  evaluations: [EVALUATION, { ...EVALUATION, id: "evaluation-1" }]
};

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

function recorder(answer: () => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: RemoteFetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined, init });
    return answer();
  };
  return { calls, fetch };
}

// A structural view lets these tests compile against the previous client and fail on the missing methods at runtime.
interface EvaluationMethods {
  evaluate(runId: string, request: object, options?: { signal?: AbortSignal }): Promise<unknown>;
  evaluations(runId: string, options?: { signal?: AbortSignal }): Promise<unknown>;
}
const runs = (fetch: RemoteFetch): EvaluationMethods => connect(BASE, { token: TOKEN, fetch }).runs as unknown as EvaluationMethods;
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), {
  status, headers: { "content-type": "application/json" }
});

async function refusal(operation: () => Promise<unknown>): Promise<RemoteAgentError> {
  try { await operation(); } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("Expected a RemoteAgentError");
}

function expectRequest(call: Call, method: string, body: unknown): void {
  expect([call.url, call.method, call.body]).toEqual([BASE + PATH, method, body]);
  expect(Object.fromEntries(call.headers)).toEqual({
    accept: "application/json", authorization: `Bearer ${TOKEN}`,
    ...(method === "POST" ? { "content-type": "application/json" } : {})
  });
  expect(call.init?.credentials).toBe("omit");
  expect(call.init?.redirect).toBe("manual");
}

const operations: Array<[string, (resource: EvaluationMethods) => Promise<unknown>]> = [
  ["evaluate", (resource) => resource.evaluate(RUN_ID, REQUEST)],
  ["evaluations", (resource) => resource.evaluations(RUN_ID)]
];

describe("stored run evaluations", () => {
  it("posts the unchanged body once and returns the complete 201 evaluation", async () => {
    const { calls, fetch } = recorder(() => json(201, EVALUATION));
    const body = structuredClone(REQUEST);
    expect(await runs(fetch).evaluate(RUN_ID, body)).toEqual(EVALUATION);
    expect(body).toEqual(REQUEST);
    expect(calls).toHaveLength(1);
    expectRequest(calls[0]!, "POST", REQUEST);
  });

  it("reads the list once, preserving the envelope, newest-first order and insertion-order ties", async () => {
    const { calls, fetch } = recorder(() => json(200, HISTORY));
    expect(await runs(fetch).evaluations(RUN_ID)).toEqual(HISTORY);
    expect(calls).toHaveLength(1);
    expectRequest(calls[0]!, "GET", undefined);
  });

  it("returns an empty history without creating an evaluation", async () => {
    const empty = { protocol: EVALUATION.protocol, evaluations: [] };
    const { calls, fetch } = recorder(() => json(200, empty));
    expect(await runs(fetch).evaluations(RUN_ID)).toEqual(empty);
    expect(calls).toHaveLength(1);
    expectRequest(calls[0]!, "GET", undefined);
  });

  it("forwards each request's abort signal without adding a query or headers", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder(() => json(201, EVALUATION));
    const resource = runs(fetch);
    await resource.evaluate(RUN_ID, REQUEST, { signal: controller.signal });
    await resource.evaluations(RUN_ID, { signal: controller.signal });
    expect(calls).toHaveLength(2);
    expectRequest(calls[0]!, "POST", REQUEST);
    expectRequest(calls[1]!, "GET", undefined);
    for (const call of calls) expect(call.init?.signal).toBe(controller.signal);
  });

  it("leaves object-field validation to the server rather than filling defaults or renaming fields", async () => {
    const { calls, fetch } = recorder(() => json(201, EVALUATION));
    const resource = runs(fetch);
    for (const body of [{}, { evaluators: [] }, { evaluators: REQUEST.evaluators, run_id: "unchanged" }]) {
      await resource.evaluate(RUN_ID, body);
      expectRequest(calls[calls.length - 1]!, "POST", body);
    }
    expect(calls).toHaveLength(3);
  });

  it("refuses empty or non-string run ids before either operation dispatches", async () => {
    const { calls, fetch } = recorder(() => json(201, EVALUATION));
    const resource = runs(fetch);
    for (const id of ["", null, undefined, 0, false, [], {}]) {
      for (const operation of [() => resource.evaluate(id as string, REQUEST), () => resource.evaluations(id as string)]) {
        const error = await refusal(operation);
        expect([error.status, error.code]).toEqual([null, "invalid_request"]);
      }
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses non-object requests before dispatch", async () => {
    const { calls, fetch } = recorder(() => json(201, EVALUATION));
    const resource = runs(fetch);
    for (const body of [undefined, null, [], [REQUEST], "body", 0, true, () => REQUEST]) {
      const error = await refusal(() => resource.evaluate(RUN_ID, body as unknown as object));
      expect([error.status, error.code]).toEqual([null, "invalid_request"]);
    }
    expect(calls).toHaveLength(0);
  });

  const refusals: Array<[number, string, Record<string, unknown>]> = [
    [400, "invalid_request", { path: "$" }],
    [404, "not_found", { runId: RUN_ID }],
    [409, "run_not_terminal", { status: "running" }],
    [409, "run_not_scorable", { reason: "Stored output unavailable" }],
    [413, "request_too_large", { limit: 1024 }],
    [422, "invalid_experiment", { path: "$.evaluators[0]", reason: "Unknown evaluator" }]
  ];
  it.each(refusals)("preserves POST refusal %s %s and its details without a retry", async (status, code, details) => {
    const { calls, fetch } = recorder(() => json(status, { error: { code, message: "Evaluation refused", details } }));
    const error = await refusal(() => runs(fetch).evaluate(RUN_ID, REQUEST));
    expect([error.status, error.code, error.details]).toEqual([status, code, details]);
    expect(calls).toHaveLength(1);
    expectRequest(calls[0]!, "POST", REQUEST);
  });

  it("preserves a missing run on GET", async () => {
    const details = { runId: RUN_ID };
    const { calls, fetch } = recorder(() => json(404, { error: { code: "not_found", message: "Missing run", details } }));
    const error = await refusal(() => runs(fetch).evaluations(RUN_ID));
    expect([error.status, error.code, error.details]).toEqual([404, "not_found", details]);
    expect(calls).toHaveLength(1);
    expectRequest(calls[0]!, "GET", undefined);
  });

  it.each(operations)("%s does not retry a non-JSON 503", async (_name, operation) => {
    const { calls, fetch } = recorder(() => new Response("Service unavailable", { status: 503 }));
    const error = await refusal(() => operation(runs(fetch)));
    expect([error.status, error.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(1);
  });

  it.each(operations)("%s does not retry an unknown dispatch", async (_name, operation) => {
    const { calls, fetch } = recorder(() => { throw new TypeError("fetch failed"); });
    const error = await refusal(() => operation(runs(fetch)));
    expect([error.status, error.code]).toEqual([null, "network_error"]);
    expect(calls).toHaveLength(1);
  });

  it.each(operations)("%s does not retry a failed response body", async (_name, operation) => {
    const { calls, fetch } = recorder(() => {
      const response = json(200, EVALUATION);
      response.text = async () => { throw new TypeError("body interrupted"); };
      return response;
    });
    const error = await refusal(() => operation(runs(fetch)));
    expect([error.status, error.code]).toEqual([null, "network_error"]);
    expect(calls).toHaveLength(1);
  });
});
