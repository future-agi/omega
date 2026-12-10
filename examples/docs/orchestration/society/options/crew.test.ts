// The shared crew runs as a plain society: Ana researches, Cy reviews after her, and the helpers read
// the roles and the runs back from the result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runSociety } from "@omega/core";
import { base, CANDIDATES, GOAL, members, runs } from "./crew.ts";

test("the crew: two roles, two members, the review after the research", async () => {
  const result = await runSociety(GOAL, CANDIDATES, {}, base());
  assert.deepEqual(members(result), ["ana=researcher", "cy=reviewer"]);
  assert.deepEqual(runs(result), ["research:ana:done", "review:cy:done"]);
  assert.equal(result.mergedArtifact, "ana finished research\n---\ncy finished review");
});
