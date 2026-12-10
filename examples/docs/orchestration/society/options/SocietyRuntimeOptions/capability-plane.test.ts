// A CAPABILITY line in Ana's artifact, with "publish": true and a passing test, is registered,
// tested in the sandbox, published and adopted by Cy, who gets it as a callable tool before the
// review; without "publish" it stays private with autoPublish off; a failing test refuses the
// publish; autoAdopt stops the chain earlier; a custom extractor reads a different marker; the
// default library uses the given embedder.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./capability-plane.ts";

test("the capability plane's switches", async () => {
  const result = await main();
  const chain = ["registered_private count_lines", "published_society count_lines", "adopted count_lines by cy"];
  const reviewerGot = ["count_lines, approval always"];
  assert.deepEqual(result.shared, { events: chain, reviewerGot });
  assert.deepEqual(result.stored, [
    "private by ana, parent -",
    "society by ana, parent count_lines:research:ana:v1"
  ], "the private copy, and the society copy that points back at it");
  assert.equal(result.libraryUsedItsEmbedder, true);
  assert.equal(result.defaultLibraryUsedEmbedder, true);
  assert.deepEqual(result.notAsked, { events: chain.slice(0, 1), reviewerGot: [] });
  assert.deepEqual(result.autoPublish, { events: chain, reviewerGot });
  assert.deepEqual(result.failingTest, {
    events: ["registered_private count_lines", "publish_refused count_lines tests_failed"], reviewerGot: []
  });
  assert.deepEqual(result.publishedNotAdopted, { events: chain.slice(0, 2), reviewerGot: [] });
  assert.deepEqual(result.customMarker, { events: chain, reviewerGot });
});
