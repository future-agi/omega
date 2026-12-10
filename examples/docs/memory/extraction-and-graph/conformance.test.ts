import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./conformance.ts";

test("verified, demoted and unverified claims, each counted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "verified: ent:identifier:zx-4410 --requires--> ent:proper:placebo arm, confidence 0.9",
    "demoted: ent:proper:kestrel --co_occurs_with--> ent:proper:placebo arm (claimed requires), confidence 0.8",
    "unverified: ent:identifier:zx-4410 --requires--> ent:noun_phrase:dosing schedule, confidence 0.8",
    '{"relationsClaimed":3,"relationsAdmitted":3,"relationsDemoted":1,"relationsUnverified":1}'
  ]);
  assert.equal(result.ontologyId, "acme-clinical-trials");
  assert.match(result.relations[1]!.demotedReason!, /outside the domain \[compound\]/);
});
