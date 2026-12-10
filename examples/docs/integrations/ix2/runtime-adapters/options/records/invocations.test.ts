// Invocation records: tags are added to the built-in ones, secret-like metadata is redacted, the
// same invocation saved again returns the stored record (its source and createdAt kept), an id of
// your own makes a second record, and a reused id with another invocation is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaRuntimeAdapterInvocation } from "@omega/core";
import { main } from "./invocations.ts";

test("invocation record options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const registry = await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "tags: runtime-adapter, invocation, incident-summarizer, agent_run, succeeded, inc-7",
    "metadata: {\"requestedBy\":\"pager\",\"webhookToken\":\"[redacted]\"}",
    "saved again: source nightly-report, 1 record",
    "with an id of your own: 2 records, 1 tagged inc-7"
  ]);
  const all = await registry.listInvocations();
  const derived = all.find((record) => record.id !== "inc-7-summary")!;
  assert.equal(derived.createdAt, "2026-09-25T09:00:05.000Z");
  assert.ok(derived.id.startsWith(`runtime_adapter_invocation_record_${derived.invocation.id}_`));
  const own = all.find((record) => record.id === "inc-7-summary")!;
  assert.ok(Math.abs(Date.parse(own.createdAt) - Date.now()) < 60_000, "createdAt defaults to now");
  assert.equal(own.source, undefined);

  const other = createOmegaRuntimeAdapterInvocation({
    adapterId: "incident-summarizer",
    operation: "agent_run",
    objective: "Summarize INC-8",
    startedAt: "2026-09-25T10:00:00.000Z"
  });
  assert.equal(other.status, "proposed", "an invocation you build yourself starts as proposed");
  const build = (metadata: Record<string, string>) => createOmegaRuntimeAdapterInvocation({
    adapterId: "Incident Summarizer",
    operation: "agent_run",
    objective: "Summarize INC-8",
    startedAt: "2026-09-25T10:00:00.000Z",
    traceRefs: ["trace:inc-8", "trace:inc-8"],
    metadata
  });
  const first = build({ run: "a" });
  assert.equal(first.id, build({ run: "b" }).id, "metadata is not part of the derived id");
  const at = (startedAt?: string) => createOmegaRuntimeAdapterInvocation({
    adapterId: "incident-summarizer",
    operation: "agent_run",
    objective: "Summarize INC-8",
    ...(startedAt !== undefined ? { startedAt } : {})
  }).id;
  assert.equal(at("2026-09-25T10:00:00.000Z"), at("2026-09-25T10:00:00.000Z"));
  assert.notEqual(at("2026-09-25T10:00:00.000Z"), at(), "startedAt, default now, is part of the id");
  assert.equal(first.adapterId, "incident-summarizer");
  assert.deepEqual(first.traceRefs, ["trace:inc-8"]);
  assert.equal(first.completedAt, undefined);
  await assert.rejects(
    registry.saveInvocation({ invocation: other, id: "inc-7-summary" }),
    /record identity conflict for inc-7-summary/
  );
});
