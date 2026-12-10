// The keyless test `omega hub check` runs: every skill folder has a SKILL.md whose frontmatter names
// the folder, says when to use it and carries a license. A skill's test checks its files, not what it
// makes an agent do.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firstSentence, readSkills } from "./skills.ts";

test("every skill names its folder, says when to use it and has a license", () => {
  const skills = readSkills();
  assert.ok(skills.length >= 8, `found ${skills.length} skills`);
  for (const skill of skills) {
    assert.equal(skill.name, skill.folder, `${skill.folder}: name`);
    assert.ok(skill.description.length >= 20, `${skill.folder}: description`);
    assert.equal(skill.license, "Apache-2.0", `${skill.folder}: license`);
  }
  assert.ok(skills.some((skill) => skill.name === "omega-core"));
});

test("a listing line is the description's first sentence", () => {
  assert.equal(firstSentence("Build agents. Use it often."), "Build agents.");
  assert.equal(firstSentence("No period"), "No period");
});
