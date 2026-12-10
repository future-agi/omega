// The keyless test `omega hub check` runs: every skill in the pack is well formed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { exitCodeFor, readSkills } from "./main.ts";

test("the pack holds three well formed skills", () => {
  const skills = readSkills();
  assert.deepEqual(skills.map((skill) => skill.name), ["close-ticket", "escalations", "refunds"]);
  for (const skill of skills) assert.deepEqual(skill.problems, [], skill.name);
  const refunds = skills.find((skill) => skill.name === "refunds");
  assert.deepEqual(refunds?.triggers, ["refund", "money back"]);
  assert.deepEqual(refunds?.tools, ["lookup_order"]);
});

// The hub contract (5680df78e): an entry whose own check fails exits non-zero. A skill with a problem
// was printed as "problem: ..." and the run exited 0.
test("the run exits non-zero when any skill has a problem", () => {
  const skills = readSkills();
  assert.equal(exitCodeFor(skills), 0);
  assert.equal(exitCodeFor([...skills, { ...skills[0]!, problems: ["no version"] }]), 1);
});
