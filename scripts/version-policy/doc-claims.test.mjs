// Fix round 6, findings 2 and 3: what the version-policy docs name is real. Every repository path
// they cite exists (a procedure step named a script no ref had), and every member path the public
// versioning page gives as "the path the check prints" is one: a note under it waives a change of
// that member in the committed report that declares it (the page once named
// `#OmegaClientOptions.retry.maxAttempts`, and OmegaClientOptions had no `retry`).
//
// The examples are stable items, but not every stable item is declared in a stable report: what
// `@omega/sdk` re-exports from `@omega/core` is declared in core's evolving or experimental reports
// and is stable through the SDK's floor (lib/stability.mjs). A note names the entry point that
// declares the item, since that is the report the check reads, so this test follows the note to that
// report and asks the floors for the item's tier.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { assessApiChanges, reportKey } from "./lib/api-assessment.mjs";
import { diffReports } from "./lib/api-diff.mjs";
import { parseReport } from "./lib/api-report-model.mjs";
import { parseChangeset } from "./lib/changesets.mjs";
import { REPO_ROOT, STABILITY_FILE, entryIndex, readJson } from "./lib/policy.mjs";
import { computeFloors, itemTier } from "./lib/stability.mjs";
import { apiReport } from "./test-fixtures.mjs";
import { collectBlocks, normalizeOutput, runCommand } from "../check-doc-outputs.mjs";
import { toLines } from "../check-public-docs.mjs";

