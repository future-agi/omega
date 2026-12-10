// Constructor compatibility: a deterministic fetch records the existing /studio/v1 requests. The constructor's
// request settings (defaultHeaders, timeoutMs, onRequest, callerOptions.fetch) are covered in client-options.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as remote from "./index.js";
import type { RemoteAgentClient } from "./types.js";

const BASE = "https://agent.example/team";
const TOKEN = "constructor-test-token";
const ANSWER = { id: "fixture", status: "succeeded" };

type ConstructorOptions = {
  apiUrl: string;
  apiKey?: string;
  defaultHeaders?: Record<string, string>;
  timeoutMs?: number;
};
type ClientConstructor = new (options: ConstructorOptions) => RemoteAgentClient;

// Namespace lookup keeps the missing feature a runtime assertion failure, not a missing-import or
// TypeScript collection failure. The constructor's public types can be checked once it is implemented.
function clientConstructor(): ClientConstructor {
  const exported: unknown = (remote as unknown as Record<string, unknown>)["Client"];
  expect(exported, "the remote entry point must export Client").toBeTypeOf("function");
  return exported as ClientConstructor;
}

interface Call {
  readonly url: string;
  readonly method: string;
  readonly body: RequestInit["body"];
  readonly headers: Record<string, string>;
  readonly credentials: RequestInit["credentials"];
  readonly redirect: RequestInit["redirect"];
  readonly signal: RequestInit["signal"];
}

function recorder(status = 200, answer: unknown = ANSWER) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body,
      headers: Object.fromEntries(new Headers(init?.headers)),
      credentials: init?.credentials,
      redirect: init?.redirect,
      signal: init?.signal
    });
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return { calls, fetch };
}

afterEach(() => vi.unstubAllGlobals());

