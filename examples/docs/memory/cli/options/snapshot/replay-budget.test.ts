// --top-k keeps the best-ranked records; --context-budget drops records past the token estimate and
// says how many it left out, even when none fits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./replay-budget.ts";

const recalled = (stdout: string) => stdout.split("\n").filter((line) => line.startsWith("- [mem:")).length;

test("replay top-k and context budget", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs } = await main();
  const [all, topK, budget] = runs.slice(4);
  assert.equal(recalled(all!.stdout), 3);
  assert.equal(recalled(topK!.stdout), 1);
  assert.match(topK!.stdout, /Deploys need the staging smoke test first\./, "the best-ranked record");
  assert.equal(recalled(budget!.stdout), 0, "no record fits a 12-token budget");
  assert.match(budget!.stdout, /Memory context:\nOmitted memories due to budget: 3/);
});
