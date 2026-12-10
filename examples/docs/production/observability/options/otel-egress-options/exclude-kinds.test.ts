// By default only token-level stream events are withheld; the raw stream events still reach the
// root span. Adding model.stream.raw to the list keeps those in the process too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_OTEL_EXCLUDED_KINDS } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { startCollector, type Collector } from "../../collector.ts";
import { main } from "./exclude-kinds.ts";

const reply = () => ({ exchanges: [replyExchange(MODELS.openai, { id: "01", text: "4." })] });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function rootEventNames(collector: Collector): string[] {
  const span = collector.posts[0]!.body.resourceSpans[0].scopeSpans[0].spans[0];
  return span.events.map((event: { name: string }) => event.name);
}

test("the default list withholds only model.stream.delta, .token and .chunk", async () => {
  assert.deepEqual([...DEFAULT_OTEL_EXCLUDED_KINDS], ["model.stream.delta", "model.stream.token", "model.stream.chunk"]);
  const collector = await startCollector();
  try {
    const { result } = await withReplay(reply(), () => main(collector.url, false));
    const names = rootEventNames(collector);
    assert.equal(result.dropped.kind_excluded, 1, "one delta for a one-chunk reply");
    assert.equal(names.includes("omega.model.stream.delta"), false);
    assert.ok(names.includes("omega.model.stream.raw"));
  } finally {
    await collector.close();
  }
});

test("a custom list replaces the default: here the defaults plus model.stream.raw", async () => {
  const collector = await startCollector();
  try {
    const { result } = await withReplay(reply(), () => main(collector.url, true));
    const names = rootEventNames(collector);
    assert.ok(result.dropped.kind_excluded > 1);
    assert.equal(names.includes("omega.model.stream.raw"), false);
    assert.equal(names.includes("omega.model.stream.delta"), false);
    assert.ok(names.includes("omega.model.requested"));
  } finally {
    await collector.close();
  }
});
