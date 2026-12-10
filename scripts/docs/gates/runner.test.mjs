import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { rekey } from "./_rekey.mjs";
import { gateFiles, loadGates, readArrayExport } from "./_runner.mjs";
import { check, found, tree } from "./_fixture.mjs";

const G1 = ["include-tested", "fence-lang", "page-meta", "no-internal-ids", "visible-citations", "model-ids", "redirects", "stubs", "feature-coverage"];
const PAGE = "docs/public-docs/how-to/retry.md";
const BASELINE = "scripts/docs/gates/baseline.json";
const add = (lines) => (page) => `${page}\n${lines.join("\n")}\n`;

test("runner: the clean fixture passes every core check and every G1 gate", (t) => {
  const result = check(tree(t), ["--only", ["include", "verified-by", "citation", "citation-lock", "link", ...G1].join(",")]);
  assert.equal(result.status, 0, JSON.stringify(result.json?.violations ?? result.stderr, null, 2));
  assert.deepEqual(result.json.gates.ran.sort(), [...G1].sort());
  assert.deepEqual(result.json.warnings, []);
});

test("runner: gates run by default, after the core checks; --no-gates skips them", (t) => {
  const root = tree(t, { [PAGE]: add(["Since F-114."]) });
  const all = check(root);
  assert.ok(all.json.checks.includes("no-internal-ids") && all.json.checks.indexOf("link") < all.json.checks.indexOf("no-internal-ids"));
  assert.equal(all.status, 1);
  const core = check(root, ["--no-gates"]);
  assert.equal(core.status, 0, core.stdout);
  assert.equal(core.json.gates, undefined);
});

test("runner: --write-baseline records once; baselined violations pass, new ones still fail", (t) => {
  const root = tree(t, { [PAGE]: add(["Since F-114, see examples/docs/how-to/retry.ts:3."]) });
  const written = check(root, ["--write-baseline"]);
  assert.equal(written.status, 0, written.stdout);
  const baseline = JSON.parse(readFileSync(join(root, BASELINE), "utf8"));
  assert.deepEqual(baseline.files[PAGE]["no-internal-ids/tracker-id"], { "F-114": 1 });
  assert.deepEqual(baseline.files[PAGE]["visible-citations/visible-citation"], { "examples/docs/how-to/retry.ts:3": 1 });
  assert.equal(check(root, ["--only", "no-internal-ids,visible-citations"]).status, 0);
  const again = check(root, ["--write-baseline"]);
  assert.equal(again.status, 2, "the baseline is recorded only once");
  writeFileSync(join(root, PAGE), `${readFileSync(join(root, PAGE), "utf8")}\nSince F-114 again, and W-2.\n`);
  const grown = check(root, ["--only", "no-internal-ids"]);
  assert.deepEqual(found(grown, "no-internal-ids"), [
    [PAGE, "internal-phrase", "Since F-"],
    [PAGE, "tracker-id", "F-114"],
    [PAGE, "tracker-id", "W-2"]
  ]);
  assert.equal(grown.json.gates.baseline.baselined, 2);
});

test("runner: --update-baseline only shrinks; --release ignores the baseline", (t) => {
  const root = tree(t, { [PAGE]: add(["Since F-114.", "Also F-115."]) });
  assert.equal(check(root, ["--write-baseline"]).status, 0);
  writeFileSync(join(root, PAGE), readFileSync(join(root, PAGE), "utf8").replace("Also F-115.", "Also W-9."));
  const stale = check(root, ["--only", "no-internal-ids"]);
  assert.equal(stale.status, 1, "W-9 is new");
  assert.equal(stale.json.gates.baseline.stale, 1, "F-115 is gone");
  const shrunk = check(root, ["--only", "no-internal-ids", "--update-baseline"]);
  assert.equal(shrunk.json.gates.baseline.removed, 1);
  const files = JSON.parse(readFileSync(join(root, BASELINE), "utf8")).files;
  assert.deepEqual(files[PAGE]["no-internal-ids/tracker-id"], { "F-114": 1 }, "W-9 was not added");
  assert.equal(check(root, ["--only", "no-internal-ids", "--release"]).json.violations.length, 3);
});

test("runner: --update-baseline under --only or --paths keeps what it did not check", (t) => {
  const root = tree(t, { [PAGE]: add(["Since F-114, see examples/docs/how-to/retry.ts:3."]), "docs/public-docs/guides/old.md": "# Old\n\nF-7.\n" });
  assert.equal(check(root, ["--write-baseline"]).status, 0);
  const before = readFileSync(join(root, BASELINE), "utf8");
  check(root, ["--only", "no-internal-ids", "--update-baseline"]);
  check(root, ["--paths", "docs/public-docs/index.md", "--update-baseline"]);
  assert.equal(readFileSync(join(root, BASELINE), "utf8"), before, "nothing was fixed, so nothing may be dropped");
  writeFileSync(join(root, PAGE), readFileSync(join(root, PAGE), "utf8").replace("Since F-114, see", "See"));
  const shrunk = check(root, ["--paths", PAGE, "--update-baseline"]);
  assert.equal(shrunk.json.gates.baseline.removed, 2);
  const files = JSON.parse(readFileSync(join(root, BASELINE), "utf8")).files;
  assert.deepEqual(Object.keys(files[PAGE]), ["visible-citations/visible-citation"]);
  assert.deepEqual(files["docs/public-docs/guides/old.md"]["no-internal-ids/tracker-id"], { "F-7": 1 });
});