describe("LangGraph-style Client constructor", () => {
  it("exports the same constructible Client from the root and remote entry points", async () => {
    const Client = clientConstructor();
    const root = await import("../index.js");
    expect((root as unknown as Record<string, unknown>)["Client"]).toBe(Client);
    const { fetch } = recorder();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN });
    expect(client).toBeInstanceOf(Client);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exposes every connect resource and top-level operation without making a request", () => {
    const { fetch } = recorder();
    const Client = clientConstructor();
    const client = new Client({ apiUrl: `${BASE}///`, apiKey: TOKEN });
    const connected = remote.connect(`${BASE}///`, { token: TOKEN });
    expect(client.url).toBe(BASE);
    for (const name of ["assistants", "threads", "runs", "crons", "store", "interrupts", "evaluators"] as const) {
      expect(client[name], name).toBeDefined();
      expect(Object.keys(client[name]).sort(), name).toEqual(Object.keys(connected[name]).sort());
      for (const method of Object.keys(connected[name])) {
        const member = (client[name] as unknown as Record<string, unknown>)[method];
        // A nested namespace (threads.chat) holds the functions.
        const leaves = typeof member === "object" && member !== null ? Object.entries(member) : [[method, member] as const];
        for (const [leaf, fn] of leaves) expect(fn, `${name}.${method}.${leaf}`).toBeTypeOf("function");
      }
    }
    for (const name of ["info", "entries", "graph", "schemas", "listModels", "request"] as const) {
      expect(client[name], name).toBeTypeOf("function");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  const operations: Array<{
    name: string;
    invoke: (client: RemoteAgentClient) => Promise<unknown>;
    method: string;
    path: string;
    body?: unknown;
  }> = [
    { name: "info", invoke: (client) => client.info(), method: "GET", path: "/studio/v1/info" },
    { name: "entries", invoke: (client) => client.entries(), method: "GET", path: "/studio/v1/entries" },
    { name: "graph", invoke: (client) => client.graph("entry /1", { xray: 2 }), method: "GET", path: "/studio/v1/entries/entry%20%2F1/graph?xray=2" },
    { name: "schemas", invoke: (client) => client.schemas("entry /1"), method: "GET", path: "/studio/v1/entries/entry%20%2F1/schemas" },
    { name: "listModels", invoke: (client) => client.listModels("support"), method: "GET", path: "/studio/v1/models?entryId=support" },
    {
      name: "assistants", invoke: (client) => client.assistants.update("as /1", { config: { metadata: { team: "a" } } }),
      method: "POST", path: "/studio/v1/presets/as%20%2F1/versions", body: { config: { metadata: { team: "a" } } }
    },
    {
      name: "threads", invoke: (client) => client.threads.create({ name: "Ada" }, { idempotencyKey: "thread-once" }),
      method: "POST", path: "/studio/v1/threads", body: { name: "Ada" }
    },
    {
      name: "runs", invoke: (client) => client.runs.create({ input: { question: "hello" }, interruptBefore: ["review"] }, { threadId: "t /1", idempotencyKey: "run-once" }),
      method: "POST", path: "/studio/v1/threads/t%20%2F1/runs", body: { input: { question: "hello" }, breakpoints: { before: ["review"] } }
    },
    {
      name: "crons", invoke: (client) => client.crons.create({ schedule: "@daily", input: "hello" }),
      method: "POST", path: "/studio/v1/crons", body: { schedule: "@daily", input: "hello" }
    },
    {
      name: "store", invoke: (client) => client.store.putItem(["users", "ada"], "profile", { active: true }),
      method: "PUT", path: "/studio/v1/store/items", body: { namespace: ["users", "ada"], key: "profile", value: { active: true } }
    },
    { name: "interrupts", invoke: (client) => client.interrupts.get("i /1"), method: "GET", path: "/studio/v1/interrupts/i%20%2F1" },
    { name: "evaluators", invoke: (client) => client.evaluators.get("quality /1"), method: "GET", path: "/studio/v1/evaluators/quality%20%2F1" },
    {
      name: "request", invoke: (client) => client.request("PATCH", "/studio/v1/custom", { body: { enabled: false }, headers: { "x-request": "custom" } }),
      method: "PATCH", path: "/studio/v1/custom", body: { enabled: false }
    }
  ];

  it.each(operations)("$name sends the same URL, method, body and headers as connect", async ({ invoke, method, path, body }) => {
    const { calls } = recorder();
    const Client = clientConstructor();
    const client = new Client({ apiUrl: `${BASE}/`, apiKey: TOKEN });
    const connected = remote.connect(`${BASE}/`, { token: TOKEN });
    expect(await invoke(client)).toEqual(ANSWER);
    expect(await invoke(connected)).toEqual(ANSWER);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0]).toMatchObject({
      url: `${BASE}${path}`, method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${TOKEN}`, accept: "application/json" },
      credentials: "omit", redirect: "manual"
    });
    expect(calls[0]!.url).not.toContain(TOKEN);
  });

  it("maps defaultHeaders and timeoutMs onto every request, under the call's own headers and signal", async () => {
    const { calls } = recorder();
    const Client = clientConstructor();
    const options: ConstructorOptions = {
      apiUrl: BASE, apiKey: TOKEN,
      defaultHeaders: { "x-team-default": "blue", "x-custom": "default-value" },
      timeoutMs: 60_000
    };
    const client = new Client(options);
    const connected = remote.connect(BASE, { token: TOKEN, defaultHeaders: options.defaultHeaders, timeoutMs: 60_000 } as never);
    const controller = new AbortController();
    const request = {
      body: { question: "hello" },
      headers: { "x-custom": "request-value", authorization: `Bearer ${TOKEN}` },
      signal: controller.signal
    };
    await client.request("POST", "/studio/v1/custom", request);
    await connected.request("POST", "/studio/v1/custom", request);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers).toEqual(calls[1]!.headers);
    expect(calls[0]!.headers).toEqual({
      accept: "application/json", "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`, "x-custom": "request-value", "x-team-default": "blue"
    });
    // The timeout and the caller's signal are combined: the request's signal follows the caller's abort.
    const sent = calls[0]!.signal!;
    expect(sent).not.toBe(controller.signal);
    expect(sent.aborted).toBe(false);
    controller.abort();
    expect(sent.aborted).toBe(true);
    expect(options.defaultHeaders).toEqual({ "x-team-default": "blue", "x-custom": "default-value" });
  });

  it.each(["", "   ", null, 123, false, {}, []])("refuses invalid apiUrl %j with invalid_request before any request", (apiUrl) => {
    const { fetch } = recorder();
    const Client = clientConstructor();
    let caught: unknown;
    try { new Client({ apiUrl, apiKey: TOKEN } as ConstructorOptions); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(remote.RemoteAgentError);
    expect(caught).toMatchObject({ status: null, code: "invalid_request" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retains connect's token validation when apiKey is omitted", () => {
    const { fetch } = recorder();
    const Client = clientConstructor();
    expect(() => new Client({ apiUrl: BASE })).toThrowError(expect.objectContaining({ code: "invalid_token" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not read an inherited apiKey", () => {
    const { fetch } = recorder();
    const Client = clientConstructor();
    const inherited = vi.fn(() => TOKEN);
    const options = Object.assign(Object.create(Object.defineProperty({}, "apiKey", { get: inherited })), { apiUrl: BASE });
    expect(() => new Client(options)).toThrowError(expect.objectContaining({ code: "invalid_token" }));
    expect(inherited).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("preserves connect's server refusal without retries", async () => {
    const error = { code: "not_found", message: "No such assistant", details: { id: "missing" } };
    const { calls } = recorder(404, { error });
    const Client = clientConstructor();
    const client = new Client({ apiUrl: BASE, apiKey: TOKEN });
    const connected = remote.connect(BASE, { token: TOKEN });
    for (const candidate of [client, connected]) {
      await expect(candidate.assistants.get("missing")).rejects.toMatchObject({
        status: 404, code: "not_found", details: { id: "missing" }
      });
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
  });
});
