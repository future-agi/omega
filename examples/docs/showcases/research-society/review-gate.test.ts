// Static contract of the actual gate body; no built packages, network or model calls.
// Only reviewFindings is substituted, so incomplete schema-valid model replies are reproducible.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import type { createReviewGate, Verdict } from "./review.ts";

const source = readFileSync(new URL("./review.ts", import.meta.url), "utf8");
const start = source.indexOf("export function createReviewGate(");
assert.notEqual(start, -1);
const body = stripTypeScriptTypes(source.slice(start).replace(/^export /, ""));
const factory = new Function("reviewFindings", `${body}\nreturn createReviewGate;`);

type GateParts = Parameters<typeof createReviewGate>[0];
function fixture(reviews: Verdict[][], findingIds = ["cost", "winter"]) {
  let call = 0;
  const build = factory(async () => reviews[Math.min(call++, reviews.length - 1)]) as
    typeof createReviewGate;
  const parts = {
    provider: { id: "offline-contract" },
    question: "Which option?",
    facets: ["cost", "winter"].map((id) => ({ id, question: id })),
    claims: {
      verifiedClaims: () => findingIds.map((facet) => ({ facet })),
      failures: () => ["find a source and check its quote"]
    }
  } as unknown as GateParts; // only the parts the gate body reads; reviewFindings above stands in for the model
  return build(parts);
}
const accept = (facet: string): Verdict => ({ facet, verdict: "accept", reason: "supported" });
const challenge = (facet: string): Verdict => ({ facet, verdict: "challenge", reason: "find another source" });

test("empty review reopens every facet instead of accepting unreviewed findings", async () => {
  const gate = fixture([[]]);
  assert.equal((await gate.verify()).passed, false);
  assert.deepEqual([...gate.open().keys()], ["cost", "winter"]);
  for (const reason of gate.open().values()) assert.match(reason, /missing.*verdict/i);
});

test("partial review reopens only the missing facet with actionable feedback", async () => {
  const gate = fixture([[accept("cost")]]);
  assert.equal((await gate.verify()).passed, false);
  assert.deepEqual([...gate.open().keys()], ["winter"]);
  assert.match(gate.open().get("winter")!, /explicit.*accept.*challenge/i);
});

test("one explicit acceptance per planned facet passes", async () => {
  const gate = fixture([[accept("winter"), accept("cost")]]);
  assert.equal((await gate.verify()).passed, true);
  assert.equal(gate.open().size, 0);
});

test("a challenge reopens a facet and a later complete review closes it", async () => {
  const gate = fixture([[accept("cost"), challenge("winter")], [accept("cost"), accept("winter")]]);
  assert.equal((await gate.verify()).passed, false);
  assert.match(gate.open().get("winter")!, /find another source/);
  assert.equal((await gate.verify()).passed, true);
  assert.equal(gate.open().size, 0);
});

test("missing findings stay open even when the reviewer accepts that facet", async () => {
  const gate = fixture([[accept("cost"), accept("winter")]], ["cost"]);
  assert.equal((await gate.verify()).passed, false);
  assert.match(gate.open().get("winter")!, /no verified finding.*find a source/);
});

for (const duplicate of [accept("cost"), challenge("cost")]) {
  test(`duplicate ${duplicate.verdict} verdict is rejected, not merged`, async () => {
    const gate = fixture([[accept("cost"), accept("winter"), duplicate]]);
    await assert.rejects(gate.verify(), /duplicate.*cost/i);
  });
}

test("an unknown facet is rejected even alongside complete acceptances", async () => {
  const gate = fixture([[accept("cost"), accept("winter"), accept("unknown")]]);
  await assert.rejects(gate.verify(), /unknown.*unknown/i);
});
