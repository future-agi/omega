import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./config.ts";

test("decay knobs default per class, override one class at a time, and refuse out-of-range values", async (t) => {
  t.mock.method(console, "log", () => {});
  const { defaults, standard, slower, refused } = await main();
  assert.deepEqual(defaults.retentionBase, { taught: 1, derived: 0.7, operational: 0.4 });
  assert.equal(defaults.citationBoost, 0.25);
  assert.equal(defaults.crowdingPenalty, 0.001);
  assert.equal(defaults.maxUnusedDays, 30);
  assert.equal(Number(standard.toFixed(3)), 0.1, "0.4 halved twice in 14 idle days");
  assert.equal(Number(slower.toFixed(3)), 0.25, "0.5 halved once with a 14-day half-life");
  assert.match(refused, /^MTEMP_INVALID_CONFIG: retentionBase\.taught must be in \(0, 1\]\.$/);
});
