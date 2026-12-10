// The card is fetched once per client and cached, without the endpoint headers; a request's
// headers win over the client's; an inline card skips the fetch and endpointUrl replaces its URL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./card-and-endpoint.ts";
import { main as output } from "./card-and-endpoint-output.ts";

test("card, endpoint, headers and fetch", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "agentCardUrl: GET /.well-known/agent.json, POST /a2a, POST /a2a",
    "agentCard + endpointUrl: POST /a2a"
  ]);
  assert.deepEqual(peer.requests.map((request) => request.headers["x-team"]), [undefined, "travel", "billing", undefined]);
  assert.equal(peer.requests[0]!.headers.authorization, undefined, "the card fetch does not carry the endpoint headers");
  assert.equal(typeof main, "function");
});
