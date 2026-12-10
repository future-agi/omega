// A relay whose upstream refuses a publish: keyless and model-free; the printed lines pin the 502 and the rejection.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./remote-relay.ts";

export const EXPECTED = [
  'published: {"id":"ingest/c-1"}',
  'relay answered: 502 {"error":"upstream_refused","upstreamStatus":403,"upstreamError":"forbidden"}',
  "client rejected: 403 forbidden: http://relay.local/capability-plane/publish answered 502 (upstream_refused): its upstream answered 403 (forbidden)",
  "relay onError: http://upstream.local/capability-plane/publish answered 403.",
  "relay onError: http://upstream.local/capability-plane/publish answered 403.",
  "upstream holds: ingest/c-1"
];

test("a relay answers 502 with the upstream's status and code when the upstream refuses, and the client rejects", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result, EXPECTED);
});
