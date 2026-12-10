// With flushOnExit (the default), the sink registers a beforeExit listener that posts the queue;
// with false it registers none, and a queued trace is lost when the process ends. close() removes
// the listener. The test calls the sink's own listener rather than emitting a process event.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startCollector } from "../../collector.ts";
import { main } from "./flush-on-exit.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 100));
const listeners = () => process.listeners("beforeExit");

test("default: the sink's beforeExit listener posts the queued trace", async () => {
  const collector = await startCollector();
  const before = listeners();
  const egress = await main(collector.url, true);
  try {
    const added = listeners().filter((listener) => !before.includes(listener));
    assert.equal(added.length, 1);
    assert.equal(egress.stats().queued, 1);
    (added[0] as () => void)();
    await tick();
    assert.equal(collector.posts.length, 1);
    assert.equal(egress.stats().queued, 0);
  } finally {
    egress.close();
    assert.equal(listeners().length, before.length, "close() removes the listener");
    await collector.close();
  }
});

test("flushOnExit: false registers no listener, so nothing is sent", async () => {
  const collector = await startCollector();
  const before = listeners();
  const egress = await main(collector.url, false);
  try {
    assert.equal(listeners().length, before.length);
    await tick();
    assert.equal(collector.posts.length, 0);
    assert.equal(egress.stats().queued, 1);
  } finally {
    egress.close();
    await collector.close();
  }
});
