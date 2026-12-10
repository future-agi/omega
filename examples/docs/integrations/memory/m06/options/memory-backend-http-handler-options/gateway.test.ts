// MemoryBackendHttpHandlerOptions.authorize naming the tenant: behind a gateway that holds the token and names
// each user's tenant, globex's requests never reach acme's backend; a tenant authorize does not vouch for, or a
// caller without the gateway's token, gets 401; and a backend function that returns one shared backend serves
// only the first tenant.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Bm25MemoryBackend, createMemoryBackendHttpHandler, type MemoryHttpRequest } from "@omega/memory";
import { main } from "./gateway.ts";

const search = (headers: Record<string, string>): MemoryHttpRequest => ({
  method: "POST",
  path: "/memory/retrieve",
  body: { query: "refunds", k: 5, tenant: "acme" },
  headers
});

test("the example: globex, through the same gateway, cannot read or delete acme's record", async () => {
  const { acme, globex, globexForgets, unknownTenant } = await main();
  assert.equal(acme.status, 200);
  assert.deepEqual((acme.body as { content: string }[]).map((hit) => hit.content), ["Acme refunds purchases within 30 days."]);
  assert.deepEqual(globex, { status: 200, body: [] });
  assert.deepEqual(globexForgets, { status: 200, body: false });
  assert.deepEqual(unknownTenant, { status: 401, body: { error: "unauthorized" } });
});

test("a caller without the gateway's token gets 401, whatever tenant it names", async () => {
  const opened: string[] = [];
  const handler = createMemoryBackendHttpHandler(
    (tenant) => {
      opened.push(tenant);
      return new Bm25MemoryBackend();
    },
    { token: "gateway-token", authorize: (req) => ({ tenant: req.headers?.["x-tenant"] ?? "" }) }
  );
  for (const headers of [{ "x-tenant": "acme" }, { authorization: "Bearer guess", "x-tenant": "acme" }]) {
    assert.deepEqual(await handler(search(headers)), { status: 401, body: { error: "unauthorized" } });
  }
  assert.deepEqual(await handler(search({ authorization: "Bearer gateway-token" })), { status: 401, body: { error: "unauthorized" } });
  assert.deepEqual(opened, [], "a refused caller opens no backend");
});

test("a backend function that returns one shared backend serves the first tenant only", async () => {
  const shared = new Bm25MemoryBackend();
  const handler = createMemoryBackendHttpHandler(() => shared, {
    tenantTokens: { acme: "acme-token", globex: "globex-token" }
  });
  const store = { method: "POST", path: "/memory/store", body: { item: { content: "Acme refunds purchases within 30 days." } } };
  assert.equal((await handler({ ...store, headers: { authorization: "Bearer acme-token" } })).status, 200);
  const refused = await handler(search({ authorization: "Bearer globex-token" }));
  assert.equal(refused.status, 500);
  assert.match((refused.body as { error: string }).error, /tenant "globex" already serves a different tenant/);
  assert.equal((await shared.stats()).count, 1);
});
