// A collector answering 500: two POSTs (the attempt and one retry), every span counted as
// post_failed, and the run's answer unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { startCollector } from "./collector.ts";
import { main as example } from "./outage.ts";
import { RECORDED, main } from "./outage-no-key.ts";

test("a failing collector costs one retry and a counted drop", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.equal(result.result.content, "4.");
  assert.equal(result.posts, 2);
  assert.equal(result.stats.exported, 0);
  assert.equal(result.stats.failedPosts, 2);
  assert.ok(result.stats.dropped.post_failed > 0);
  assert.equal(result.stats.queued, 0);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "answer: 4.",
    `exported: 0, failed posts: 2, dropped: ${result.stats.dropped.post_failed}`
  ]);
});

test("a collector that is not listening at all is the same: counted, and the run finishes", async (t) => {
  t.mock.method(console, "log", () => {});
  const closed = await startCollector();
  const url = closed.url;
  await closed.close();
  const { result } = await withReplay({ exchanges: RECORDED }, () => example(url));
  assert.equal(result.result.content, "4.");
  assert.equal(result.stats.failedPosts, 2);
  assert.equal(result.stats.exported, 0);
});