test("runner: --paths limits the gates to the selected pages", (t) => {
  const root = tree(t, { [PAGE]: add(["Since F-114."]), "docs/public-docs/site/published-slugs.json": JSON.stringify(["gone"]) });
  const selected = check(root, ["--paths", "docs/public-docs/index.md"]);
  assert.equal(selected.status, 0, JSON.stringify(selected.json.violations));
  assert.equal(selected.json.gates.scanned, 1);
  const full = check(root, ["--only", ["include", "verified-by", "citation", "citation-lock", "link", ...G1].join(",")]);
  assert.deepEqual(full.json.violations.map((violation) => violation.code).sort(), ["internal-phrase", "published-slug-lost", "tracker-id"]);
});

test("runner: discovery takes every *.mjs except _*, index.mjs and tests; a module that breaks the contract stops the run", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "omega-gates-contract-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  for (const [name, source] of Object.entries({
    "good.mjs": 'export const gate = { name: "good", check() {} };\n',
    "_helper.mjs": "export const x = 1;\n",
    "index.mjs": "export {};\n",
    "good.test.mjs": "export {};\n",
    "notes.json": "{}\n",
    "noexport.mjs": "export const other = 1;\n",
    "misnamed.mjs": 'export const gate = { name: "other", check() {} };\n',
    "nocheck.mjs": 'export const gate = { name: "nocheck" };\n'
  })) {
    writeFileSync(join(directory, name), source);
  }
  assert.deepEqual(gateFiles(directory), ["good.mjs", "misnamed.mjs", "nocheck.mjs", "noexport.mjs"]);
  assert.equal((await loadGates(["good"], directory))[0].name, "good");
  await assert.rejects(loadGates(["noexport"], directory), /must export `gate`/);
  await assert.rejects(loadGates(["misnamed"], directory), /must be the file name/);
  await assert.rejects(loadGates(["nocheck"], directory), /gate.check must be a function/);
});

test("runner: a site builder whose INCLUDES or pages cannot be read fails loudly, even under --paths", (t) => {
  const computed = check(tree(t, { "docs/public-docs/site/build.mjs": "export const INCLUDES = makeIncludes();\n" }), ["--paths", PAGE, "--only", "no-internal-ids"]);
  assert.equal(computed.status, 1);
  assert.deepEqual(computed.json.violations.map((violation) => violation.code), ["site-unreadable"]);
  const collision = check(tree(t, { "docs/public-docs/cookbook/01-demo.md": "# Clash\n<!-- page: type=meta status=ready -->\n" }), ["--only", "no-internal-ids"]);
  assert.match(collision.json.violations.find((violation) => violation.code === "site-unreadable")?.message ?? "", /two sources build to cookbook\/01-demo/);
});

test("runner: INCLUDES are read from build.mjs as data, without importing the builder", () => {
  const source = readFileSync(fileURLToPath(new URL("../../../docs/public-docs/site/build.mjs", import.meta.url)), "utf8");
  const includes = readArrayExport(source, "INCLUDES");
  assert.ok(Array.isArray(includes) && includes.some((include) => include.from === "examples/cookbook" && include.readmes === true));
  assert.deepEqual(readArrayExport('export const INCLUDES = [\n  // a "comment" ]\n  { from: "a]b", to: \'c\' } /* ] */\n];', "INCLUDES"), [{ from: "a]b", to: "c" }]);
});

test("rekey: a page moved with git mv keeps its baseline entries and its citation-lock shard", (t) => {
  const root = tree(t, { [PAGE]: add(["Since F-114, see examples/docs/how-to/retry.ts:3."]) });
  assert.equal(check(root, ["--only", "citation-lock", "--update-lock", "--lock-file", "docs/citations.lock/"]).status, 0);
  assert.equal(check(root, ["--write-baseline"]).status, 0);
  const moved = "docs/public-docs/how-to/retry-a-model-call.md";
  renameSync(join(root, PAGE), join(root, moved));
  const only = ["--only", "no-internal-ids,visible-citations,citation-lock"];
  assert.equal(check(root, only).status, 1, "before the re-key the moved page's entries are orphaned");
  assert.deepEqual(rekey(root, [[PAGE, moved]]), [`baseline: ${PAGE} -> ${moved}`, `lock: ${PAGE} -> ${moved}`]);
  const after = check(root, only);
  assert.equal(after.status, 0, JSON.stringify(after.json.violations));
  assert.equal(after.json.citationLock.matched, 1);
  assert.equal(existsSync(join(root, "docs/citations.lock", `${PAGE}.json`)), false);
  assert.throws(() => rekey(root, [[moved, moved]]), /already has/);
});
