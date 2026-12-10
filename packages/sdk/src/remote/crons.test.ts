// The client's crons (`client.crons`): each method is checked against the `/studio/v1` cron route it stands for
// (method, path, headers and body), and each refusal against the typed error it becomes. No server runs: a fake fetch
// records each request and answers it. A cron create is not idempotent on the server, so nothing here is retried.
import { describe, expect, it } from "vitest";
import { connect, isRemoteAgentError, RemoteAgentError, type RemoteAgentClient } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";

interface Call {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

/** A fetch that records every request and answers it with `answer`. */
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

/** A cron as the server shows it: no input and no token, only a short digest of the token that made it. */
const VIEW = {
  id: "cron_1", schedule: "*/5 * * * *", timezone: "Europe/Berlin", entry: "greet", threadId: null, paused: false,
  nextRunAt: "2026-11-12T10:05:00.000Z", lastRunAt: null, lastRunId: null, lastSkippedAt: null,
  createdAt: "2026-11-12T10:00:30.000Z", createdBy: "sha256:0123456789ab"
};

describe("crons: one request per operation", () => {
  it("create, createForThread, list, get, pause, resume and delete", async () => {
    const { calls, fetch } = recorder((call) => json(call.method === "POST" ? 201 : 200, VIEW));
    const client = connect(BASE, { token: TOKEN, fetch });
    const cron = { schedule: "*/5 * * * *", timezone: "Europe/Berlin", entry: "greet", input: { name: "Ada" } };
    const fresh = { schedule: "@daily", input: "hi", newThread: true, onRunCompleted: "delete" as const };
    const onThread = { schedule: "@hourly", input: { name: "x" }, metadata: { team: "a" }, multitaskStrategy: "enqueue" as const };
    expect(await client.crons.create(cron)).toEqual(VIEW);
    await client.crons.create(fresh);
    expect(await client.crons.createForThread("t 1/a", onThread)).toEqual(VIEW);
    await client.crons.list();
    await client.crons.get("cron 1/a");
    await client.crons.pause("cron_1");
    await client.crons.resume("cron_1");
    await client.crons.delete("cron 1/a");
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", "/studio/v1/crons", cron],
      ["POST", "/studio/v1/crons", fresh],
      ["POST", "/studio/v1/threads/t%201%2Fa/crons", onThread],
      ["GET", "/studio/v1/crons", undefined],
      ["GET", "/studio/v1/crons/cron%201%2Fa", undefined],
      ["PATCH", "/studio/v1/crons/cron_1", { paused: true }],
      ["PATCH", "/studio/v1/crons/cron_1", { paused: false }],
      ["DELETE", "/studio/v1/crons/cron%201%2Fa", undefined]
    ]);
    expect(calls[3]!.url).toBe(`${BASE}/studio/v1/crons`);
    for (const call of calls) {
      const label = `${call.method} ${call.path}`;
      expect(call.headers.get("authorization"), label).toBe(`Bearer ${TOKEN}`);
      expect(call.headers.get("accept"), label).toBe("application/json");
      expect(call.headers.get("content-type"), label).toBe(call.body === undefined ? null : "application/json");
      expect(call.headers.get("idempotency-key"), label).toBeNull();
      expect(call.headers.get("prefer"), label).toBeNull();
      expect(call.init?.credentials, label).toBe("omit");
      expect(call.init?.redirect, label).toBe("manual");
      expect(call.url, label).not.toContain(TOKEN);
    }
  });

