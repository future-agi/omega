// Each entry on the model-provider-errors page quotes the error the run rejects with. These tests
// produce every one with the real provider code: recorded vendor refusals for the HTTP errors, a
// loopback server that never answers for the deadline, and a closed loopback port for no connection.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as ask, providerStatus } from "./ask.ts";
import { refusalFixture, REFUSALS } from "./vendor-errors.ts";
import { main } from "./what-you-see.ts";

test("an HTTP refusal reads `Model provider <id> failed: <status> <body>`, body verbatim", async () => {
  for (const [name, refusal] of Object.entries(REFUSALS)) {
    const raw = `Model provider ${refusal.model} failed: ${refusal.status} ${JSON.stringify(refusal.body)}`;
    const shown = await main(name);
    if (refusal.status === 401 || refusal.status === 403) {
      // A key was sent and refused: the message names the vendor and the status, and the vendor's reply is the cause.
      assert.match(shown, new RegExp(`^Error: \\w+ refused the key \\(${refusal.status}: `), name);
      assert.ok(shown.endsWith(`\ncause: ${raw}`), name);
    } else {
      assert.equal(shown, raw, name);
    }
  }
});

test("a call silent past its idle limit rejects with a TimeoutError that names timeoutMs", async () => {
  assert.equal(await main("timeout"), "TimeoutError: The operation was aborted due to timeout: the model call received nothing for 200 ms (timeoutMs, the idle limit). To wait longer, pass a larger timeoutMs, or 0 to turn this limit off.");
});

test("a port with nothing listening rejects with `fetch failed`, its cause naming the connection", async () => {
  assert.equal(await main("no-connection"), "TypeError: fetch failed\ncause: connect ECONNREFUSED 127.0.0.1:<port>");
});

test("the recognise-it-in-code snippet reads the status and asks whether to try again", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  const { requests } = await withReplay(refusalFixture("rate-limit"), () =>
    ask().then(
      () => assert.fail("the run should fail"),
      (error: unknown) => assert.equal(providerStatus(error), 429)
    )
  );
  assert.equal(requests.length, 1, "nothing is retried by default");
  assert.equal(requests[0]!.headers["authorization"], undefined, "no key in the environment, no Authorization header");
  assert.deepEqual(said.mock.calls.map((call) => call.arguments), [["status: 429, worth another attempt: true"]]);
  assert.equal(providerStatus(new Error("fetch failed")), undefined);
});
