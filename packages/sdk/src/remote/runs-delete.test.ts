// Deterministic fake transport: the delete route is not required on a running server.
import { describe, expect, expectTypeOf, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteAgentClient, RemoteRunDeleted } from "../index.js";

const BASE = "https://agent.example/team";
const TOKEN = "synthetic-delete-token";
const RUN_ID = "run 1/a?b#c%雪";
const PATH = "/studio/v1/runs/run%201%2Fa%3Fb%23c%25%E9%9B%AA";

function fixture(status = 200, body: unknown = { deleted: "server-run-id", extra: { retained: true } }) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    calls.push({ url, ...(init === undefined ? {} : { init }) });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  } });
  return { client, calls, body };
}

async function refusal(operation: () => Promise<unknown>): Promise<RemoteAgentError> {
  try { await operation(); } catch (error) {
    expect(error).toBeInstanceOf(RemoteAgentError);
    return error as RemoteAgentError;
  }
  throw new Error("expected a RemoteAgentError");
}

describe("runs.delete", () => {
  it("deletes one encoded run segment with no body and returns the whole server answer", async () => {
    const { client, calls, body } = fixture();
    expect(await client.runs.delete(RUN_ID)).toEqual(body);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(BASE + PATH);
    expect(calls[0]!.init).toMatchObject({ method: "DELETE", credentials: "omit", redirect: "manual" });
    expect(calls[0]!.init!.body).toBeUndefined();
    expect(calls[0]!.init!.signal).toBeUndefined();
    const headers: Record<string, string> = {};
    new Headers(calls[0]!.init!.headers).forEach((value, name) => { headers[name] = value; });
    expect(headers).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}` });
  });

  it("forwards an own idempotency key and the exact signal in one request", async () => {
    const { client, calls } = fixture();
    const signal = new AbortController().signal;
    await client.runs.delete(RUN_ID, { idempotencyKey: "delete-key-1", signal });
    expect(calls).toHaveLength(1);
    expect(new Headers(calls[0]!.init!.headers).get("idempotency-key")).toBe("delete-key-1");
    expect(calls[0]!.init!.signal).toBe(signal);
  });

  it("ignores inherited options without invoking their getters", async () => {
    const { client, calls } = fixture();
    const options = Object.create({
      get idempotencyKey() { throw new Error("inherited key read"); },
      get signal() { throw new Error("inherited signal read"); }
    }) as NonNullable<Parameters<RemoteAgentClient["runs"]["delete"]>[1]>;
    await client.runs.delete(RUN_ID, options);
    expect(calls).toHaveLength(1);
    expect(new Headers(calls[0]!.init!.headers).has("idempotency-key")).toBe(false);
    expect(calls[0]!.init!.signal).toBeUndefined();
  });

  it.each(["", undefined, null, 0, false, {}, [], new String("run"), "\ud800", ".", ".."])("refuses invalid run id %# before dispatch", async (runId) => {
    const { client, calls } = fixture();
    const error = await refusal(() => client.runs.delete(runId as string));
    expect([error.status, error.code]).toEqual([null, "invalid_request"]);
    expect(calls).toHaveLength(0);
  });

  it.each([null, [], false, { idempotencyKey: 1 }, { signal: "bad" }])("refuses malformed options %# before dispatch", async (options) => {
    const { client, calls } = fixture();
    const error = await refusal(() => client.runs.delete(RUN_ID, options as never));
    expect([error.status, error.code]).toEqual([null, "invalid_request"]);
    expect(calls).toHaveLength(0);
  });

  it("reads (threadId, runId) as LangGraph's form: the run must be on that thread before it is deleted", async () => {
    const { client, calls } = fixture(200, { id: "run-id", threadId: "another-thread" });
    const error = await refusal(() => client.runs.delete("thread-id", "run-id"));
    expect([error.status, error.code]).toEqual([404, "run_not_found"]);
    expect(calls.map((call) => call.init?.method)).toEqual(["GET"]);
  });

  it.each([
    [400, "invalid_request"], [401, "unauthorized"], [403, "forbidden"],
    [404, "not_found"], [409, "run_in_use"], [422, "idempotency_conflict"]
  ] as const)("preserves server %s status, code and details without retry", async (status, code) => {
    const details = { runId: RUN_ID, reason: { retained: true }, related: ["other-run"] };
    const { client, calls } = fixture(status, { error: { code, message: "Cannot delete this run.", details } });
    const error = await refusal(() => client.runs.delete(RUN_ID, { idempotencyKey: "key" }));
    expect([error.status, error.code, error.details]).toEqual([status, code, details]);
    expect(calls).toHaveLength(1);
  });

  it("does not retry a 503 even with an idempotency key", async () => {
    const { client, calls } = fixture(503, { error: { code: "unavailable", details: { retry: false } } });
    const error = await refusal(() => client.runs.delete(RUN_ID, { idempotencyKey: "key" }));
    expect([error.status, error.code, error.details]).toEqual([503, "unavailable", { retry: false }]);
    expect(calls).toHaveLength(1);
  });

  it("uses the existing token sanitation for server errors", async () => {
    const { client } = fixture(409, { error: { code: "run_in_use", message: `Cannot delete ${TOKEN}`, details: { echo: TOKEN } } });
    const error = await refusal(() => client.runs.delete(RUN_ID));
    expect(error.message).not.toContain(TOKEN);
    expect(JSON.stringify(error)).not.toContain(TOKEN);
  });

  it("exposes delete and its result type through the package root", async () => {
    const sdk = await import("../index.js");
    const client = sdk.connect(BASE, { token: TOKEN });
    expect(client.runs.delete).toBeTypeOf("function");
    expectTypeOf(client.runs.delete).returns.resolves.toEqualTypeOf<RemoteRunDeleted>();
    expectTypeOf<RemoteRunDeleted>().toEqualTypeOf<{ readonly deleted: string }>();
    expectTypeOf<Parameters<RemoteAgentClient["runs"]["delete"]>>().toEqualTypeOf<[
      runId: string, options?: { readonly idempotencyKey?: string; readonly signal?: AbortSignal }
    ]>();
  });
});
