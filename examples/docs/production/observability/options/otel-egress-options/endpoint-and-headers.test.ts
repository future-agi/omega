// endpoint gets /v1/traces appended once; headers go on every POST.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveTracesUrl } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { startCollector } from "../../collector.ts";
import { main } from "./endpoint-and-headers.ts";

const reply = () => ({ exchanges: [replyExchange(MODELS.openai, { id: "01", text: "4." })] });

test("a base URL posts to /v1/traces with the configured headers", async () => {
  const collector = await startCollector();
  const previous = process.env.COLLECTOR_TOKEN;
  process.env.COLLECTOR_TOKEN = "test-token";
  try {
    const { result } = await withReplay(reply(), () => main(collector.url));
    assert.equal(collector.posts.length, 1);
    assert.equal(collector.posts[0]!.path, "/v1/traces");
    assert.equal(collector.posts[0]!.headers.authorization, "Bearer test-token");
    assert.equal(result.failedPosts, 0);
    assert.ok(result.exported > 0);
    // The header value never becomes a span attribute.
    assert.equal(collector.posts[0]!.raw.includes("test-token"), false);
  } finally {
    if (previous === undefined) delete process.env.COLLECTOR_TOKEN;
    else process.env.COLLECTOR_TOKEN = previous;
    await collector.close();
  }
});

test("a URL that already ends in /v1/traces is used as given; trailing slashes are dropped", async () => {
  const collector = await startCollector();
  try {
    await withReplay(reply(), () => main(`${collector.url}/v1/traces/`));
    assert.equal(collector.posts[0]!.path, "/v1/traces");
    assert.equal(resolveTracesUrl("http://collector:4318/"), "http://collector:4318/v1/traces");
    assert.equal(resolveTracesUrl("http://collector:4318/v1/traces"), "http://collector:4318/v1/traces");
    assert.equal(resolveTracesUrl("http://collector:4318/otlp"), "http://collector:4318/otlp/v1/traces");
  } finally {
    await collector.close();
  }
});
