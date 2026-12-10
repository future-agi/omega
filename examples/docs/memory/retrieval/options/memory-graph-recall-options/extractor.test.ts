// The built-in extractor links nothing for "k8s upgrade window": only the keyword leg's stem match
// of "upgrade" finds the first record, with no graph entity. The alias extractor maps k8s, kube and
// kubernetes to one entity, and the graph reaches both records.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./extractor.ts";

test("an injected extractor decides which entities the graph links", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.deepEqual(ranked["built-in extractor"], ["Kubernetes upgrades need a change ticket.  via=-"]);
  assert.deepEqual(ranked["aliases-v1"], [
    "Kubernetes upgrades need a change ticket.  via=ent:proper:kubernetes",
    "Our kube nodes run on arm64.  via=ent:proper:kubernetes"
  ]);
});
