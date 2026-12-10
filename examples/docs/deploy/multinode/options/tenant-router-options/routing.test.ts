// Each router option's effect, against stand-in nodes on loopback.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createTenantRouter, defaultInitialTenantNode, type TenantRouterOptions } from "@omega/core";
import { silentNode, standIn } from "./nodes.ts";
import { main } from "./routing.ts";

async function serve(options: TenantRouterOptions) {
  const router = createTenantRouter(options);
  const server = createServer(router.handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { router, base, close: () => new Promise((done) => server.close(done)) };
}

test("the page's example: a forced wrong first hop is followed, then remembered; a large body is refused", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { hitsA, hitsB } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "request 1: 200 from node-a in 2 hop(s); owners remembered: 1",
    "request 2: 200 from node-a in 1 hop(s)",
    "a 100-byte body: 413 payload_too_large"
  ]);
  assert.deepEqual(hitsB, ["POST /tenants/acme/work"], "the cached owner skips node-b the second time");
  assert.equal(hitsA.length, 2);
});

test("without chooseInitialNode the first hop is the stable hash of the tenant id", async () => {
  assert.equal(defaultInitialTenantNode("acme", ["node-a", "node-b"]), "node-b");
  assert.equal(defaultInitialTenantNode("acme", ["node-a", "node-b"]), defaultInitialTenantNode("acme", ["node-a", "node-b"]));
});

test("no ownerCache: every request starts from the first hop again", async (t) => {
  const nodeA = await standIn(200, { ok: true });
  const nodeB = await standIn(409, { error: "lease_held", currentOwnerId: "node-a" });
  const { router, base, close } = await serve({
    nodes: [{ name: "node-a", url: nodeA.url }, { name: "node-b", url: nodeB.url }],
    chooseInitialNode: () => "node-b"
  });
  t.after(async () => (await close(), await nodeA.close(), await nodeB.close()));
  for (let n = 0; n < 2; n += 1) {
    const response = await fetch(`${base}/tenants/acme/work`, { method: "POST", body: "{}" });
    assert.equal(response.headers.get("x-omega-route-hops"), "2");
    await response.arrayBuffer();
  }
  assert.equal(router.ownerCacheSize(), 0);
});

test("ownerCache.maxEntries bounds the remembered tenants; the oldest is forgotten first", async (t) => {
  const nodeA = await standIn(200, { ok: true });
  const nodeB = await standIn(409, { error: "lease_held", currentOwnerId: "node-a" });
  const { router, base, close } = await serve({
    nodes: [{ name: "node-a", url: nodeA.url }, { name: "node-b", url: nodeB.url }],
    chooseInitialNode: () => "node-b",
    ownerCache: { ttlMs: 60_000, maxEntries: 1 }
  });
  t.after(async () => (await close(), await nodeA.close(), await nodeB.close()));
  const hops = async (tenantId: string) => {
    const response = await fetch(`${base}/tenants/${tenantId}/work`, { method: "POST", body: "{}" });
    await response.arrayBuffer();
    return response.headers.get("x-omega-route-hops");
  };
  assert.equal(await hops("acme"), "2");
  assert.equal(await hops("acme"), "1", "acme is remembered");
  assert.equal(await hops("globex"), "2");
  assert.equal(router.ownerCacheSize(), 1, "globex took the one slot");
  assert.equal(await hops("acme"), "2", "acme was evicted, so it starts from the first hop again");
});

test("ownerCache.ttlMs 0 remembers nothing, even after a successful write", async (t) => {
  const nodeA = await standIn(200, { ok: true });
  const nodeB = await standIn(409, { error: "lease_held", currentOwnerId: "node-a" });
  const { router, base, close } = await serve({
    nodes: [{ name: "node-a", url: nodeA.url }, { name: "node-b", url: nodeB.url }],
    chooseInitialNode: () => "node-b",
    ownerCache: { ttlMs: 0 }
  });
  t.after(async () => (await close(), await nodeA.close(), await nodeB.close()));
  for (let n = 0; n < 2; n += 1) {
    const response = await fetch(`${base}/tenants/acme/work`, { method: "POST", body: "{}" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-omega-route-hops"), "2");
    await response.arrayBuffer();
  }
  assert.equal(router.ownerCacheSize(), 0);
});

test("reads never fill the owner cache", async (t) => {
  const nodeA = await standIn(200, { entries: [] });
  const { router, base, close } = await serve({
    nodes: [{ name: "node-a", url: nodeA.url }],
    ownerCache: { ttlMs: 60_000 }
  });
  t.after(async () => (await close(), await nodeA.close()));
  const response = await fetch(`${base}/tenants/acme/journal`);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.equal(router.ownerCacheSize(), 0);
});

test("an upstream that does not answer within upstreamTimeoutMs counts as down: the router tries the other node", async (t) => {
  const silent = await silentNode();
  const nodeA = await standIn(200, { ok: true });
  const { base, close } = await serve({
    nodes: [{ name: "node-a", url: nodeA.url }, { name: "node-s", url: silent.url }],
    chooseInitialNode: () => "node-s",
    upstreamTimeoutMs: 200
  });
  t.after(async () => (await close(), await nodeA.close(), await silent.close()));
  const started = Date.now();
  const response = await fetch(`${base}/tenants/acme/work`, { method: "POST", body: "{}" });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-omega-routed-to"), "node-a");
  assert.ok(Date.now() - started < 5_000);
  await response.arrayBuffer();
});

test("upstreamTimeoutMs bounds silence, not the whole answer: a node that keeps sending is relayed in full", async (t) => {
  const trickle = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/plain" });
    let sent = 0;
    const timer = setInterval(() => {
      res.write(`${sent}`);
      sent += 1;
      if (sent === 8) {
        clearInterval(timer);
        res.end();
      }
    }, 50);
  });
  await new Promise<void>((resolve) => trickle.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(trickle.address() as AddressInfo).port}`;
  const { base, close } = await serve({ nodes: [{ name: "node-t", url }], upstreamTimeoutMs: 150 });
  t.after(async () => (await close(), await new Promise((done) => trickle.close(done))));
  const started = Date.now();
  const response = await fetch(`${base}/tenants/acme/work`, { method: "POST", body: "{}" });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "01234567");
  assert.ok(Date.now() - started >= 350, "the answer took longer than upstreamTimeoutMs, and was not cut off");
});

test("the router refuses an empty node list and a node with no name", () => {
  assert.throws(() => createTenantRouter({ nodes: [] }), /at least one node/);
  assert.throws(() => createTenantRouter({ nodes: [{ name: "", url: "http://127.0.0.1:1" }] }), /non-empty name/);
});
