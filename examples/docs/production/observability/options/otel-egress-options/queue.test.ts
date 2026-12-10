// The fifth event overflows maxQueue: trace a (the oldest, 3 events) is dropped whole as queue_full,
// and trace b arrives as two POSTs, one span each, because batchSize is 1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startCollector } from "../../collector.ts";
import { main } from "./queue.ts";

test("maxQueue drops the oldest whole trace; batchSize caps the spans per POST", async () => {
  const collector = await startCollector();
  try {
    const stats = await main(collector.url);
    assert.equal(stats.dropped.queue_full, 3);
    assert.equal(stats.recorded, 7);
    assert.equal(stats.queued, 0);
    assert.equal(collector.posts.length, 2, "two POSTs for trace b's two spans");
    assert.deepEqual(collector.spanNames(), ["invoke_agent helper", "chat model"]);
    assert.equal(stats.exported, 2);
  } finally {
    await collector.close();
  }
});
