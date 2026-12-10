// LangGraph's thread keywords on `client.threads.create` and `client.threads.update`: `ttl` as a number of minutes or as
// LangGraph's `{ strategy: "delete", ttl }`, both sent as the server's `{ strategy: "delete", ttlMinutes }`, and `graphId`
// sent as `entryId`. No server runs: a fake fetch records each request and answers it.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const THREAD = { id: "thread-1", entryId: "support-bot", name: "", metadata: {}, status: "idle", runs: [], runCount: 0,
  lastRunId: null, lastRunStatus: null, createdAt: "2026-11-18T10:00:00.000Z", updatedAt: "2026-11-18T10:00:00.000Z" };

interface Call { readonly method: string; readonly path: string; readonly text: string | undefined }

function recorder() {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    calls.push({ method: init?.method ?? "GET", path: String(input).slice(BASE.length), text: typeof init?.body === "string" ? init.body : undefined });
    return new Response(JSON.stringify(THREAD), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { calls, client: connect(BASE, { token: "test-token", fetch }) };
}

const bodies = (calls: readonly Call[]): unknown[] => calls.map((call) => call.text === undefined ? undefined : JSON.parse(call.text) as unknown);

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("threads.create thread keywords", () => {
  it("sends ttl minutes and LangGraph's ttl mapping as the server's ttl", async () => {
    const cases: Array<[unknown, number]> = [[1, 1], [60, 60], [525_600, 525_600], [{ strategy: "delete", ttl: 30 }, 30], [{ ttl: 15 }, 15]];
    for (const [ttl, ttlMinutes] of cases) {
      const { calls, client } = recorder();
      await expect(client.threads.create({ name: "t", ttl } as never)).resolves.toEqual(THREAD);
      expect(calls.map((call) => [call.method, call.path]), JSON.stringify(ttl)).toEqual([["POST", "/studio/v1/threads"]]);
      expect(bodies(calls), JSON.stringify(ttl)).toEqual([{ name: "t", ttl: { strategy: "delete", ttlMinutes } }]);
    }
  });

  it("sends graphId as entryId, with metadata, in the caller's field order", async () => {
    const { calls, client } = recorder();
    await client.threads.create({ graphId: "support-bot", metadata: { team: "a" }, ttl: 5 });
    expect(calls[0]!.text).toBe(JSON.stringify({ entryId: "support-bot", metadata: { team: "a" }, ttl: { strategy: "delete", ttlMinutes: 5 } }));
  });

  it("keeps body-only calls byte-identical", async () => {
    const cases: object[] = [
      {}, { entryId: "support-bot", name: "n", metadata: { x: 1 }, model: null },
      { threadId: "chosen", ifExists: "do_nothing", ttl: { strategy: "delete", ttlMinutes: 10 } },
      { ttl: { ttlMinutes: 10, strategy: "delete" }, name: "order kept" }
    ];
    for (const body of cases) {
      const { calls, client } = recorder();
      await client.threads.create(body as never);
      expect(calls[0]!.text, JSON.stringify(body)).toBe(JSON.stringify(body));
    }
  });

  it("does not change the caller's body", async () => {
    const { client } = recorder();
    const body = { graphId: "support-bot", ttl: { strategy: "delete" as const, ttl: 3 } };
    await client.threads.create(body);
    expect(body).toEqual({ graphId: "support-bot", ttl: { strategy: "delete", ttl: 3 } });
  });

  it.each([
    ["minutes below 1", { ttl: 0 }], ["minutes above a year", { ttl: 525_601 }], ["fractional minutes", { ttl: 1.5 }],
    ["NaN minutes", { ttl: Number.NaN }], ["boolean ttl", { ttl: true }], ["string ttl", { ttl: "5" }], ["array ttl", { ttl: [5] }],
    ["another strategy", { ttl: { strategy: "keep_latest", ttl: 5 } }], ["a non-number LangGraph ttl", { ttl: { strategy: "delete", ttl: "5" } }],
    ["a LangGraph ttl out of range", { ttl: { strategy: "delete", ttl: 0 } }], ["ttl and ttlMinutes", { ttl: { strategy: "delete", ttl: 5, ttlMinutes: 5 } }],
    ["an unknown ttl field", { ttl: { strategy: "delete", ttl: 5, extra: 1 } }],
    ["the server's form with another strategy", { ttl: { strategy: "archive", ttlMinutes: 5 } }],
    ["the server's form without a strategy", { ttl: { ttlMinutes: 5 } }],
    ["the server's form out of range", { ttl: { strategy: "delete", ttlMinutes: 0 } }],
    ["the server's form with fractional minutes", { ttl: { strategy: "delete", ttlMinutes: 1.5 } }],
    ["the server's form with an unknown field", { ttl: { strategy: "delete", ttlMinutes: 5, extra: 1 } }],
    ["a ttl object without minutes", { ttl: { strategy: "delete" } }],
    ["graphId and entryId", { graphId: "a", entryId: "a" }], ["an empty graphId", { graphId: "" }], ["a non-string graphId", { graphId: 4 }],
    ["a null ttl, which only clears a ttl on update", { name: "t", ttl: null }],
    ["a graphId the server's entry id pattern refuses", { graphId: "not an id!" }], ["a graphId with a leading dot", { graphId: ".hidden" }],
    ["a graphId over 64 characters", { graphId: "a".repeat(65) }]
  ])("refuses %s before any request", async (_name, body) => {
    const { calls, client } = recorder();
    const error = await refusal(client.threads.create(body as never));
    expect(error.code).toBe("invalid_request");
    expect(calls).toEqual([]);
  });

  it("treats an undefined graphId or entryId as left out", async () => {
    const { calls, client } = recorder();
    await client.threads.create({ entryId: "support-bot", graphId: undefined } as never);
    await client.threads.create({ graphId: "support-bot", entryId: undefined } as never);
    expect(calls.map((call) => call.text)).toEqual([JSON.stringify({ entryId: "support-bot" }), JSON.stringify({ entryId: "support-bot" })]);
  });

  it("sends an own __proto__ field as a field, as before", async () => {
    const text = '{"name":"n","__proto__":{"x":1}}';
    const { calls, client } = recorder();
    await client.threads.create(JSON.parse(text) as never);
    await client.threads.update("thread-1", JSON.parse(text) as never);
    expect(calls.map((call) => call.text)).toEqual([text, text]);
  });

  it("reads each own field once and ignores inherited ones", async () => {
    const { calls, client } = recorder();
    let reads = 0;
    const body = Object.create({ graphId: "inherited", ttl: 9 }) as Record<string, unknown>;
    Object.defineProperty(body, "ttl", { enumerable: true, get: () => { reads += 1; return reads === 1 ? 7 : 0; } });
    await client.threads.create(body as never);
    expect(reads).toBe(1);
    expect(bodies(calls)).toEqual([{ ttl: { strategy: "delete", ttlMinutes: 7 } }]);
  });
});

describe("a server-form ttl is sent as checked", () => {
  it("reads a getter once and sends the minutes it checked, in the caller's key order", async () => {
    const { calls, client } = recorder();
    let reads = 0;
    const ttl = { strategy: "delete" } as Record<string, unknown>;
    Object.defineProperty(ttl, "ttlMinutes", { enumerable: true, get: () => { reads += 1; return reads === 1 ? 5 : 0; } });
    await client.threads.create({ ttl } as never);
    await client.threads.update("thread-1", { ttl: { ttlMinutes: 9, strategy: "delete" } } as never);
    expect(reads).toBe(1);
    expect(calls.map((call) => call.text)).toEqual([
      JSON.stringify({ ttl: { strategy: "delete", ttlMinutes: 5 } }), JSON.stringify({ ttl: { ttlMinutes: 9, strategy: "delete" } })
    ]);
  });

  it("ignores an inherited toJSON on a server-form ttl", async () => {
    const { calls, client } = recorder();
    const ttl = Object.assign(Object.create({ toJSON: () => ({ strategy: "delete", ttlMinutes: 0 }) }) as object, { strategy: "delete", ttlMinutes: 4 });
    await client.threads.create({ ttl } as never);
    expect(bodies(calls)).toEqual([{ ttl: { strategy: "delete", ttlMinutes: 4 } }]);
  });
});

describe("threads.update thread keywords", () => {
  it("sends ttl minutes and the LangGraph mapping as the server's ttl, and null clears it", async () => {
    const { calls, client } = recorder();
    await client.threads.update("thread-1", { ttl: 45 });
    await client.threads.update("thread-1", { ttl: { strategy: "delete", ttl: 90 }, metadata: { a: 1 } });
    await client.threads.update("thread-1", { ttl: null });
    expect(calls.map((call) => [call.method, call.path])).toEqual(Array(3).fill(["PATCH", "/studio/v1/threads/thread-1"]));
    expect(bodies(calls)).toEqual([
      { ttl: { strategy: "delete", ttlMinutes: 45 } },
      { ttl: { strategy: "delete", ttlMinutes: 90 }, metadata: { a: 1 } },
      { ttl: null }
    ]);
  });

  it("keeps body-only calls byte-identical", async () => {
    for (const body of [{ name: "n" }, { metadata: { a: 1 }, model: null }, { ttl: { strategy: "delete", ttlMinutes: 3 } }]) {
      const { calls, client } = recorder();
      await client.threads.update("thread-1", body as never);
      expect(calls[0]!.text).toBe(JSON.stringify(body));
    }
  });

  it.each([[{ ttl: 0 }], [{ ttl: 1.25 }], [{ ttl: false }], [{ ttl: { strategy: "archive", ttl: 5 } }], [{ ttl: { ttl: 525_601 } }],
    [{}], [{ name: undefined, ttl: undefined }]])(
    "refuses %j before any request", async (body) => {
      const { calls, client } = recorder();
      expect((await refusal(client.threads.update("thread-1", body as never))).code).toBe("invalid_request");
      expect(calls).toEqual([]);
    });
});
