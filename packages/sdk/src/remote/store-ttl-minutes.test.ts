// `client.store.putItem(..., { ttl })`: the TTL in minutes, as the LangGraph SDK names it. The client converts it to
// the server's whole-second `ttlSeconds` and refuses, before any request, a value the server cannot hold or a call
// that names both `ttl` and `ttlSeconds`. No server runs: a fake fetch records each request and answers it.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const ITEMS = "/studio/v1/store/items";
const NS = ["people", "reader"];
const VALUE = { color: "blue" };
const ITEM = {
  namespace: NS, key: "preference", value: VALUE,
  expiresAt: 1_000_000, created_at: "2026-11-12T10:00:00.000Z", updated_at: "2026-11-12T10:00:00.000Z"
};

interface Call { readonly method: string; readonly path: string; readonly body: unknown }

function recorder(answer: () => Response = () => new Response(JSON.stringify(ITEM), { status: 200, headers: { "content-type": "application/json" } })) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const text = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ method: init?.method ?? "GET", path: url.slice(BASE.length), body: text === undefined ? undefined : JSON.parse(text) as unknown });
    return answer();
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

describe("store.putItem ttl in minutes", () => {
  it("sends minutes as whole ttlSeconds", async () => {
    const cases: Array<[number, number]> = [[1, 60], [0.5, 30], [2.5, 150], [1 / 60, 1], [60, 3600], [0.1, 6], [525_600, 31_536_000],
      [2.05, 123], [4.1, 246], [8.3, 498], [31 / 60, 31]];
    for (const [ttl, ttlSeconds] of cases) {
      const { calls, client } = recorder();
      await expect(client.store.putItem(NS, "preference", VALUE, { ttl })).resolves.toEqual({ ...ITEM, createdAt: ITEM.created_at, updatedAt: ITEM.updated_at });
      expect(calls, String(ttl)).toEqual([{ method: "PUT", path: ITEMS, body: { namespace: NS, key: "preference", value: VALUE, ttlSeconds } }]);
    }
  });

  it("goes with index, and null or undefined sends no TTL", async () => {
    const { calls, client } = recorder();
    await client.store.putItem(NS, "k", VALUE, { ttl: 2, index: ["color"] });
    await client.store.putItem(NS, "k", VALUE, { ttl: null });
    await client.store.putItem(NS, "k", VALUE, { ttl: undefined });
    await client.store.putItem(NS, "k", VALUE, { ttl: null, ttlSeconds: 45 });
    expect(calls.map((call) => call.body)).toEqual([
      { namespace: NS, key: "k", value: VALUE, ttlSeconds: 120, index: ["color"] },
      { namespace: NS, key: "k", value: VALUE },
      { namespace: NS, key: "k", value: VALUE },
      { namespace: NS, key: "k", value: VALUE, ttlSeconds: 45 }
    ]);
  });

  it("keeps ttlSeconds working unchanged", async () => {
    const { calls, client } = recorder();
    await client.store.putItem(NS, "k", VALUE, { ttlSeconds: 1 });
    await client.store.putItem(NS, "k", VALUE, { ttlSeconds: 31_536_000 });
    expect(calls.map((call) => call.body)).toEqual([
      { namespace: NS, key: "k", value: VALUE, ttlSeconds: 1 },
      { namespace: NS, key: "k", value: VALUE, ttlSeconds: 31_536_000 }
    ]);
  });

  it("refuses a TTL that is not positive, finite, whole seconds or within a year, before any request", async () => {
    const refused: unknown[] = [0, -0, -1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 525_600.5, 525_601,
      1e9, 0.001, 1 / 120, 1 / 7, 0.21, true, false, "1", [], {}, 1n];
    for (const ttl of refused) {
      const { calls, client } = recorder();
      const error = await refusal(client.store.putItem(NS, "k", VALUE, { ttl } as never));
      expect(error.code, String(ttl)).toBe("invalid_request");
      expect(error.status, String(ttl)).toBeNull();
      expect(error.message).toContain("ttl");
      expect(error.message).not.toContain(TOKEN);
      expect(calls, String(ttl)).toEqual([]);
    }
  });

  it("refuses ttl together with ttlSeconds, before any request", async () => {
    for (const [ttl, ttlSeconds] of [[1, 60], [1, 30], [0.5, 30]] as const) {
      const { calls, client } = recorder();
      const error = await refusal(client.store.putItem(NS, "k", VALUE, { ttl, ttlSeconds }));
      expect(error.code).toBe("invalid_request");
      expect(error.status).toBeNull();
      expect(error.message).toContain("ttlSeconds");
      expect(calls).toEqual([]);
    }
  });

  it("passes the server's refusal through with its status, code and details", async () => {
    const { calls, client } = recorder(() => new Response(JSON.stringify({ error: { code: "invalid_request", message: "Bad TTL.", details: { field: "ttlSeconds" } } }),
      { status: 400, headers: { "content-type": "application/json" } }));
    const error = await refusal(client.store.putItem(NS, "k", VALUE, { ttl: 1 }));
    expect([error.status, error.code, error.details]).toEqual([400, "invalid_request", { field: "ttlSeconds" }]);
    expect(calls).toHaveLength(1);
  });
});
