// What memory.persistDir, id and verificationMode change.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { standInModel } from "../stand-in-model.ts";
import { main } from "./memory-and-identity.ts";

test("persistDir mounts a durable store; id and verificationMode change only the record", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-docs-harness-memory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const persistDir = join(root, "mind");
  const { fresh, durable, fingerprints } = await main(standInModel([{ content: "ok" }]), persistDir);
  // The directory is created when the agent is; each attempt's record says which memory it had.
  assert.equal(existsSync(persistDir), true);
  assert.deepEqual(fresh.surfaceParityAttestation?.facts.memoryMode, { known: true, value: "in-memory" });
  assert.deepEqual(durable.surfaceParityAttestation?.facts.memoryMode, { known: true, value: "custom" });
  assert.deepEqual([fresh.status, durable.status], ["completed", "completed"]);
  // Same behaviour, different identity: the profile fingerprint differs.
  assert.notEqual(fingerprints[0], fingerprints[1]);
});