const DOCS = ["docs/maintainers/VERSION-POLICY.md", "api-reports/README.md", ".changeset/README.md", "docs/public-docs/help/versioning.md"];
const VERSIONING = "docs/public-docs/help/versioning.md";
const EXAMPLES = "scripts/version-policy/examples";
// A repository path: directories, then a file with an extension; never a placeholder (`<N>`, `*`).
const REPO_PATH = /(?<=^|[\s`(:])((?:\.?[A-Za-z0-9_-]+\/)+[A-Za-z0-9_.-]+\.(?:mjs|cjs|js|ts|tsx|json|md|yml|yaml|sh|py|toml|lock))(?=$|[\s`),:;#])/gm;
const read = (file) => readFileSync(path.join(REPO_ROOT, file), "utf8");

test("every repository path the version-policy docs cite exists", () => {
  const missing = [];
  let cited = 0;
  for (const doc of DOCS) {
    for (const [, file] of read(doc).matchAll(REPO_PATH)) {
      cited += 1;
      // A build output (`packages/cli/dist/index.js`) is not committed; its package is.
      const built = /^(packages\/[^/]+)\/dist\//.exec(file);
      const exists = built ? existsSync(path.join(REPO_ROOT, built[1], "package.json")) : existsSync(path.join(REPO_ROOT, file)) || existsSync(path.join(REPO_ROOT, path.dirname(doc), file));
      if (!exists) missing.push(`${doc}: ${file}`);
    }
  }
  assert.ok(cited >= 50, `the docs cite ${cited} paths; the pattern no longer reads them`);
  assert.deepEqual(missing, []);
});

const COMPATIBLE_EXAMPLE = `${EXAMPLES}/compatible.changeset.md`;
const ITEM = String.raw`[A-Za-z_$][\w$]*(?:\.[^\x60\s]+)?`;

/** The `api-compatible` items the versioning page and the example changesets name: { package, entry, item, where }. */
function namedItems() {
  const items = [];
  for (const name of readdirSync(path.join(REPO_ROOT, EXAMPLES)).filter((file) => file.endsWith(".md"))) {
    const file = `${EXAMPLES}/${name}`;
    for (const note of parseChangeset(read(file), { file }).compatible) items.push({ ...note, where: file });
  }
  // On the page a bare `#Name.path` belongs to the compatible example above it, and names an item of
  // the entry point that example's note names; `<package>[/<entry>]#Name.path` names its own.
  const [example] = parseChangeset(read(COMPATIBLE_EXAMPLE), { file: COMPATIBLE_EXAMPLE }).compatible;
  assert.ok(example, `${COMPATIBLE_EXAMPLE} carries an api-compatible note`);
  const page = read(VERSIONING);
  for (const [, item] of page.matchAll(new RegExp(String.raw`\x60#(${ITEM})\x60`, "g"))) items.push({ package: example.package, entry: example.entry, item, where: VERSIONING });
  for (const [, packageName, subpath, item] of page.matchAll(new RegExp(String.raw`\x60(@[a-z0-9-]+\/[a-z0-9-]+)((?:\/[a-z0-9./-]+)?)#(${ITEM})\x60`, "g"))) {
    items.push({ package: packageName, entry: subpath ? `.${subpath}` : ".", item, where: VERSIONING });
  }
  return items;
}

/** Every report the stability file lists, parsed, keyed like `entryIndex`, and the floors over them. */
function committedReports(entries) {
  const reports = new Map();
  for (const [key, record] of entries) reports.set(key, { ...record, report: existsSync(path.join(REPO_ROOT, record.file)) ? parseReport(read(record.file)) : null });
  return { reports, floors: computeFloors(reports) };
}

const widen = (line) => line.replace(/;$/, " | undefined;");

test("every member path the versioning page names is a path the check prints, and a note on it is used", () => {
  const stability = readJson(REPO_ROOT, STABILITY_FILE);
  const entries = entryIndex(stability);
  const { reports, floors } = committedReports(entries);
  const items = namedItems();
  assert.ok(items.some((i) => i.item.includes(".") && i.where === VERSIONING), "the page names a member path");
  for (const { package: packageName, entry, item, where } of items) {
    const key = reportKey(packageName, entry);
    const record = entries.get(key);
    assert.ok(record, `${where}: ${packageName} ${entry} is an entry point`);
    const report = reports.get(key).report;
    assert.ok(report, `${where}: ${record.file} is committed`);
    const [name, ...rest] = item.split(".");
    // Stable in its own report, or through a stable entry point's floor (lib/stability.mjs).
    const tier = itemTier(record.tier, floors.get(key), name);
    assert.equal(tier, "stable", `${where}: #${item} is an example of a stable item (${packageName} ${entry} is ${record.tier})`);
    const declaration = report.declarations.get(name);
    assert.ok(declaration?.exported, `${where}: ${record.file} exports ${name}`);
    if (!rest.length) continue;
    assert.equal(declaration.statements.length, 1, `${where}: #${item}: pick an example declared by one statement`);
    const [statement] = declaration.statements;
    const member = statement.body?.members.get(rest.join("."));
    assert.ok(member, `${where}: #${item} is not a member path of ${name} in ${record.file}; its members are ${[...(statement.body?.members.keys() ?? [])].slice(0, 12).join(", ")}`);
    // Widen the member's type, as the example note does, and ask the check what it prints.
    const lines = statement.code.split("\n");
    const last = member.lines.at(-1);
    assert.match(lines[last], /;$/, `${where}: #${item}: pick a member whose type ends on its own line`);
    const before = parseReport(apiReport(packageName, [statement.code]));
    const after = parseReport(apiReport(packageName, [lines.map((line, index) => (index === last ? widen(line) : line)).join("\n")]));
    assert.deepEqual(diffReports(before, after).map((f) => `${f.change} ${f.item}`), [`changed ${item}`], `${where}: #${item}`);
    // Judged at the item's tier, as the gate judges it with the floors: the note turns a major into a minor.
    const side = (parsed) => new Map([[key, { ...record, tier, report: parsed }]]);
    const judged = new Map([[key, { ...record, tier }]]);
    const note = { package: packageName, entry, item, reason: "the type widened, so every caller still compiles" };
    const assessed = assessApiChanges({ entries: judged, before: side(before), after: side(after), compatible: [note] });
    assert.deepEqual(assessed.unusedAnnotations, [], `${where}: a note on #${item} waives that change`);
    assert.equal(assessed.needed.get(packageName), "minor", `${where}: #${item}`);
    const unnoted = assessApiChanges({ entries: new Map([[key, { ...record, tier }]]), before: side(before), after: side(after), compatible: [] });
    assert.equal(unnoted.needed.get(packageName), "major", `${where}: #${item}: without the note the change of a stable item needs a major`);
  }
});

// A change that adds exports changes the committed API reports, and the stability summary on the versioning
// page went stale twice that way where only docs:outputs, a whole-site run, saw it. This runs that one block
// the way docs:outputs does (scripts/check-doc-outputs.mjs), so test:version-policy fails in the same change.
test("the versioning page's stability summary shows what the command prints from the committed API reports", async () => {
  const problems = [];
  const blocks = collectBlocks(REPO_ROOT, VERSIONING, read(VERSIONING), (line, code, message) => problems.push(`${line} ${code}: ${message}`));
  assert.deepEqual(problems, []);
  const summary = blocks.filter((block) => block.command.startsWith("node scripts/version-policy/stability-summary.mjs "));
  assert.equal(summary.length, 1, "the page shows one stability summary block");
  const run = await runCommand(REPO_ROOT, summary[0]);
  assert.equal(run.code, 0, run.stderr || run.spawnError);
  assert.deepEqual(
    normalizeOutput(summary[0].body),
    normalizeOutput(toLines(run.stdout)),
    `${VERSIONING}:${summary[0].line} is stale; rewrite it with node scripts/check-doc-outputs.mjs --fix --paths ${VERSIONING}`
  );
});
