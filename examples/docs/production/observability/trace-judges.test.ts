// An export-only sink fails a trace judge as "trace unavailable"; the composite scores it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { startCollector } from "./collector.ts";
import { main as example } from "./trace-judges.ts";
import { RECORDED, main } from "./trace-judges-no-key.ts";

test("trace.includes fails without a listable sink and passes with one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const verdicts = await main();
  assert.deepEqual(
    verdicts.map((v) => [v.label, v.passed]),
    [
      ["egress only", false],
      ["egress + in-memory", true]
    ]
  );
  assert.match(verdicts[0]!.reason, /^trace unavailable: the runtime trace sink cannot list events/);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "egress only: fail (trace unavailable: the runtime trace sink cannot list events (pass a listable sink or a composite with InMemoryTraceSink))",
    "egress + in-memory: pass (Trace included 1/1 expected event kind(s).)"
  ]);
});

test("the export-only sink still exported both eval runs", async (t) => {
  t.mock.method(console, "log", () => {});
  const collector = await startCollector();
  try {
    await withReplay({ exchanges: RECORDED }, () => example(collector.url));
    const roots = collector.spanNames().filter((name) => name === "invoke_agent helper");
    assert.equal(roots.length, 2);
  } finally {
    await collector.close();
  }
});
