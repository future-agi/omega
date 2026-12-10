// sampleRatio 0 posts nothing and counts every event as sampled_out; 1 keeps every trace; the
// decision for one trace id is the same every time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { traceIsSampled } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { startCollector } from "../../collector.ts";
import { main } from "./sampling.ts";

const reply = () => ({ exchanges: [replyExchange(MODELS.openai, { id: "01", text: "4." })] });

test("sampleRatio 0 exports nothing, and the local copy still holds the run", async () => {
  const collector = await startCollector();
  try {
    const { result } = await withReplay(reply(), () => main(collector.url, 0));
    assert.equal(collector.posts.length, 0);
    assert.equal(result.stats.exported, 0);
    assert.equal(result.stats.recorded, 0);
    // Stream deltas are excluded before sampling is decided, so they count as kind_excluded.
    assert.equal(result.stats.dropped.sampled_out + result.stats.dropped.kind_excluded, result.localEvents);
    assert.ok(result.stats.dropped.sampled_out > 0);
  } finally {
    await collector.close();
  }
});

test("sampleRatio 1 exports the trace", async () => {
  const collector = await startCollector();
  try {
    const { result } = await withReplay(reply(), () => main(collector.url, 1));
    assert.equal(collector.posts.length, 1);
    assert.equal(result.stats.dropped.sampled_out, 0);
  } finally {
    await collector.close();
  }
});

test("the decision is per trace id and repeatable", () => {
  const ids = Array.from({ length: 200 }, (_, index) => `trace_${index}`);
  const kept = ids.filter((id) => traceIsSampled(id, 0.25));
  assert.ok(kept.length > 20 && kept.length < 80, `about a quarter kept, got ${kept.length}`);
  assert.deepEqual(ids.filter((id) => traceIsSampled(id, 0.25)), kept);
  assert.equal(traceIsSampled("trace_x", 1), true);
  assert.equal(traceIsSampled("trace_x", 0), false);
});
