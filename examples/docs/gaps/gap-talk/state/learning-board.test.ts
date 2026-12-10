// The learning board: topic match by substring, a team's own posts excluded, most recent first, a
// who-knows-what index and a rendered block for a model's input.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLearningBoard } from "@omega/core";
import { main } from "./learning-board.ts";

test("relevant, expertsFor and render", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { board } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "search reads 2: lp2, lp1",
    "who knows about the tax API: payments, search",
    "Learnings shared by the society so far:\n- [pitfall] the tax API rejects lowercase country codes (payments)"
  ]);
  assert.equal(board.relevant().length, 3, "no topic matches every post");
  assert.equal(board.relevant({ limit: 1 })[0]!.id, "lp3", "most recent first");
  assert.equal(board.render({ topic: "nothing-matches" }), "", "no hits renders nothing");
});

test("an injected clock and id generator order and name posts", () => {
  let t = 100;
  const board = createLearningBoard({ clock: () => (t -= 10), idgen: () => `L${t}` });
  board.post({ text: "a", topic: "x" });
  board.post({ text: "b", topic: "x" });
  assert.deepEqual(board.relevant().map((p) => p.text), ["a", "b"], "a higher clock sorts first");
  assert.deepEqual(board.all().map((p) => p.id), ["L100", "L90"]);
});