  it("passes the server's answers through as they are: the list and its limit, a view, and a delete", async () => {
    const list = { crons: [VIEW, { ...VIEW, id: "cron_2", threadId: null, newThread: true, onRunCompleted: "delete", webhook: true }], limit: 50 };
    const { fetch } = recorder((call) => {
      if (call.method === "DELETE") return json(200, { id: "cron_2", deleted: true });
      if (call.path === "/studio/v1/crons") return json(200, list);
      return json(200, { ...VIEW, paused: true, nextRunAt: null });
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.crons.list()).toEqual(list);
    expect(await client.crons.pause("cron_1")).toEqual({ ...VIEW, paused: true, nextRunAt: null });
    expect(await client.crons.delete("cron_2")).toEqual({ id: "cron_2", deleted: true });
  });

  it("passes a caller's signal to every request, and a stopped request rejects with the caller's reason", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder((call) => {
      if (call.init?.signal?.aborted === true) throw call.init.signal.reason;
      return json(200, VIEW);
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    const options = { signal: controller.signal };
    await client.crons.create({ schedule: "@daily", input: "hi" }, options);
    await client.crons.createForThread("t1", { schedule: "@daily", input: "hi" }, options);
    await client.crons.list(options);
    await client.crons.get("cron_1", options);
    await client.crons.pause("cron_1", options);
    await client.crons.resume("cron_1", options);
    await client.crons.delete("cron_1", options);
    expect(calls).toHaveLength(7);
    for (const call of calls) expect(call.init?.signal, `${call.method} ${call.path}`).toBe(controller.signal);
    controller.abort(new Error("stopped by the caller"));
    await expect(client.crons.get("cron_1", options)).rejects.toThrow("stopped by the caller");
  });
});

describe("crons: refusals", () => {
  const cases: Array<[string, number, Record<string, unknown>, (client: RemoteAgentClient) => Promise<unknown>]> = [
    ["a cron the deployment does not have", 404,
      { code: "not_found", message: "No cron has the id \"cron_9\" on this deployment.", details: { cronId: "cron_9" } },
      (client) => client.crons.get("cron_9")],
    ["a create past the deployment's limit", 409,
      { code: "cron_limit", message: "This deployment has 50 crons, its limit; delete one first." },
      (client) => client.crons.create({ schedule: "@daily", input: "hi" })],
    ["a schedule a cron does not take", 400,
      { code: "invalid_cron", message: "schedule names an alias a cron does not take; use @hourly, @daily, @weekly or @monthly, or five fields.", details: { field: "schedule" } },
      (client) => client.crons.create({ schedule: "@yearly", input: "hi" })],
    ["a thread the deployment does not have", 404,
      { code: "thread_not_found", message: "No thread has the id \"thread_missing\"", details: { threadId: "thread_missing" } },
      (client) => client.crons.createForThread("thread_missing", { schedule: "@daily", input: "hi" })],
    ["a pause the auth handlers refuse", 403,
      { code: "forbidden", message: "Crons are read-only here." },
      (client) => client.crons.pause("cron_1")],
    ["a delete of a cron already gone", 404,
      { code: "not_found", message: "No cron has the id \"cron_1\" on this deployment.", details: { cronId: "cron_1" } },
      (client) => client.crons.delete("cron_1")],
    ["a server failure on create", 500,
      { code: "server_error", message: "The cron request failed on this server." },
      (client) => client.crons.create({ schedule: "@daily", input: "hi" })]
  ];

  it.each(cases)("%s is a RemoteAgentError with the server's status, code and details, sent once", async (_label, status, error, call) => {
    const { calls, fetch } = recorder(() => json(status, { error }));
    const client = connect(BASE, { token: TOKEN, fetch });
    const refused = await refusal(call(client));
    expect([refused.status, refused.code, refused.details]).toEqual([status, error.code, error.details]);
    expect(refused.message).toContain(String(error.message));
    expect(isRemoteAgentError(refused, String(error.code))).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("a proxy's 503 on create is refused, not retried: a second create would make a second cron", async () => {
    const { calls, fetch } = recorder(() => new Response("<html>Service unavailable</html>", { status: 503 }));
    const client = connect(BASE, { token: TOKEN, fetch });
    const refused = await refusal(client.crons.create({ schedule: "@daily", input: "hi" }));
    expect([refused.status, refused.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(1);
  });

  it("a server that cannot be reached is a network_error with no status, sent once", async () => {
    let sent = 0;
    const client = connect(BASE, { token: TOKEN, fetch: async () => { sent += 1; throw new TypeError("fetch failed"); } });
    const offline = await refusal(client.crons.create({ schedule: "@daily", input: "hi" }));
    expect([offline.status, offline.code]).toEqual([null, "network_error"]);
    expect(sent).toBe(1);
  });

  it("no refusal carries the token", async () => {
    const needle = "synthetic-cron-token";
    const { fetch } = recorder(() => json(400, { error: { code: "invalid_cron", message: `bad ${needle}`, details: { echo: needle } } }));
    const client = connect(BASE, { token: needle, fetch });
    const refused = await refusal(client.crons.create({ schedule: "@daily", input: "hi" }));
    for (const text of [refused.message, JSON.stringify(refused), JSON.stringify(refused.details ?? null)]) expect(text).not.toContain(needle);
  });
});
