// With Cy's lanes scored as failed, learning moves the later research lane to Ana; each switch then
// turns one part of that off or on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./learning.ts";

test("society learning and survival pressure", async () => {
  const result = await main();
  assert.equal(result.evaluated.supportRanBy, "ana");
  assert.deepEqual(result.evaluated.appliedMoves, ["explore cy->ana"]);
  assert.deepEqual(result.evaluated.specialized, ["cy", "cy"]);

  assert.equal(result.proposeOnly.supportRanBy, "cy", "proposed, not applied");
  assert.ok(result.proposeOnly.proposedMoves > 0);
  assert.deepEqual(result.proposeOnly.appliedMoves, []);
  assert.equal(result.fewSamples.proposedMoves, 0, "one sample per record is below minSampleSize 2");
  assert.deepEqual(result.noFlags.specialized, []);
  assert.deepEqual(result.flagsOff.specialized, []);

  assert.deepEqual(result.toolGap.toolNeed, [], "no tool was registered, so the need is only recorded");
  assert.deepEqual(result.toolGap.toolNeedRecorded, ["fetch_pdf", "fetch_pdf"]);
  assert.deepEqual(result.toolGapRealized.toolNeed, ["fetch_pdf", "fetch_pdf"]);
  assert.deepEqual(result.toolGapRealized.toolNeedRecorded, []);
  assert.deepEqual(result.toolGapOff.toolNeed, []);
  assert.deepEqual(result.toolGapOff.toolNeedRecorded, []);
  assert.deepEqual(result.lessonUngated.lessons, ["proposal"]);
  assert.deepEqual(result.lessonGated.lessons, ["endorsed"]);

  assert.deepEqual(result.survival.culled, ["cy"]);
  assert.deepEqual(result.survival.offspring, ["ana:offspring:1:1"]);
  assert.deepEqual(result.survivalNoOffspring.offspring, []);
  assert.deepEqual(result.survivalLenient.culled, [], "nobody is at risk below a fitness of 0");
});
