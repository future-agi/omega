// previewChars and generatedAt shape the replay; a transcript that grows past maxTranscriptByteGrowth
// is a warning; a different profile is informational unless requireSameProfile makes it critical.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./compare.ts";

test("replay options and comparison options", async () => {
  const result = await main();
  assert.equal(result.replayPreview, "xxxxxxxxxx...");
  assert.equal(result.replayGeneratedAt, "2026-09-25T09:00:00.000Z");
  assert.equal(result.growthDefault, "passed=true regressed=false []");
  assert.equal(result.growthCapped, "passed=true regressed=true [transcript_growth]");
  assert.equal(result.otherProfile, "passed=true regressed=false []");
  assert.equal(result.sameProfileRequired, "passed=false regressed=true [profile_changed]");
  assert.deepEqual(result.stamped, { generatedAt: "2026-09-25T09:00:00.000Z", metadata: { pr: 512 } });
});
