// The local recall event holds the user's text; the POST bodies do not. A measured recall is mapped to a
// retrieval span that never reads the question; the allowlist is what removes it from a legacy point span.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OTEL_SPAN_ATTRIBUTE_ALLOWLIST, OtelEgressSink, toOtelSpans } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { startCollector } from "./collector.ts";
import { main } from "./what-leaves.ts";
import { RECORDED, main as noKey } from "./what-leaves-no-key.ts";

test("the question stays local; the recall is exported as a retrieval span without it", async (t) => {
  t.mock.method(console, "log", () => {});
  const collector = await startCollector();
  try {
    const { result } = await withReplay({ exchanges: RECORDED }, () => main(collector.url));
    assert.ok(result.recalled, "the second run recalled session memory");
    assert.equal(JSON.stringify(result.recalled!.data).includes("ZX-4471"), true);
    assert.equal(collector.posts.length, 2, "one POST per run");
    assert.equal(collector.posts.some((post) => post.raw.includes("ZX-4471")), false);
    assert.ok(collector.spanNames().includes("retrieval omega.memory.in-memory"), "a measured recall is exported as a GenAI retrieval span");
    // The retrieval mapping never reads the question, so even the unfiltered spans of this measured recall lack the number.
    assert.equal(JSON.stringify(toOtelSpans([result.recalled!])).includes("ZX-4471"), false);
    // A legacy recall (no queryCount) becomes a point span that spreads the event's data: without the allowlist it would carry the number.
    const { queryCount: _measured, ...legacyData } = result.recalled!.data as Record<string, unknown>;
    const legacyEvent = { ...result.recalled!, data: legacyData } as typeof result.recalled & object;
    const legacy = JSON.stringify(toOtelSpans([legacyEvent]));
    assert.equal(legacy.includes("ZX-4471"), true);
    // Sent through an allowlist without session.id, the legacy point span still carries no number: no
    // allowlist key holds the query. (The session alias rule is proven in core's otel-egress.test.ts.)
    const namesBefore = collector.spanNames().length;
    const postsBefore = collector.posts.length;
    const narrowed = new OtelEgressSink({
      endpoint: collector.url,
      attributeAllowlist: new Set([...OTEL_SPAN_ATTRIBUTE_ALLOWLIST].filter((key) => key !== "session.id"))
    });
    narrowed.record(legacyEvent);
    await narrowed.flush();
    narrowed.close();
    assert.equal(collector.posts.length, postsBefore + 1, "the legacy recall went out in its own POST");
    const legacyNames = collector.spanNames().slice(namesBefore);
    assert.ok(legacyNames.includes("memory.recalled"), "a legacy recall is exported as a point span");
    assert.equal(legacyNames.some((name) => name.startsWith("retrieval")), false);
    assert.equal(collector.posts.some((post) => post.raw.includes("ZX-4471")), false);
  } finally {
    await collector.close();
  }
});

test("the output script prints the three findings", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "memory.recalled in the local trace holds the number: yes",
    "POSTs: 2, recall (retrieval) spans: 2",
    "the number in any POST body: no",
    "attributes withheld by the allowlist: some"
  ]);
});
