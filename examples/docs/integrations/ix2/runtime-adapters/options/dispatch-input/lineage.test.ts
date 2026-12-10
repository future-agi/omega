// The job's fields reach the runtime; child refs from the job and the answer are merged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startStandIn } from "../../../stand-in.ts";
import { main } from "./lineage.ts";
import { main as output } from "./lineage-output.ts";

test("the packet carries every job field and the invocation merges child refs", async (t) => {
  t.mock.method(console, "log", () => {});
  const runtime = await startStandIn(() => ({ body: { status: "succeeded", childInvocationRefs: ["lookup-8"] } }));
  try {
    const invocation = await main(runtime.url);
    const packet = runtime.requests[0]!.body.invocation;
    assert.deepEqual(packet.input, [{ type: "text", text: "db-2 is back as a replica." }]);
    assert.deepEqual(packet.expectedEvidence, ["trace:summary-2"]);
    assert.equal(packet.conversationId, "incident-42");
    assert.deepEqual(invocation.childInvocationRefs, ["lookup-7", "lookup-8"]);
    assert.ok(invocation.completedAt, "a terminal status sets completedAt");
  } finally {
    await runtime.close();
  }
});

test("the output script prints the invocation and the packet's fields", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "summary-2: succeeded, parent summary-1",
    "  root incident-42, children lookup-7, lookup-8",
    "  metadata.ticket OPS-118",
    "runtime got: id, adapterId, operation, objective, parentInvocationId, rootInvocationId, childInvocationRefs, conversationId, input, expectedEvidence, startedAt, metadata"
  ]);
});
