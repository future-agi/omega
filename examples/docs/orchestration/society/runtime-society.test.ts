// RuntimeSociety forms at most three members, runs each once with a role-framed prompt, drops the
// member that threw, and merges the rest by role confidence, highest first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeSociety } from "@omega/core";
import { main } from "./runtime-society.ts";

test("one round: three formed, one failed, two merged by confidence", async (t) => {
  t.mock.method(console, "log", () => {});
  const round = await main();
  assert.equal(round.ran, true);
  assert.deepEqual(round.contributions.map((entry) => entry.member), ["cy", "ana"]);
  assert.equal(round.merged, "Retry only idempotent requests.\n---\nWrap the call in a retry loop.");
  assert.match(round.summary, /formed 3 members, 2 contributed, 1 skipped/);
});

test("the runner is called once per formed member, and collaborate never throws", async () => {
  const called: string[] = [];
  const round = await new RuntimeSociety().collaborate({
    task: "t",
    members: [{ id: "a", role: "implementer" }, { id: "b", role: "critic" }],
    run: async (memberId, prompt) => {
      called.push(memberId);
      assert.ok(prompt.length > 0);
      throw new Error("down");
    }
  });
  assert.deepEqual(called.sort(), ["a", "b"]);
  assert.equal(round.ran, false);
  assert.equal(round.merged, "");
});
