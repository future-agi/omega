// A ledger that cannot record makes the run reject with the store's error, before the tool runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./ledger-down.ts";
import { RECORDED, main as noKey } from "./ledger-down-no-key.ts";

test("the run rejects and the webhook never posts", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(result.outcome, "rejected: audit disk full");
  assert.equal(result.posts, 0);
});

test("the output script prints both lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["run: rejected: audit disk full", "webhook posts: 0"]);
});
