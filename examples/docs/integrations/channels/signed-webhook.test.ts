// The registry behind a real loopback HTTP server: only the signed, admitted, new message reaches
// the model; every refusal is a status and a JSON body, never an exception.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as output, RECORDED } from "./signed-webhook-output.ts";
import { main } from "./signed-webhook.ts";
import { withPlatformApis } from "./platform-fake.ts";

test("signed 200, replayed 200 duplicate, unsigned and tampered 401, stranger denied, malformed 400", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output();
  assert.deepEqual(result, [200, 200, 401, 401, 200, 400]);
  assert.equal(requests.length, 1, "one model call: the first signed message");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'signed    200 {"ok":true,"status":"ok","sessionKey":"echo:dm:cust-1","reply":"Sorry about that: I have flagged INV-2207 for a refund."}',
    'replayed  200 {"ok":true,"status":"duplicate","sessionKey":"echo:dm:cust-1"}',
    'unsigned  401 {"ok":false,"reason":"invalid_signature"}',
    'tampered  401 {"ok":false,"reason":"invalid_signature"}',
    'stranger  200 {"ok":false,"status":"denied","sessionKey":"echo:dm:c-9"}',
    'malformed 400 {"ok":false,"reason":"invalid_body"}'
  ]);
});

test("a server without a secret answers 503 to every request, signed or not", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: [] }, () => main(""));
  assert.deepEqual(result, [503, 503, 503, 503, 503, 503]);
});

test("no platform API is called: the reply rides in the HTTP response", async (t) => {
  t.mock.method(console, "log", () => {});
  const { calls } = await withPlatformApis(() => withReplay({ exchanges: RECORDED }, () => main()));
  assert.equal(calls.length, 0);
});
