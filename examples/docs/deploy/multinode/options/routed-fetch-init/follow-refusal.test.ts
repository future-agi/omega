// routedFetch against a stand-in fetch: no network, and every request it sends is recorded.
import assert from "node:assert/strict";
import { test } from "node:test";
import { routedFetch } from "@omega/core";
import { main } from "./follow-refusal.ts";

function fakeFetch(owner: string, sent: { url: string; init: RequestInit }[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, init: init ?? {} });
    const refusal = { error: "lease_held", currentOwnerId: owner };
    return url.startsWith("http://10.0.0.1:8080/")
      ? new Response(JSON.stringify({ nodeId: "node-a" }), { status: 200 })
      : new Response(JSON.stringify(refusal), { status: 409 });
  }) as typeof fetch;
}

test("the refusal from node-b names node-a, and the request is sent there once more", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const sent: { url: string; init: RequestInit }[] = [];
  const result = await main(fakeFetch("node-a", sent));
  assert.equal(log.mock.calls[0]!.arguments[0], "200 from node-a in 2 hop(s)");
  assert.deepEqual(sent.map((request) => request.url), [
    "http://10.0.0.2:8080/tenants/acme/work",
    "http://10.0.0.1:8080/tenants/acme/work"
  ]);
  for (const request of sent) {
    assert.equal(request.init.method, "POST");
    assert.equal(request.init.body, '{"step":1}');
    assert.deepEqual(request.init.headers, { "content-type": "application/json" });
    assert.ok(request.init.signal instanceof AbortSignal);
  }
  assert.equal(result.hops, 2);
});

test("defaults: POST to work, first hop by hash; a refusal naming an unknown owner is returned as is", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const nodes = [{ name: "node-a", url: "http://10.0.0.1:8080" }, { name: "node-b", url: "http://10.0.0.2:8080" }];
  const result = await routedFetch(nodes, "acme", { fetchImpl: fakeFetch("node-z", sent) });
  assert.equal(sent[0]!.url, "http://10.0.0.2:8080/tenants/acme/work", "acme hashes to node-b");
  assert.equal(sent[0]!.init.method, "POST");
  assert.equal(result.response.status, 409);
  assert.equal(result.hops, 1);
});

test("a named owner that cannot be reached: the original 409 comes back, with hops 2", async () => {
  const sent: string[] = [];
  const ownerDown = (async (input: string | URL | Request) => {
    const url = String(input);
    sent.push(url);
    if (url.startsWith("http://10.0.0.1:8080/")) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ error: "lease_held", currentOwnerId: "node-a" }), { status: 409 });
  }) as typeof fetch;
  const nodes = [{ name: "node-a", url: "http://10.0.0.1:8080" }, { name: "node-b", url: "http://10.0.0.2:8080" }];
  const result = await routedFetch(nodes, "acme", { fetchImpl: ownerDown, chooseInitialNode: () => "node-b" });
  assert.equal(result.response.status, 409);
  assert.deepEqual(await result.response.json(), { error: "lease_held", currentOwnerId: "node-a" });
  assert.equal(result.routedTo, "node-b");
  assert.equal(result.hops, 2);
  assert.equal(sent.length, 2);
});

test("path and method read a journal from any node", async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  await routedFetch({ "node-a": "http://10.0.0.1:8080" }, "acme", {
    path: "journal", method: "GET", fetchImpl: fakeFetch("node-a", sent)
  });
  assert.deepEqual(sent.map((request) => [request.url, request.init.method]), [
    ["http://10.0.0.1:8080/tenants/acme/journal", "GET"]
  ]);
});

test("signal: an aborted signal rejects the call; the abort reads as an unreachable node, so the second node is dialled too", async () => {
  const sent: string[] = [];
  const abortable = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push(String(input));
    if (init?.signal?.aborted) throw init.signal.reason;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const nodes = { "node-a": "http://10.0.0.1:8080", "node-b": "http://10.0.0.2:8080" };
  await assert.rejects(
    routedFetch(nodes, "acme", { fetchImpl: abortable, signal: AbortSignal.abort() }),
    { name: "AbortError" }
  );
  assert.equal(sent.length, 2, "first node, then the fallback, both with the aborted signal");
});

test("signal with the global fetch: an aborted signal rejects before any connection", async () => {
  await assert.rejects(
    routedFetch({ "node-a": "http://127.0.0.1:9" }, "acme", { signal: AbortSignal.abort() }),
    { name: "AbortError" }
  );
});
