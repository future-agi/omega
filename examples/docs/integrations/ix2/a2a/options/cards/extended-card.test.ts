// Each extended-card binding, the tenant, and replaceCachedCard.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./extended-card.ts";
import { main as output } from "./extended-card-output.ts";

test("extended card bindings", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "json-rpc         GetExtendedAgentCard: 2 skills; the client's card has 2",
    "legacy-json-rpc  agent/authenticatedExtendedCard: 2 skills; the client's card has 2",
    "http             /a2a/extendedAgentCard?tenant=acme: 2 skills; the client's card has 2",
    "legacy-http      /a2a/agent/authenticatedExtendedCard: 2 skills; the client's card has 2",
    "keep the card    GetExtendedAgentCard: 2 skills; the client's card has 1"
  ]);
  // Each client fetches the public card first, without the endpoint headers; every other call has them.
  const isCardFetch = (request: { path: string }) => request.path.startsWith("/.well-known/");
  assert.ok(peer.requests.filter(isCardFetch).every((request) => request.headers.authorization === undefined));
  const calls = peer.requests.filter((request) => !isCardFetch(request));
  assert.ok(calls.length > 0 && calls.every((request) => request.headers.authorization === "Bearer fx-token"));
  assert.equal(typeof main, "function");
});
