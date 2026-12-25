// One run reaches the collector as one POST to /v1/traces, and the in-memory copy keeps every event.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { startCollector } from "./collector.ts";
import { main } from "./smallest-example.ts";
import { RECORDED, main as noKey } from "./smallest-example-no-key.ts";

// With no serviceVersion, the exporter reports the installed Omega release.
const OMEGA_VERSION: string = JSON.parse(readFileSync(new URL("../../../../packages/core/package.json", import.meta.url), "utf8")).version;

test("the run is exported as one POST, with a root, model and tool span", async (t) => {
  t.mock.method(console, "log", () => {});
  const collector = await startCollector();
  try {
    const { result, requests } = await withReplay({ exchanges: RECORDED }, () => main(collector.url));
    assert.equal(result.result.content, "Order A-1042 has shipped.");
    assert.equal(requests.length, 2, "two model calls");
    assert.equal(collector.posts.length, 1);
    assert.equal(collector.posts[0]!.path, "/v1/traces");
    assert.equal(collector.posts[0]!.headers["content-type"], "application/json");
    const names = collector.spanNames();
    assert.equal(names[0], "invoke_agent order-desk");
    assert.deepEqual(names.filter((name) => name.startsWith("chat ")), ["chat gpt-6-luna", "chat gpt-6-luna"]);
    assert.ok(names.includes("execute_tool lookup_order"));
    assert.ok(collector.resource().includes("service.name=order-desk"));
    assert.equal(result.stats.exported, names.length);
    assert.equal(result.stats.queued, 0);
    // The local copy holds every event, including those that make no span of their own.
    const local = await result.local.list(result.result.traceId);
    assert.ok(local.length > names.length);
    assert.equal(local[0]!.kind, "run.started");
  } finally {
    await collector.close();
  }
});

test("the output script prints the answer, the counts and the span names", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.deepEqual(lines, [
    "answer: Order A-1042 has shipped.",
    "events kept locally: 33",
    "spans exported: 6, failed posts: 0",
    "collector: 1 POST to /v1/traces",
    `resource: service.name=order-desk, service.version=${OMEGA_VERSION}`,
    "spans:",
    "  invoke_agent order-desk",
    "  agent.contract.evaluated",
    "  run.checkpointed",
    "  chat gpt-6-luna",
    "  execute_tool lookup_order",
    "  chat gpt-6-luna"
  ]);
});
