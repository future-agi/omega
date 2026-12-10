import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { CHECKER, found, tree, warned } from "./_fixture.mjs";
import { addedLines } from "./changelog-currency.mjs";

const GATE = "changelog-currency";
const sort = (rows) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

const SURFACE = (names) => `export const PUBLIC_SDK_VALUE_EXPORTS = [\n${names.map((name) => `  ${JSON.stringify(name)}`).join(",\n")}\n] as const;\n`;
const OPTIONS = (fields) => JSON.stringify({ types: [{ id: "RunAgentOptions", name: "RunAgentOptions", fields }] }, null, 2);
const FAMILIES = (families) => JSON.stringify({ families: families.map((family) => ({ family })) }, null, 2);
const SURFACE_FILES = {
  "packages/sdk/src/surface.ts": SURFACE(["runAgent", "tool"]),
  "scripts/docs/options-types.json": OPTIONS(["maxTurns", "signal"]),
  "scripts/docs/cli-reference.report.json": FAMILIES(["run"]),
  "CHANGELOG.md": "# Changelog\n"
};

/** git in the fixture, isolated from the user's and the system's configuration. */
function git(root, args) {
  const result = spawnSync("git", ["-C", root, "-c", "user.name=Docs Test", "-c", "user.email=docs@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "init.defaultBranch=main", ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" }
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function repository(t) {
  const root = tree(t, SURFACE_FILES);
  git(root, ["init", "-q"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  return root;
}

/** The surface change every test makes: one export swapped, one field swapped, one family added. */
function changeSurface(root) {
  writeFileSync(join(root, "packages/sdk/src/surface.ts"), SURFACE(["createOmega", "runAgent"]));
  writeFileSync(join(root, "scripts/docs/options-types.json"), OPTIONS(["signal", "timeoutMs"]));
  writeFileSync(join(root, "scripts/docs/cli-reference.report.json"), FAMILIES(["deploy", "run"]));
}

/** The checker with the base-ref environment under the test's control. */
function run(root, args = [], env = {}) {
  const result = spawnSync(process.execPath, [CHECKER, "--root", root, "--json", "--only", GATE, ...args], {
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1", GITHUB_BASE_REF: "", OMEGA_DOCS_BASE_REF: "", ...env }
  });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    // the assertions print the output
  }
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

const ALL = [
  ["packages/sdk/src/surface.ts", "changelog-missing", "sdk-export:+createOmega"],
  ["packages/sdk/src/surface.ts", "changelog-missing", "sdk-export:-tool"],
  ["scripts/docs/options-types.json", "changelog-missing", "option-field:+RunAgentOptions.timeoutMs"],
  ["scripts/docs/options-types.json", "changelog-missing", "option-field:-RunAgentOptions.maxTurns"],
  ["scripts/docs/cli-reference.report.json", "changelog-missing", "cli-family:+deploy"]
];

test("changelog-currency: outside a git checkout it notes that and checks nothing (the clean fixture passes)", (t) => {
  const result = run(tree(t));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(warned(result, GATE), []);
  assert.ok(result.json.gates.notes.some((note) => note.startsWith("changelog-currency: not a git checkout")), JSON.stringify(result.json.gates.notes));
});

test("changelog-currency: an uncommitted surface change without a changelog entry warns (known positive); an entry naming it clears it", (t) => {
  const root = repository(t);
  assert.deepEqual(warned(run(root), GATE), [], "no change, nothing to say");
  changeSurface(root);
  const development = run(root);
  assert.equal(development.status, 0);
  assert.deepEqual(found(development, GATE), []);
  assert.deepEqual(sort(warned(development, GATE)), sort(ALL));
  assert.equal(development.json.warnings.find((warning) => warning.detail.key === "sdk-export:+createOmega").line, 2, "reported at the name");
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## 2026-09-24\n\n- Added `createOmega` and `omega deploy`; removed `tool`.\n- `RunAgentOptions`: `timeoutMs` replaces `maxTurns`.\n");
  assert.deepEqual(warned(run(root), GATE), []);
});

test("changelog-currency: warn-only under --release (a note, never a violation), and only on full runs", (t) => {
  const root = repository(t);
  changeSurface(root);
  const release = run(root, ["--release"]);
  assert.equal(release.status, 0, JSON.stringify(release.json?.violations));
  assert.deepEqual(found(release, GATE), []);
  assert.ok(release.json.gates.notes.some((note) => note.includes("warn-only until the owner decides") && note.includes("5 surface change(s)")), JSON.stringify(release.json.gates.notes));
  const paths = run(root, ["--paths", "docs/public-docs/index.md"]);
  assert.deepEqual(warned(paths, GATE), []);
});

test("changelog-currency: a pull request compares against the merge base with its target; a target not in the clone is noted", (t) => {
  const root = repository(t);
  git(root, ["checkout", "-q", "-b", "feature"]);
  changeSurface(root);
  git(root, ["commit", "-q", "-am", "change the surface"]);
  assert.deepEqual(warned(run(root), GATE), [], "committed: nothing differs from HEAD");
  assert.deepEqual(sort(warned(run(root, [], { OMEGA_DOCS_BASE_REF: "main" }), GATE)), sort(ALL));
  assert.deepEqual(sort(warned(run(root, [], { GITHUB_BASE_REF: "main" }), GATE)), sort(ALL), "origin/main is absent, so main is used");
  const shallow = run(root, [], { GITHUB_BASE_REF: "release" });
  assert.deepEqual(warned(shallow, GATE), []);
  assert.ok(shallow.json.gates.notes.some((note) => note.includes("GITHUB_BASE_REF=release names no commit")), JSON.stringify(shallow.json.gates.notes));
});

test("changelog-currency: added lines count repeats", () => {
  assert.deepEqual(addedLines("a\nb\n", "a\nb\nb\nc\n"), ["b", "c"]);
  assert.deepEqual(addedLines(null, "x"), ["x"]);
});
