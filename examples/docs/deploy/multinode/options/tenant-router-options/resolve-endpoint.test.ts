// `resolveEndpoint` and `maxPeekBytes`, against stand-in nodes on loopback.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createTenantRouter, type TenantRouterOptions } from "@omega/core";
import { standIn } from "./nodes.ts";
import { main } from "./resolve-endpoint.ts";

async function serve(options: TenantRouterOptions) {
  const router = createTenantRouter(options);
  const server = createServer(router.handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (tenantId: string) => {
    const response = await fetch(`${base}/tenants/${tenantId}/work`, { method: "POST", body: "{}" });
    const body = await response.text();
    return {
      status: response.status,
      routedTo: response.headers.get("x-omega-routed-to"),
      hops: response.headers.get("x-omega-route-hops"),
      body
    };
  };
  return { router, post, close: () => new Promise((done) => server.close(done)) };
}

test("the page's example: an owner found through the registry, and an oversized 409 passed back unread", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { hitsZ } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "acme, node-b's 409 names node-z: 200 from node-z in 2 hop(s)",
    "globex, node-c's 409 is over 64 bytes: 409 from node-c in 1 hop(s)"
  ]);
  assert.deepEqual(hitsZ, ["POST /tenants/acme/work"], "node-z is asked once, for acme only: globex's 409 was not followed");
});

test("an oversized 409 reaches the client whole, although the router read only maxPeekBytes of it", async (t) => {
  const owner = await standIn(200, { ok: true });
  const first = await standIn(409, { error: "lease_held", currentOwnerId: "node-a", pad: "x".repeat(200) });
  const { post, close } = await serve({
    nodes: [{ name: "node-a", url: owner.url }, { name: "node-b", url: first.url }],
    chooseInitialNode: () => "node-b",
    maxPeekBytes: 64
  });
  t.after(async () => (await close(), await owner.close(), await first.close()));
  const reply = await post("acme");
  assert.equal(reply.status, 409);
  assert.equal(reply.hops, "1");
  assert.equal(JSON.parse(reply.body).currentOwnerId, "node-a");
  assert.deepEqual(owner.hits, []);
});

test("the default maxPeekBytes (65,536) reads the same 409 and follows it", async (t) => {
  const owner = await standIn(200, { ok: true });
  const first = await standIn(409, { error: "lease_held", currentOwnerId: "node-a", pad: "x".repeat(200) });
  const { post, close } = await serve({
    nodes: [{ name: "node-a", url: owner.url }, { name: "node-b", url: first.url }],
    chooseInitialNode: () => "node-b"
  });
  t.after(async () => (await close(), await owner.close(), await first.close()));
  const reply = await post("acme");
  assert.deepEqual([reply.status, reply.routedTo, reply.hops], [200, "node-a", "2"]);
});

test("a URL from resolveEndpoint wins over the node list, on the first hop too", async (t) => {
  const live = await standIn(200, { ok: true });
  const { post, close } = await serve({
    nodes: [{ name: "node-a", url: "http://127.0.0.1:9" }], // nothing listens here
    resolveEndpoint: (ownerId) => (ownerId === "node-a" ? live.url : undefined),
    upstreamTimeoutMs: 2_000
  });
  t.after(async () => (await close(), await live.close()));
  const reply = await post("acme");
  assert.deepEqual([reply.status, reply.routedTo, reply.hops], [200, "node-a", "1"]);
  assert.deepEqual(live.hits, ["POST /tenants/acme/work"]);
});

test("an owner that neither resolveEndpoint nor the list knows: the 409 is the answer", async (t) => {
  const first = await standIn(409, { error: "lease_held", currentOwnerId: "node-q" });
  const { post, close } = await serve({
    nodes: [{ name: "node-b", url: first.url }],
    resolveEndpoint: () => undefined
  });
  t.after(async () => (await close(), await first.close()));
  const reply = await post("acme");
  assert.deepEqual([reply.status, reply.routedTo, reply.hops], [409, "node-b", "1"]);
  assert.equal(JSON.parse(reply.body).currentOwnerId, "node-q");
});

test("an owner reached only through resolveEndpoint is remembered, but never tried first", async (t) => {
  const owner = await standIn(200, { ok: true });
  const first = await standIn(409, { error: "lease_held", currentOwnerId: "node-z" });
  const { router, post, close } = await serve({
    nodes: [{ name: "node-b", url: first.url }],
    resolveEndpoint: (ownerId) => (ownerId === "node-z" ? owner.url : undefined),
    ownerCache: { ttlMs: 60_000 }
  });
  t.after(async () => (await close(), await owner.close(), await first.close()));
  for (let n = 0; n < 2; n += 1) {
    const reply = await post("acme");
    assert.deepEqual([reply.status, reply.routedTo, reply.hops], [200, "node-z", "2"], `request ${n + 1}`);
  }
  assert.equal(router.ownerCacheSize(), 1);
  assert.equal(first.hits.length, 2, "both requests went to node-b first");
});
