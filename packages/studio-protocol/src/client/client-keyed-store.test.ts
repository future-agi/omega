import { describe, expect, it } from "vitest";
import { StudioClient, StudioClientError } from "./client.js";

interface Seen { readonly method: string; readonly url: string; readonly body: unknown }
const row = { namespace: ["users", "u1"], key: "prefs", value: { theme: "dark" }, expiresAt: null, created_at: "2026-11-20T00:00:00.000Z", updated_at: "2026-11-20T00:00:00.000Z" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function setup(answer: (seen: Seen) => Response = () => json(row)) {
  const seen: Seen[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const call: Seen = { method: init?.method ?? "GET", url: String(url), body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined };
    seen.push(call);
    return answer(call);
  };
  return { seen, client: new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch }) };
}
// At RED the methods do not exist: call through a loose view so each assertion fails by name, not at compile time.
type Loose = Record<string, ((...args: unknown[]) => Promise<unknown>) | undefined>;
const call = (client: StudioClient, name: string, ...args: unknown[]) => {
  const method = (client as unknown as Loose)[name];
  expect(method, `StudioClient.${name} must exist`).toBeTypeOf("function");
  return method!.apply(client, args);
};

describe("StudioClient keyed store", () => {
  it("sends put, get, delete, search and namespaces to /studio/v1/store with own fields only", async () => {
    const { seen, client } = setup((request) => request.url.endsWith("/namespaces") ? json([["users", "u1"]])
      : request.url.endsWith("/search") ? json({ mode: "list", items: [{ ...row, score: null }] })
        : request.method === "DELETE" ? json({ deleted: true }) : json(row));
    const last = () => seen.at(-1)!;
    const namespace = ["users", "u1"];

    expect(await call(client, "putStoreItem", { namespace, key: "prefs", value: { theme: "dark" } })).toEqual(row);
    expect(last().method).toBe("PUT");
    expect(last().url).toBe("http://studio.test/studio/v1/store/items");
    expect(last().body).toEqual({ namespace, key: "prefs", value: { theme: "dark" } });
    expect(Object.keys(last().body as object).sort()).toEqual(["key", "namespace", "value"]);

    await call(client, "putStoreItem", { namespace, key: "prefs", value: { theme: "dark" }, ttlSeconds: 60 });
    expect(last().body).toEqual({ namespace, key: "prefs", value: { theme: "dark" }, ttlSeconds: 60 });

    const query = "namespace=%5B%22users%22%2C%22u1%22%5D&key=prefs";
    await call(client, "getStoreItem", namespace, "prefs");
    expect(last().method).toBe("GET");
    expect(last().url).toBe(`http://studio.test/studio/v1/store/items?${query}`);
    expect(last().url).not.toContain("refresh_ttl");

    expect(await call(client, "deleteStoreItem", namespace, "prefs")).toEqual({ deleted: true });
    expect(last().method).toBe("DELETE");
    expect(last().url).toBe(`http://studio.test/studio/v1/store/items?${query}`);

    await call(client, "searchStoreItems", {});
    expect(last().method).toBe("POST");
    expect(last().url).toBe("http://studio.test/studio/v1/store/items/search");
    expect(last().body).toEqual({ namespace_prefix: [] });
    await call(client, "searchStoreItems", { namespacePrefix: ["users"], query: "dark", filter: { theme: "dark" }, limit: 5, offset: 10 });
    expect(last().body).toEqual({ namespace_prefix: ["users"], query: "dark", filter: { theme: "dark" }, limit: 5, offset: 10 });

    expect(await call(client, "listStoreNamespaces", { prefix: ["users"], maxDepth: 2 })).toEqual([["users", "u1"]]);
    expect(last().method).toBe("POST");
    expect(last().url).toBe("http://studio.test/studio/v1/store/namespaces");
    expect(last().body).toEqual({ prefix: ["users"], max_depth: 2 });
    await call(client, "listStoreNamespaces");
    expect(last().body).toEqual({});

    // Only own fields count: a polluted prototype must not reach the server.
    Object.defineProperty(Object.prototype, "limit", { value: 99, configurable: true, enumerable: false, writable: true });
    try {
      await call(client, "searchStoreItems", {});
      expect(last().body).toEqual({ namespace_prefix: [] });
      await call(client, "listStoreNamespaces", {});
      expect(last().body).toEqual({});
    } finally { delete (Object.prototype as { limit?: number }).limit; }

    const refused = setup(() => json({ error: { code: "invalid_request", message: "Key must have 1 to 256 bytes." } }, 400));
    const error = await call(refused.client, "putStoreItem", { namespace, key: "", value: {} }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(StudioClientError);
    expect(error).toMatchObject({ status: 400, code: "invalid_request", message: "Key must have 1 to 256 bytes." });
  });
});
