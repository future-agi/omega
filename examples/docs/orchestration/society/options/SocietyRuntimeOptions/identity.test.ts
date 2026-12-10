// With no societyId the id comes from idGen; clock dates the trace; nowIso replaces the timestamps;
// an explicit quorum replaces the default (half the members, rounded up, plus one, at most the members).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./identity.ts";

test("clock, nowIso, idGen and the policy argument", async () => {
  const result = await main();
  assert.deepEqual(result.generated, {
    societyId: "id-1",
    traceId: "id-18",
    formedAt: "2026-09-25T09:00:04.000Z",
    quorum: 2
  });
  assert.deepEqual(result.labelled, {
    societyId: "sqlite-desk",
    formedAt: "2026-09-25T00:00:00.000Z",
    quorum: 1
  });
});
