// Off: the DX117 record ranks below slot 2 (equal scores follow the content-hash tie-break). On: slot 2 (every second slot, seeded by rank 1 only) goes to it,
// because it shares the rare word dx117 with rank 1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lexical-association.ts";

test("lexicalAssociation gives a periodic slot to a record linked to the head by a rare word", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  const off = ranked["lexicalAssociation: false"]!;
  const on = ranked["lexicalAssociation: true"]!;
  assert.ok(off.findIndex((line) => /DX117 was shipped back/.test(line)) > 1); // not already in the slot the association fills
  assert.equal(on[0], off[0]);
  assert.match(on[1]!, /^2\.70  DX117 was shipped back after the outage report\.  \(shares dx117, the, outage\)$/);
  assert.equal(on.length, off.length);
});
