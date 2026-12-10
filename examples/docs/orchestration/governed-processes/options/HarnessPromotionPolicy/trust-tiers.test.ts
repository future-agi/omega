// The release gate promotes a release whose evidence is at most medium under the default floor, and
// rejects it when releaseTrustTier or minTrustTier asks for strong evidence.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./trust-tiers.ts";

test("raising either tier to strong rejects a medium-evidence release", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.equal(result.defaults, "promote codes=[]");
  assert.equal(result.strongRelease, "reject codes=[weak_only_verification]");
  assert.equal(result.strongFloor, "reject codes=[weak_only_verification]");
});
