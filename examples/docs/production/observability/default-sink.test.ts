// The default sink for each environment, and what teeWithDefaultTraceEgress does with your own sink.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, resolveDefaultTraceSinkDetail } from "@omega/core";
import { main } from "./default-sink.ts";

test("each environment picks its sink, and every default can list", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const rows = await main();
  assert.deepEqual(
    rows.map((row) => [row.label, row.sink, row.otlp, row.file, row.canList, row.teeKeepsYourSink]),
    [
      ["nothing set", "InMemoryTraceSink", false, "none", true, "unchanged"],
      ["OMEGA_TRACE_FILE", "FileTraceSink", false, ".omega/trace.json", true, "composite"],
      ["OTEL_EXPORTER_OTLP_ENDPOINT", "CompositeTraceSink", true, "none", true, "composite"],
      ["both", "CompositeTraceSink", true, ".omega/trace.json", true, "composite"]
    ]
  );
  assert.equal(log.mock.calls.length, 4);
});

test("one egress sink per configuration, shared by every runtime in the process", () => {
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318" };
  const first = resolveDefaultTraceSinkDetail(env);
  const second = resolveDefaultTraceSinkDetail(env);
  assert.ok(first.egress !== undefined);
  assert.equal(first.egress, second.egress);
  assert.notEqual(first.sink, second.sink, "each call gets its own in-memory copy");
  first.egress!.close();
  assert.ok(new InMemoryTraceSink());
});
