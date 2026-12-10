// CLOUD-ONLY corpus. No network, dependencies, fixtures edits or expected-failure wrappers.
// Verbatim predecessor provenance is checked on every run against the sha256 recorded below from the pinned commits,
// and against Git as well wherever those commits are in the object store. A public clone holds only its own commits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { changelogEntries, changelogEntryRecords, changelogFormatProblems, structuralLines } from "./lib/changelog.mjs";
import { historicalCases, generatedCases, linkMaskCases, unlistedHeadingCases } from "./fixtures/fence-cases.mjs";
import { scan, projection, record, EXPECTED } from "./fixtures/fence-oracle.mjs";
import { classifiedDifferences } from "./fixtures/fence-divergences.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(HERE, "../..");
const PREDECESSOR = "77d96706a952cd9ac7c7d371b0fdda978fb3d8eb";
const CORPUS = "5f16c119e3c7229869da86d8fc2349306ded375f";
// sha256 of each pinned source, recorded from the objects of the two commits above.
const PINNED = Object.freeze({
  // PREDECESSOR:scripts/version-policy/lib/changelog.mjs, the whole file: fixtures/changelog-77d96706a9.mjs
  sharedChangelog: "89a2881a23f6a12d3a61e419b20e1851ba80a1dff4ec1bbcf3be22df53f6e2e5",
  // PREDECESSOR:scripts/version-policy/release-plan.mjs, the whole file
  releasePlan: "2fd86c89fabfb2122b1b879a1fd57ff8e5fbf6699768d92fea3226989e62cf15",
  // lines 410-457 of that file: fixtures/package-notes-77d96706a9.mjs
  packageNotes: "d9a6e327808ba3981548d405ed95d888d84f283c1b7df7fe83b2c053a078ca7d",
  // the CORPUS:CHANGELOG.md entries the historical cases quote (quotedEntries): fixtures/changelog-entries-5f16c119e3.txt
  corpusEntries: "c74313c0e5f6eba6101dcfaa361e960ded7955a439f3517cfa111fb61a9baeef",
  // the `git ls-tree -r CORPUS` rows of its changelog files (corpusListing): mode, blob id and path of each
  corpusListing: "62d3f6dac7c2c36dc20d6ee410a19d8266f950183693fbc0a3cd44edc213f9ae",
});
const CHANGELOG_FILE = /(?:^|\/)CHANGELOG\.md$|^\.changeset\/[^/]+\.md$/;
const git = (...args) => execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
const hasCommit = (sha) => {
  try { execFileSync("git", ["-C", ROOT, "cat-file", "-e", `${sha}^{commit}`], { stdio: "ignore" }); return true; } catch { return false; }
};
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const load = (name) => readFileSync(path.join(HERE, name), "utf8");
const sharedSource = load("fixtures/changelog-77d96706a9.mjs");
const packageSource = load("fixtures/package-notes-77d96706a9.mjs");
const corpusEntries = load("fixtures/changelog-entries-5f16c119e3.txt");
// The lines of a CHANGELOG.md that historicalCases quotes, in file order: the four realtime entries and the pgvector
// entry with its nested items. From CORPUS:CHANGELOG.md these are the bytes of fixtures/changelog-entries-5f16c119e3.txt.
function quotedEntries(rootText) {
  const lines = rootText.split("\n");
  const picked = new Set(["stops there, before it serves", "Missing media source", "calls `stop()` on the binding", "media sources: none required"]
    .map((s) => lines.findIndex((l) => l.startsWith("- ") && l.includes(s))));
  const pgStart = lines.findIndex((l) => l.startsWith("- `PgVectorMemoryStore` in `ann` mode"));
  assert.ok(pgStart >= 0 && !picked.has(-1), "every quoted entry is in the file");
  let pgEnd = lines.findIndex((l, i) => i > pgStart && /^(?:- |#{2,4} )/.test(l));
  if (pgEnd < 0) pgEnd = lines.length;
  while (pgEnd > pgStart + 1 && lines[pgEnd - 1].trim() === "") pgEnd--; // blank lines after the entry are not quoted
  for (let i = pgStart; i < pgEnd; i++) picked.add(i);
  return [...picked].sort((a, b) => a - b).map((i) => lines[i]).join("\n") + "\n";
}
// The `git ls-tree -r` rows of a commit's changelog files, the files the real-tree stage reads.
const corpusListing = (ref) => git("ls-tree", "-r", ref).split("\n").filter((row) => CHANGELOG_FILE.test(row.slice(row.indexOf("\t") + 1))).join("\n") + "\n";
// Only the test-side adapter adds exports; fixture source is entirely verbatim.
const shared = Function(`${sharedSource.replaceAll("export function ", "function ")}\nreturn { structuralLines, changelogEntries };`)();
const legacy = Function(`const PACKAGE_HEADINGS = ["Unreleased", "[Unreleased]"];\n${packageSource}\nreturn { unreleasedBreaking, byFirstLine };`)();
const currentMask = structuralLines;
const labels = ["Breaking", "Added"];
const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const swapLabels = (text) => text.split("\n").map((line) => line.trim() === "### Breaking" ? line.replace("Breaking", "Added") : line.trim() === "### Added" ? line.replace("Added", "Breaking") : line).join("\n");

function snapshots(text) {
  const expectedScan = scan(text), { lines, visible } = expectedScan;
  const prodMask = currentMask(lines), oldMask = shared.structuralLines(lines);
  assert.deepEqual(prodMask, visible, "production fence mask equals the independently counted rule");
  const result = { current: {}, shared: {}, package: {}, expected: {}, oldMask, visible };
  for (const label of labels) {
    const expected = projection(lines, visible, { label });
    const actual = changelogEntryRecords(text, { headings: ["Unreleased", "[Unreleased]"], label });
    assert.deepEqual(actual, { found: expected.found, entries: expected.entries }, `${label}: independent record oracle`);
    // The string API must be an exact projection for each alias, not just one consumer.
    for (const section of ["Unreleased", "[Unreleased]"]) {
      const want = projection(lines, visible, { headings: [section], label });
      assert.deepEqual(changelogEntries(text, { section, label }), { found: want.found, entries: want.entries.map((e) => e.body) });
    }
    result.current[label] = { ...actual, bounds: projection(lines, prodMask, { label }).bounds };
    result.expected[label] = expected;
    const old = projection(lines, oldMask, { label });
    const section = old.found ? lines[old.bounds[0]].trim().slice(3) : "Unreleased";
    assert.deepEqual(shared.changelogEntries(text, { section, label }), { found: old.found, entries: old.entries.map((e) => e.body) }, "verbatim shared predecessor, with metadata-only adapter");
    result.shared[label] = old;
    const raw = projection(lines, lines, { label });
    const items = legacy.unreleasedBreaking(label === "Breaking" ? text : swapLabels(text));
    result.package[label] = { found: raw.found, bounds: raw.bounds, entries: items.map((e) => {
      const original = label === "Breaking" ? e.text : swapLabels(e.text);
      return { topic: e.topic, ...record(original) };
    }) };
  }
  const unclosed = changelogFormatProblems(text, { headings: ["Unreleased", "[Unreleased]"] }).filter((p) => p.includes("unterminated fence"));
  assert.equal(unclosed.length, expectedScan.unterminated === null ? 0 : 1, "unterminated fences fail loudly exactly once");
  if (unclosed.length) assert.ok(unclosed[0].startsWith(`CHANGELOG.md:${expectedScan.unterminated + 1}:`));
  return result;
}
function differences(row) {
  const now = snapshots(row.text), then = snapshots(row.shipped ?? row.text);
  return classifiedDifferences(row, now, then, legacy).map((item) => ({
    ...item, before: digest(item.before), after: digest(item.after),
    reasons: item.reasons.map((reason) => ({ ...reason, reason: EXPECTED[reason.key] }))
  }));
}

for (const row of unlistedHeadingCases) test(`${row.id}: unrelated markers cannot excuse an unlisted H1 difference`, () => {
  assert.throws(() => differences(row), /unlisted now package divergence/);
});

test("differential rejects injected differences even on an input with a justified fence divergence", () => {
  const row = { id: "sensitivity/tilde-with-example-item", text: linkMaskCases[1].text.replace("  [literal]", "- Example item, not an entry\n  [literal]") };
  const now = snapshots(row.text), then = snapshots(row.text);
  assert.ok(classifiedDifferences(row, now, then, legacy).some((item) => item.predecessor === "package"));
  for (const side of ["now", "then"]) for (const field of ["body", "topic", "text"]) {
    const injectedNow = structuredClone(now), injectedThen = structuredClone(then);
    const snapshot = side === "now" ? injectedNow : injectedThen;
    snapshot.current.Breaking.entries[0][field] += " INJECTED UNLISTED DIFFERENCE";
    assert.throws(() => classifiedDifferences(row, injectedNow, injectedThen, legacy), /unlisted/);
  }
});

test("B5 differential fixtures are verbatim extracts with pinned source provenance", () => {
  // Every run: each fixture is, byte for byte, the extract whose sha256 was recorded from its pinned commit.
  assert.equal(sha256(sharedSource), PINNED.sharedChangelog, "fixtures/changelog-77d96706a9.mjs is the recorded lib/changelog.mjs");
  assert.equal(sha256(packageSource), PINNED.packageNotes, "fixtures/package-notes-77d96706a9.mjs is the recorded release-plan.mjs extract");
  assert.equal(sha256(corpusEntries), PINNED.corpusEntries, "fixtures/changelog-entries-5f16c119e3.txt is the recorded CHANGELOG.md extract");
  assert.equal(quotedEntries(corpusEntries), corpusEntries, "the fixture holds exactly the lines the historical cases quote");
  // Wherever a pinned commit is present, it holds what was recorded, and each fixture is still its verbatim extract.
  if (hasCommit(PREDECESSOR)) {
    const changelog = git("show", `${PREDECESSOR}:scripts/version-policy/lib/changelog.mjs`);
    assert.equal(sha256(changelog), PINNED.sharedChangelog);
    assert.equal(sharedSource, changelog);
    const releasePlan = git("show", `${PREDECESSOR}:scripts/version-policy/release-plan.mjs`);
    assert.equal(sha256(releasePlan), PINNED.releasePlan);
    assert.equal(packageSource, releasePlan.split("\n").slice(409, 457).join("\n") + "\n");
  }
  if (hasCommit(CORPUS)) {
    assert.equal(git("rev-parse", `${CORPUS}^{commit}`).trim(), CORPUS);
    assert.equal(sha256(corpusListing(CORPUS)), PINNED.corpusListing);
    assert.equal(corpusEntries, quotedEntries(git("show", `${CORPUS}:CHANGELOG.md`)));
  }
});

test("real tree, all repair/review fixtures and Cartesian fences differ only for enumerated rules", (t) => {
  const output = process.env.B5_DIFFERENTIAL_OUT;
  if (output) mkdirSync(output, { recursive: true });
  // The real changelog data: the commit under test, always, and the pinned corpus as well wherever its commit is present.
  const realTrees = ["HEAD", ...(hasCommit(CORPUS) ? [CORPUS] : [])];
  const summary = { predecessor: PREDECESSOR, corpus: CORPUS, realTrees, expectedReasons: EXPECTED, realFiles: 0, realDifferences: 0, historicalCases: 0, repair4cCases: 0, generatedCases: 0, expectedDifferences: 0, reasons: {}, predecessors: {} };
  const recordRows = (rows) => {
    for (const row of rows) {
      summary.expectedDifferences++;
      summary.predecessors[row.predecessor] = (summary.predecessors[row.predecessor] ?? 0) + 1;
      for (const r of row.reasons) summary.reasons[r.key] = (summary.reasons[r.key] ?? 0) + 1;
      if (output) {
        const chunk = String(Math.floor((summary.expectedDifferences - 1) / 5000)).padStart(4, "0");
        appendFileSync(path.join(output, `differences-${chunk}.jsonl`), JSON.stringify(row) + "\n");
      }
    }
  };
  for (const tree of realTrees) {
    // The pinned corpus is the recorded one: the same changelog files, each with the same blob.
    if (tree === CORPUS) assert.equal(sha256(corpusListing(CORPUS)), PINNED.corpusListing, "the pinned corpus is the recorded one");
    const files = git("ls-tree", "-r", "--name-only", tree).trim().split("\n").filter((f) => CHANGELOG_FILE.test(f));
    assert.ok(files.includes("CHANGELOG.md") && files.includes("packages/cli/CHANGELOG.md") && files.some((f) => f.startsWith(".changeset/")), tree);
    for (const file of files) {
      const text = git("show", `${tree}:${file}`);
      const rows = differences({ id: `real/${tree}/${file}`, text });
      summary.realFiles++;
      summary.realDifferences += rows.length;
      if (rows.length && output) writeFileSync(path.join(output, "real-differences.json"), JSON.stringify({ tree, file, rows, snapshots: snapshots(text) }, null, 2));
      // STOP at the first real-data mismatch, before synthetic comparisons or acceptance.
      assert.deepEqual(rows, [], `STOP: real-data differences in ${tree}:${file}`);
    }
  }
  const run = (row, kind) => {
    // CRLF and trailing whitespace are independent dimensions, with preserved source inputs too.
    for (const [variant, apply] of [["lf", (s) => s], ["crlf", (s) => s.replace(/\n/g, "\r\n")], ["trailing", (s) => s.replace(/\n/g, " \t\n")], ["crlf-trailing", (s) => s.replace(/\n/g, " \t\r\n")]]) {
      const item = { ...row, id: `${row.id}/${variant}`, text: apply(row.text), shipped: row.shipped === null || row.shipped === undefined ? null : apply(row.shipped) };
      recordRows(differences(item));
      summary[kind]++;
    }
  };
  // The historical cases quote entries of CORPUS:CHANGELOG.md, which the fixture holds verbatim.
  assert.equal(sha256(corpusEntries), PINNED.corpusEntries, "fixtures/changelog-entries-5f16c119e3.txt is the recorded CHANGELOG.md extract");
  for (const row of historicalCases(corpusEntries)) run(row, "historicalCases");
  for (const row of linkMaskCases) run(row, "repair4cCases");
  assert.equal(summary.repair4cCases, 8, "both link-mask fixtures in four whitespace forms");
  for (const row of generatedCases()) run(row, "generatedCases");
  assert.equal(summary.historicalCases, 176, "all 44 historical fixtures in four whitespace forms");
  assert.equal(summary.generatedCases, 147472, "full Cartesian product plus four empty-section controls in four whitespace forms");
  if (output) writeFileSync(path.join(output, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  t.diagnostic(JSON.stringify(summary));
});
