// The template check's arguments: with none it checks every template folder kinds.json names, --template
// picks some, and anything else is refused before a folder is written or the CLI is looked for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readKinds } from "../../packages/hub/src/index.mjs";
import { TEMPLATES, parseArgs } from "./check-scaffolded-templates.mjs";

const names = (list) => list.map((item) => item.template);

test("no arguments checks every template folder, each with a kind kinds.json scaffolds from it", () => {
  const kinds = readKinds();
  const folders = new Set(Object.values(kinds).filter((spec) => typeof spec === "object" && spec !== null).map((spec) => spec.folder));
  assert.deepEqual(names(parseArgs([])), ["base", "mcp", "plugin", "skill"]);
  assert.deepEqual(names(TEMPLATES).sort(), [...folders].sort());
  for (const { template, kind } of TEMPLATES) assert.equal(kinds[kind]?.folder, template, `${kind} is scaffolded from ${template}/`);
});

test("--template picks templates, in the table's order, once each", () => {
  assert.deepEqual(names(parseArgs(["--template", "skill", "--template", "base", "--template", "skill"])), ["base", "skill"]);
  assert.deepEqual(names(parseArgs(["--template", "plugin"])), ["plugin"]);
});

test("an unknown template, a missing value or another argument is refused", () => {
  assert.throws(() => parseArgs(["--template", "agent"]), /^Error: --template takes one of base, mcp, plugin, skill$/);
  assert.throws(() => parseArgs(["--template", "constructor"]), /--template takes one of/);
  assert.throws(() => parseArgs(["--template"]), /--template needs a value/);
  assert.throws(() => parseArgs(["--record"]), /unknown argument --record/);
  assert.throws(() => parseArgs(["base"]), /unknown argument base/);
});
