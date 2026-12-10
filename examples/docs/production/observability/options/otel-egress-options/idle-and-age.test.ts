// A trace idle for flushIntervalMs is sent without its end; a trace still active is held until it is
// maxTraceAgeMs old. Both arrive with their root span open (status UNSET).
import assert from "node:assert/strict";
import { test } from "node:test";
import { startCollector } from "../../collector.ts";
import { main } from "./idle-and-age.ts";

test("the idle trace ships first, the busy one when it reaches the age cap", async () => {
  const collector = await startCollector();
  try {
    const result = await main(collector.url);
    assert.deepEqual([result.afterIdle.exported, result.afterIdle.queued], [1, 2], "quiet sent; busy's 2 events held");
    assert.deepEqual([result.afterAge.exported, result.afterAge.queued], [4, 0], "busy (a root and two model spans) sent at the age cap");
    assert.equal(collector.posts.length, 2);
    const roots = collector.posts.map((post) => post.body.resourceSpans[0].scopeSpans[0].spans[0]);
    assert.deepEqual(roots.map((span) => span.name), ["invoke_agent quiet", "invoke_agent busy"]);
    assert.deepEqual(roots.map((span) => span.status.code), [0, 0], "0 is UNSET: no run.finished arrived");
  } finally {
    await collector.close();
  }
});
