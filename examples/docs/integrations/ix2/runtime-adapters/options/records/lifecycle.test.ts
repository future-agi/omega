// Lifecycle records: no record allows dispatch, retired and rejected refuse it, reviewedAt (not
// createdAt) decides which decision is latest, expiresAt is not checked, lists are deduplicated,
// secret-like metadata is redacted, and a reused record id with other content is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateRuntimeAdapterDispatchAdmission } from "@omega/core";
import { main } from "./lifecycle.ts";

test("lifecycle records and the dispatch guard", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const registry = await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "no record:      allowed",
    "promoted:       allowed",
    "  summary:  Runtime adapter incident-summarizer is promoted for governed use.",
    "  evidence: eval:smoke, eval:latency",
    "  tags:     runtime-adapter, lifecycle, incident-summarizer, promoted, q3-review",
    "  metadata: {\"ticket\":\"OPS-12\",\"approvalToken\":\"[redacted]\"}",
    "late rejection: allowed",
    "retired:        refused adapter_retired, record ops-14-retire\n" +
      "  Runtime adapter incident-summarizer is retired; dispatch is refused and no invocation was " +
      "recorded. Reason: Replaced by incident-summarizer-v2.",
    "from change-board: promoted"
  ]);

  const all = await registry.listLifecycle({ adapterId: "incident-summarizer" });
  assert.deepEqual(all.map((record) => record.status), ["rejected", "promoted", "retired"],
    "ordered by reviewedAt, although the rejection was created last");
  const rejected = all[0]!;
  assert.equal(rejected.createdAt, "2026-09-25T08:00:00.000Z");
  assert.match(rejected.lifecycle.summary, /was rejected during review\.$/);
  assert.ok(Date.parse(all[1]!.lifecycle.expiresAt!) < Date.now(), "expired, still allowed above");

  const verdict = (status: "proposed" | "accepted" | "rejected", reviewedAt?: string) =>
    evaluateRuntimeAdapterDispatchAdmission({
      adapterId: "incident-summarizer",
      lifecycle: { status, ...(reviewedAt !== undefined ? { reviewedAt } : {}) }
    });
  assert.equal(verdict("proposed").allowed, true);
  assert.equal(verdict("accepted").allowed, true);
  assert.equal(verdict("rejected").code, "adapter_rejected");
  assert.deepEqual(verdict("rejected", "1999-01-01T00:00:00.000Z"), verdict("rejected"),
    "reviewedAt does not change the decision");
  assert.equal(verdict("rejected").lifecycleRecordId, undefined, "no id, no record id");

  const spaced = await registry.saveLifecycle({
    lifecycle: { adapterId: "Incident Summarizer", status: "proposed" }
  });
  assert.equal(spaced.adapterId, "incident-summarizer", "the adapter id is normalized");
  assert.equal(await registry.latestLifecycle("Incident Summarizer"), undefined,
    "look records up by the normalized id");

  const again = await registry.saveLifecycle({ lifecycle: all[2]!.lifecycle, id: "ops-14-retire" });
  assert.equal(again.createdAt, all[2]!.createdAt, "same content: the stored record comes back");
  await assert.rejects(
    registry.saveLifecycle({
      id: "ops-14-retire",
      lifecycle: { adapterId: "incident-summarizer", status: "promoted" }
    }),
    /record identity conflict for ops-14-retire/
  );
});
