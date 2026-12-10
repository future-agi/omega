// Tamper evidence, keyless: the keyed file ledger, its signed length anchor and the off-site witness
// are the real ones; the "attacker" edits the files on disk.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tamper.ts";

export const EXPECTED = [
  "recorded: allow web-2.4.0, deny web-2.4.1, allow web-2.5.0",
  "drop the newest entry from the file:",
  "  length_anchor_mismatch: The ledger holds 2 entries but the signed anchor commits to 3; the 1 newest entry was removed (anchored head audit-000000000002-0449eefafa3f)",
  "put back an earlier copy of the ledger and its anchor:",
  "  local check: verifies, 2 entries",
  "  off-site witness: 3 committed, up to audit-000000000002-0449eefafa3f",
  "restored from the full copy: verifies"
];

test("truncation breaks the anchor, and a coordinated rollback is caught only off-site", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.truncated.ok, false);
  if (!result.truncated.ok) {
    assert.equal(result.truncated.firstBreak.reason, "length_anchor_mismatch");
    assert.equal(result.truncated.firstBreak.entryId, "audit-000000000002-0449eefafa3f", "the break names the vanished entry");
  }
  assert.equal(result.rolledBack.ok, true, "ledger and anchor rolled back together verify locally");
  assert.equal(result.witness.kind, "verified");
  assert.equal(result.restored.ok, true);
});

test("a deleted or edited anchor breaks a keyed ledger, and an unwritable witness directory is reported", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { FileOmegaAuditLogStore, authorizeOmegaOperation, recordAuditChainOffsiteWitness } = await import("@omega/core");
  const dir = await mkdtemp(join(tmpdir(), "omega-anchor-edges-"));
  try {
    const key = Buffer.from("docs-example-audit-key-not-a-secret");
    const ledger = join(dir, "audit.json");
    const store = new FileOmegaAuditLogStore(ledger, key);
    const policy = { roles: [] };
    await store.record(authorizeOmegaOperation({ id: "user:ana", roles: [] }, { action: "read", resource: "doc" }, policy));
    const anchor = await readFile(`${ledger}.anchor`, "utf8");
    await writeFile(`${ledger}.anchor`, anchor.replace('"length": 1', '"length": 5'));
    const edited = await new FileOmegaAuditLogStore(ledger, key).verifyChain();
    assert.equal(edited.ok ? "ok" : edited.firstBreak.reason, "length_anchor_mismatch");
    await rm(`${ledger}.anchor`);
    const deleted = await new FileOmegaAuditLogStore(ledger, key).verifyChain();
    assert.equal(deleted.ok ? "ok" : deleted.firstBreak.reason, "length_anchor_mismatch");
    await writeFile(join(dir, "not-a-dir"), "file");
    const recorded = await recordAuditChainOffsiteWitness(join(dir, "not-a-dir"), ledger, "id", key, {
      length: 1,
      headEntryId: "e"
    });
    assert.equal(recorded, undefined, "a witness directory that cannot be written is reported, not thrown");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
