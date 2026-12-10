import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./validation.ts";

test("createBitemporalEnvelope defaults coverage and refuses backwards or unanchored envelopes", async (t) => {
  t.mock.method(console, "log", () => {});
  const outcomes = await main();
  const minimal = JSON.parse(outcomes["minimal"]!);
  assert.equal(minimal.coverage, "observed", "coverage defaults to observed");
  assert.equal("validTo" in minimal, false, "an omitted validTo stays open");
  assert.equal("invalidatedAt" in minimal, false);
  assert.equal(minimal.protocol, "omega-memory-temporal/v1");
  assert.equal(outcomes["validTo before validFrom"], "MTEMP_INVALID_INTERVAL");
  assert.equal(outcomes["invalidatedAt before recordedAt"], "MTEMP_INVALID_INTERVAL");
  assert.equal(outcomes["supersededBy alone"], "MTEMP_INVALID_ENVELOPE");
  assert.equal(outcomes["unparseable validFrom"], "MTEMP_INVALID_TIMESTAMP");
});
