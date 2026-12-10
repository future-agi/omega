// The tree examples' charter helper: the goal is its own criterion, and depth is carried as given.
import assert from "node:assert/strict";
import { test } from "node:test";
import { charter } from "./charter.ts";

test("a charter with a depth budget", () => {
  assert.deepEqual(charter("Choose a database", 2), {
    goal: "Choose a database",
    successCriteria: ["Choose a database"],
    budget: { steps: 4, depthRemaining: 2 },
    authorityScope: ["execute", "decompose", "delegate"]
  });
});
