// Every Hub entry, and every template that `omega hub new` writes, installs Omega's packages by their published names.
//
// The code of an entry imports `@omega/<name>`, the name inside this repository. npm's `@omega` scope belongs to an
// unrelated third party, so an entry that is copied out of here must say in its package.json which published package
// stands behind each short name, and no text of it may ask a reader to install a short name.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { checkSelfContained, walk } from "../../packages/hub/src/index.mjs";
import { REPO_ROOT, loadDistribution, publishedNpmName } from "./coordinates.mjs";
import { heldNameUses, lintText } from "./held-text-lint.mjs";

const dist = loadDistribution();
const TEMPLATES = path.join("packages", "hub", "template");
const foldersOf = (parent, file) =>
  readdirSync(path.join(REPO_ROOT, parent), { withFileTypes: true })
    .filter(
      (item) => item.isDirectory() && existsSync(path.join(REPO_ROOT, parent, item.name, file)),
    )
    .map((item) => path.posix.join(...parent.split(path.sep), item.name));
const folders = [...foldersOf("hub", "omega.hub.json"), ...foldersOf(TEMPLATES, "package.json")];

test("there are entries and templates to read", () =>
  assert.ok(folders.length > 25, String(folders.length)));

for (const folder of folders) {
  test(`${folder} names the published package behind each import`, () => {
    const root = path.join(REPO_ROOT, folder);
    const { imports } = checkSelfContained(walk(root), root, folder);
    const names = [
      ...new Set(imports.map((specifier) => specifier.split("/").slice(0, 2).join("/"))),
    ].sort();
    const { dependencies = {} } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    // An entry that also starts Omega's command line runs only in a checkout; installing the rest would not start it.
    const startsCommandLine = walk(root).files.some(
      (file) =>
        /\.m?[jt]s$/.test(file.rel) && readFileSync(file.abs, "utf8").includes('"@omega/cli"'),
    );
    const expected = startsCommandLine
      ? {}
      : Object.fromEntries(names.map((name) => [name, `npm:${publishedNpmName(dist, name)}@^1`]));
    assert.deepEqual(dependencies, expected);
  });

  test(`${folder} sends no reader to a short name`, () => {
    for (const file of ["README.md", "package.json"]) {
      const text = readFileSync(path.join(REPO_ROOT, folder, file), "utf8");
      const found = lintText(`${folder}/${file}`, text, {
        scope: "@future-agi",
        distribution: dist,
      });
      assert.deepEqual(found, [], `${folder}/${file}`);
    }
  });
}

test("the check refuses a short name alone, and another package behind it", () => {
  const manifest = (value) =>
    lintText("hub/x/package.json", JSON.stringify({ dependencies: { "@omega/core": value } }), {
      distribution: dist,
    });
  assert.deepEqual(manifest("npm:@future-agi/omega-core@^1"), []);
  for (const value of [
    "^1",
    "*",
    "npm:@future-agi/omega-memory@^1",
    "npm:@somebody/omega-core@^1",
    "npm:@future-agi/omega-core",
  ])
    assert.notDeepEqual(manifest(value), [], value);
  assert.deepEqual(heldNameUses('npm install "@omega/core@npm:@future-agi/omega-core@^1"'), []);
  for (const line of [
    "npm install @omega/core",
    'npm install "@omega/core@npm:@future-agi/omega-core@^1" @omega/sdk',
    "npm i @omega/core@npm:@somebody/omega-core@1",
  ])
    assert.equal(heldNameUses(line).length, 1, line);
});
