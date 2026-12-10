// Untagged, only the record that names Vega is returned. With a shared tag, the second record is
// reached through the tag's entity node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tags-bridge.ts";

test("a shared tag bridges two records in the graph leg", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.equal(ranked["tags: []"]!.length, 1);
  const tagged = ranked['tags: ["atlas-rollout"]']!;
  assert.equal(tagged.length, 2);
  assert.match(tagged[1]!, /^Budget sign-off comes from finance\.  via=ent:tag:atlas-rollout$/);
});
