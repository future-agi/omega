// kind defaults to observe; producer.id is forced to the principal; source defaults to runtime and
// yields to producer.source; a receipt ref ranks the backed observation first; consolidate needs its
// own right.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./kind-and-provenance.ts";

test("a gate write stores kind, tags, receipt and provenance", async () => {
  const result = await main();
  assert.deepEqual(result.written, [
    { kind: "observe", producer: "bot/runtime", tags: [], receipt: null },
    { kind: "observe", producer: "bot/tool", tags: ["export"], receipt: "receipt:run-8841" },
    { kind: "lesson", producer: "bot/user", tags: [], receipt: null }
  ]);
  assert.equal(result.consolidate, "MMS_ACCESS_DENIED");
  assert.deepEqual(result.recalled, [
    {
      content: "The nightly export finished in 4 minutes.",
      refs: ["source:tool", "tag:export"],
      receipt: "receipt:run-8841"
    },
    { content: "The nightly export ran twice.", refs: ["source:runtime"], receipt: null },
    { content: "Check the export lock before a rerun.", refs: ["source:user"], receipt: null }
  ]);
});
