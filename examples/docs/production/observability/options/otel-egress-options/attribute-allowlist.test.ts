// The default allowlist sends session.id; a narrowed one keeps it in the process, and counts it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { startCollector } from "../../collector.ts";
import { main } from "./attribute-allowlist.ts";

const reply = () => ({ exchanges: [replyExchange(MODELS.openai, { id: "01", text: "4." })] });

test("default: the root span carries session.id", async () => {
  const collector = await startCollector();
  try {
    const { result } = await withReplay(reply(), () => main(collector.url, false));
    const root = collector.posts[0]!.body.resourceSpans[0].scopeSpans[0].spans[0];
    assert.ok(root.attributes.some((a: { key: string; value: { stringValue: string } }) => a.key === "session.id" && a.value.stringValue === "customer-8812"));
    assert.ok(result.attributesDropped > 0, "attributes outside the allowlist are withheld even by default");
  } finally {
    await collector.close();
  }
});

test("narrowed: session.id never reaches the collector", async () => {
  const collector = await startCollector();
  try {
    const before = await (async () => {
      const probe = await startCollector();
      try {
        const { result } = await withReplay(reply(), () => main(probe.url, false));
        return result.attributesDropped;
      } finally {
        await probe.close();
      }
    })();
    const { result } = await withReplay(reply(), () => main(collector.url, true));
    assert.equal(collector.posts[0]!.raw.includes("customer-8812"), false);
    assert.equal(collector.posts[0]!.raw.includes("session.id"), false);
    assert.ok(result.attributesDropped > before);
  } finally {
    await collector.close();
  }
});
