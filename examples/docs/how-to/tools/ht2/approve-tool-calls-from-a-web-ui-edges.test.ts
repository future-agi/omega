// Tests for the edge-case command on "Approve tool calls from a web UI".
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./approve-tool-calls-from-a-web-ui-edges.ts";

test("timeout refuses as no_answer; a closed page, an unknown id and a second decision get 404", async (t) => {
  t.mock.method(console, "log", () => {});
  const { lines } = await main();
  assert.equal(lines[0], "timeout 50 ms: events approval, delta, done");
  assert.match(lines[1]!, /"refusedBy":"no_answer"/);
  assert.ok(lines.includes("page closed, then POST /approvals/<id>: 404"));
  assert.ok(lines.includes("POST /approvals/approval_unknown: 404"));
  assert.ok(lines.includes("first decision: 200"));
  assert.ok(lines.includes("second decision on the same id: 404"));
});
