// recordedAt sets the entry's time; list() orders by it, not by when the entry was appended; the chain
// follows the append order and still verifies. A string that is not an ISO time is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryOmegaAuditLogStore, authorizeOmegaOperation } from "@omega/core";
import { main } from "./recorded-at.ts";

test("the back-dated entry is listed after the live one, and the chain verifies", async () => {
  const started = new Date().toISOString();
  const { listed, chain } = await main();
  assert.equal(listed.length, 2);
  assert.match(listed[0]!, / r-42$/);
  assert.ok(listed[0]!.slice(0, 24) >= started, "without recordedAt, the entry is stamped now");
  assert.equal(listed[1], "2026-09-25T09:00:00.000Z r-41");
  assert.deepEqual(chain, { ok: true, length: 2 });
});

test("recordedAt is validated: a non-ISO string throws a TypeError and appends nothing", async () => {
  const ledger = new InMemoryOmegaAuditLogStore();
  const policy = { roles: [] };
  const deny = authorizeOmegaOperation({ id: "user:bo", roles: [] }, { action: "promote", resource: "release" }, policy);
  await assert.rejects(ledger.record(deny, { recordedAt: "yesterday" }), TypeError);
  await ledger.record(deny, { recordedAt: "2026-09-25T11:00:00+02:00" });
  await ledger.record(deny, { recordedAt: "2026-09-25T09:30:00.000Z" });
  // 11:00+02:00 is 09:00Z, so the 09:30Z entry is newer although it sorts lower as text.
  assert.deepEqual((await ledger.list()).map((e) => e.recordedAt), ["2026-09-25T09:30:00.000Z", "2026-09-25T11:00:00+02:00"]);
});
