// askMember: the researcher's question reaches the reviewer and the answer is in the research artifact;
// maxPeerRounds 1: each draft is revised with the peer's reply before it settles. With askMember false and no review: no tool, no review.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./ask-member.ts";

test("members ask each other while they work, and revise with a peer's review", async () => {
  const result = await main();
  assert.deepEqual(result.talk.merged, [
    "Fact 1: WAL mode allows one writer (sqlite.org/wal.html). Fact 2: writers queue on a lock (sqlite.org/lockingv3.html).",
    "Both facts supported, each with a source."
  ]);
  assert.deepEqual(result.talk.askMessages, ["ana -> cy [request]", "cy -> ana [response]"]);
  assert.deepEqual(result.quiet.merged, [
    "Fact 1: unknown. Fact 2: writers queue on a lock.",
    "Fact 1 supported. Fact 2 has no source."
  ]);
  assert.deepEqual(result.quiet.askMessages, []);
});
