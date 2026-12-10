import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./fs-overrides.ts";

test("overrides apply on top of the home's file and salt; an overridden salt cannot share codes", (t) => {
  const home = mkdtempSync(join(tmpdir(), "omega-fs-pairing-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const before = Date.now();
  const { issued, claimed, lost } = main(home);
  assert.equal(issued.code, "K7PQ2M", "generate is overridden");
  assert.ok(issued.expiresAt >= before + 5 * 60_000 && issued.expiresAt <= Date.now() + 5 * 60_000, "ttlMs is overridden");
  assert.ok(claimed.ok, "a store with no overrides, as omega gateway approve builds, claims the code");
  if (claimed.ok) assert.equal(claimed.record.platformUserId, "42");
  assert.deepEqual(lost, { ok: false, reason: "unknown" });
  assert.ok(existsSync(join(home, "gateway-pairing.json")), "both stores write the home's pairing file");
});
