// What maxParts and maxEncodedBytes do: omitted limits are the runtime's per-run defaults, a
// fraction is rounded down, and a value that is not a finite number refuses everything.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN,
  OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN,
  createToolMediaAdmissionBudget,
  type ContentPart
} from "@omega/core";
import { main } from "./limits.ts";

test("no limits: 16 parts and 16 MiB", () => {
  const { runDefault } = main();
  assert.deepEqual(runDefault, { maxParts: 16, maxEncodedBytes: 16 * 1024 * 1024, admittedParts: 0, admittedEncodedBytes: 0 });
  assert.deepEqual([OMEGA_TOOL_MEDIA_MAX_PARTS_PER_RUN, OMEGA_TOOL_MEDIA_MAX_ENCODED_BYTES_PER_RUN], [16, 16_777_216]);
});

test("limits are rounded down: 2.9 parts admits two", () => {
  const { rounded, roundedParts } = main();
  assert.deepEqual([rounded.maxParts, rounded.maxEncodedBytes], [2, 120]);
  assert.deepEqual(roundedParts.map((reservation) => reservation.accepted), [true, true, false]);
  const refused = roundedParts[2];
  assert.ok(refused !== undefined && !refused.accepted);
  assert.match(refused.reason, /\(part count\).*3\/2 parts/);
});

test("a limit that is not a finite number becomes 0 and refuses every part", () => {
  const { broken, brokenFirst } = main();
  assert.equal(broken.maxParts, 0);
  assert.equal(brokenFirst.accepted, false);
});

test("maxEncodedBytes counts the parts as JSON, and a part over it is refused", () => {
  const image = (data: string): ContentPart => ({ type: "image", data });
  const budget = createToolMediaAdmissionBudget({ maxParts: 10, maxEncodedBytes: 100 });
  const small = budget.reserve([image("x".repeat(10))]);
  assert.ok(small.accepted);
  // The parts are measured as the JSON array they are kept as.
  assert.equal(small.encodedBytes, JSON.stringify([image("x".repeat(10))]).length);
  const large = budget.reserve([image("y".repeat(200))]);
  assert.ok(!large.accepted);
  assert.match(large.reason, /\(encoded bytes\)/);
});
