import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory";
import { call } from "./memory-bridge-check.ts";
import { bearerTokens, createMemoryBridge, createMemoryServer, scopeFor, type Caller } from "./memory-bridge.ts";

const alice = { ownerId: "same-owner", orgId: "acme", workspaceId: "same-workspace" };
const foreign = { ...alice, orgId: "globex" };
const colleague = { ...alice, ownerId: "colleague" };
const callers = new Map<string, Caller>([["alice", alice], ["foreign", foreign], ["colleague", colleague]]);
const url = (route: string) => new URL(route, "http://127.0.0.1");

for (const tenancy of ["single-org", "multi-tenant"] as const) {
  for (const scope of ["user", "workspace", "org"] as const) {
    test(`${tenancy}: HTTP ${scope} CRUD stays in the org when owner and workspace ids collide`, async () => {
      const store = new InMemoryMemoryStore({ tenancy });
      const server = createMemoryServer(store, bearerTokens(callers));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      try {
        const ids: unknown[] = [];
        for (const [token, org] of [["alice", "acme"], ["foreign", "globex"]] as const) {
          const put = await call(base, token, "POST", "/memory/put", {
            scope, content: `${org} invoice policy`, orgId: "forged-org", ownerId: "forged-owner", workspaceId: "forged-workspace"
          });
          assert.equal(put.status, 200);
          ids.push(put.body.id);
          const record = (await store.list(undefined, { allTenants: true })).find((item) => item.id === put.body.id);
          assert.equal(record?.orgId, org);
          assert.equal(record?.ownerId, scope === "user" ? "same-owner" : undefined);
          assert.equal(record?.workspaceId, scope === "workspace" ? "same-workspace" : undefined);
        }
        for (const [index, token] of ["alice", "foreign"].entries()) {
          const search = await call(base, token, "POST", "/memory/search", { scope, query: "invoice", orgId: "forged-org" });
          assert.equal(search.status, 200);
          assert.deepEqual((search.body.results as { id: string }[]).map((r) => r.id), [ids[index]]);
          const list = await call(base, token, "GET", `/memory/list?scope=${scope}&orgId=forged-org`);
          assert.equal(list.status, 200);
          assert.deepEqual((list.body.records as { id: string }[]).map((r) => r.id), [ids[index]]);
          assert.equal((await call(base, token, "DELETE", `/memory/${String(ids[1 - index])}`)).status, 404);
        }
        const shared = await call(base, "colleague", "POST", "/memory/search", { scope, query: "invoice" });
        assert.equal(shared.status, 200);
        assert.deepEqual((shared.body.results as { id: string }[]).map((r) => r.id), scope === "user" ? [] : [ids[0]]);
        assert.equal((await call(base, "colleague", "DELETE", `/memory/${String(ids[0])}`)).status, 404);
        assert.equal((await store.list(undefined, { allTenants: true })).length, 2);
        for (const [index, token] of ["alice", "foreign"].entries()) {
          assert.deepEqual(await call(base, token, "DELETE", `/memory/${String(ids[index])}`), { status: 200, body: { deleted: true } });
        }
        assert.deepEqual(await store.list(undefined, { allTenants: true }), []);
      } finally {
        server.close();
        server.closeAllConnections();
      }
    });
  }
}

for (const orgId of [undefined, null, "", "   ", 42, {}]) {
  test(`invalid credential organization (${JSON.stringify(orgId)}) is refused before every store operation`, async () => {
    let touched = false;
    const fail = async (): Promise<never> => { touched = true; throw new Error("store must not be touched"); };
    const store: MemoryStore = { put: fail, search: fail, list: fail, delete: fail };
    const bridge = createMemoryBridge(store);
    const caller = { ...alice, orgId } as unknown as Caller;
    assert.throws(() => scopeFor("user", caller), { status: 401 });
    for (const [method, route, body] of [
      ["POST", "/memory/put", { scope: "user", content: "invoice" }],
      ["POST", "/memory/search", { scope: "workspace", query: "invoice" }],
      ["GET", "/memory/list?scope=user", {}],
      ["DELETE", "/memory/known-id", {}]
    ] as const) {
      await assert.rejects(bridge(method, url(route), caller, body), { status: 401 });
    }
    assert.equal(touched, false);
  });
}

test("legacy org-less records cannot be searched, listed or deleted through the bridge", async () => {
  const store = new InMemoryMemoryStore();
  const bridge = createMemoryBridge(store);
  for (const scope of ["user", "workspace"] as const) {
    const record = await store.put({ scope, ownerId: alice.ownerId, workspaceId: alice.workspaceId,
      content: "legacy invoice", tags: [], importance: 0.5 });
    assert.deepEqual(await bridge("POST", url("/memory/search"), alice, { scope, query: "invoice" }), { results: [] });
    assert.deepEqual(await bridge("GET", url(`/memory/list?scope=${scope}`), alice, {}), { records: [] });
    await assert.rejects(bridge("DELETE", url(`/memory/${record.id}`), alice, {}), { status: 404 });
  }
  assert.equal((await store.list()).length, 2);
});

test("search and list clamp foreign backend answers instead of trusting a third-party filter", async () => {
  const inner = new InMemoryMemoryStore();
  const own = await inner.put({ scope: "user", ...alice, content: "own invoice", tags: [], importance: 0.5 });
  await inner.put({ scope: "user", ...foreign, content: "foreign invoice", tags: [], importance: 0.5 });
  await inner.put({ scope: "user", ownerId: alice.ownerId, content: "legacy invoice", tags: [], importance: 0.5 });
  const careless: MemoryStore = {
    put: inner.put.bind(inner), delete: inner.delete.bind(inner), list: () => inner.list(),
    search: async () => (await inner.list()).map((record) => ({ record, score: 1, reason: "fixture" }))
  };
  const bridge = createMemoryBridge(careless);
  assert.deepEqual(await bridge("POST", url("/memory/search"), alice, { scope: "user", query: "invoice" }),
    { results: [{ id: own.id, content: own.content, score: 1 }] });
  assert.deepEqual(await bridge("GET", url("/memory/list?scope=user"), alice, {}),
    { records: [{ id: own.id, scope: "user", content: own.content }] });
});
