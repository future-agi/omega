// A collector that never answers: the timeout in the custom fetch aborts the POST and its one retry,
// and the spans are counted as post_failed instead of holding flush() open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startCollector } from "../../collector.ts";
import { main } from "./fetch.ts";

test("the custom fetch's timeout turns a hung collector into a counted drop", async () => {
  const collector = await startCollector(200, { hang: true });
  try {
    const started = Date.now();
    const stats = await main(collector.url, 100);
    assert.ok(Date.now() - started < 5_000);
    assert.equal(collector.posts.length, 2, "the first attempt and one retry");
    assert.equal(stats.failedPosts, 2);
    assert.equal(stats.dropped.post_failed, 1, "the one root span");
    assert.equal(stats.exported, 0);
  } finally {
    await collector.close();
  }
});

test("a collector that answers is unaffected", async () => {
  const collector = await startCollector();
  try {
    const stats = await main(collector.url, 2_000);
    assert.equal(stats.exported, 1);
    assert.equal(stats.failedPosts, 0);
  } finally {
    await collector.close();
  }
});
