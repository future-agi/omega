// CHANGELOG-only private-package entries must reach both the plan and the notes,
// without manufacturing a package changeset or changing version policy.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { planRelease } from "./release-plan.mjs";
import { commitTree } from "./lib/tree.mjs";
import { changelogEntries } from "./lib/changelog.mjs";
import { changeset, commit, demoRepoFiles, fixtureRepo, versionPolicy, writeFiles } from "./test-fixtures.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "release-plan.mjs");
const DATE = "2027-03-01";
const changelog = (entries) => `# Changelog\n\n## Unreleased\n\n### Breaking\n\n#### Realtime\n\n${entries.map((entry) => `- ${entry}`).join("\n")}\n`;

function realtimeEntries() {
  // Read the actual accepted prose, not a surrogate changeset. Each marker must
  // identify a whole entry; a reader that only counts them cannot pass this test.
  const lines = readFileSync(path.resolve(HERE, "../../CHANGELOG.md"), "utf8").split("\n");
  return [
    "stops there, before it serves",
    "Missing media source",
    "calls `stop()` on the binding",
    "media sources: none required"
  ].map((phrase) => {
    const matches = lines.filter((line) => line.startsWith("- ") && line.includes(phrase));
    assert.equal(matches.length, 1, `one actual realtime entry for ${phrase}`);
    return matches[0].slice(2);
  });
}

function pgVectorEntry() {
  // Independent expected body from the accepted prose, not the reader being tested.
  const lines = readFileSync(path.resolve(HERE, "../../CHANGELOG.md"), "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith("- `PgVectorMemoryStore` in `ann` mode"));
  assert.ok(start >= 0, "actual PgVectorMemoryStore entry exists");
  const end = lines.findIndex((line, index) => index > start && /^(?:- |#{2,4} )/.test(line));
  const body = lines.slice(start, end === -1 ? undefined : end).join("\n").trimEnd().slice(2);
  assert.equal(body.split("\n").filter((line) => line.startsWith("  - ")).length, 3, "all three existing follow-up bullets");
  for (const instruction of ["Above that, it sets", "Each setting is a `SET LOCAL`", "Because the read runs its own transaction"]) assert.ok(body.includes(instruction));
  return body;
}

function assertEntries(result, entries) {
  assert.deepEqual(result.changelogEntries, entries);
  assert.equal(result.changelogBreakingEntries, entries.length);
  for (const entry of entries) assert.ok(result.notes.includes(`- ${entry}\n`), `notes include the complete entry: ${entry}`);
}

test("actual CHANGELOG-only realtime entries reach first-release plan and written notes with zero changesets", (t) => {
  const entries = realtimeEntries();
  const repo = fixtureRepo({ ...demoRepoFiles(), "CHANGELOG.md": changelog(entries) });
  t.after(repo.cleanup);
  const result = planRelease({ root: repo.dir, date: DATE });
  assert.deepEqual(result.problems, []);
  assert.equal(result.version, "1.0.0");
  assert.equal(result.bump, "first");
  assert.equal(result.changesets, 0);
  assert.equal(result.breakingChangesets, 0);
  assertEntries(result, entries);
  const json = path.join(repo.dir, "plan.json");
  const notes = path.join(repo.dir, "notes.md");
  const cli = spawnSync(process.execPath, [SCRIPT, "--root", repo.dir, "--date", DATE, "--json", json, "--notes", notes], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assertEntries(JSON.parse(readFileSync(json, "utf8")), entries);
  assert.equal(readFileSync(notes, "utf8"), result.notes);
  assertEntries(planRelease({ tree: commitTree(repo.dir, repo.base), date: DATE }), entries);
});

test("complete multiline CHANGELOG reader retains actual pgvector instructions", () => {
  const entry = pgVectorEntry();
  assert.deepEqual(changelogEntries(changelog([entry])).entries, [entry]);
});

test("CHANGELOG reader preserves paragraphs and fenced examples without counting their bullets or headings", (t) => {
  const body = [
    "Use the updated configuration.",
    "  Continued on the next line.",
    "",
    "  Keep this follow-up paragraph and its example:",
    "",
    "  ````text",
    "## Example heading, not a release",
    "### Example heading, not a label",
    "- An example, not another entry",
    "  ```",
    "  ````"
  ].join("\n");
  const text = changelog([body]) + "\n#### Another topic\n\n- A second entry.\n\n### Added\n\n- Not a breaking entry.\n\n## Released\n\n### Breaking\n\n- Already released.\n";
  assert.deepEqual(changelogEntries(text).entries, [body, "A second entry."]);
  assert.deepEqual(changelogEntries(text.replace(/\n/g, "\r\n")).entries, [body, "A second entry."]);
  const repo = fixtureRepo({ ...demoRepoFiles(), "CHANGELOG.md": text });
  t.after(repo.cleanup);
  const notes = [
    `# 1.0.0 (${DATE})`,
    "",
    "## Breaking",
    "",
    "### CHANGELOG.md",
    "",
    "#### Realtime",
    "",
    `- ${body}`,
    "",
    "#### Another topic",
    "",
    "- A second entry.",
    ""
  ].join("\n");
  for (const result of [planRelease({ root: repo.dir, date: DATE }), planRelease({ tree: commitTree(repo.dir, repo.base), date: DATE })]) {
    assert.deepEqual(result.problems, []);
    assert.equal(result.changesets, 0);
    assertEntries(result, [body, "A second entry."]);
    assert.equal(result.notes, notes);
  }
  writeFiles(repo.dir, { "CHANGELOG.md": text.replace(/\n/g, "\r\n") });
  const crlf = planRelease({ root: repo.dir, date: DATE });
  assert.deepEqual(crlf.problems, []);
  assertEntries(crlf, [body, "A second entry."]);
  assert.equal(crlf.notes, notes);
});

test("complete multiline CHANGELOG entries reach first-release plan, written notes and commit-tree planning", (t) => {
  const entries = [...realtimeEntries(), pgVectorEntry()];
  const repo = fixtureRepo({ ...demoRepoFiles(), "CHANGELOG.md": changelog(entries) });
  t.after(repo.cleanup);
  const result = planRelease({ root: repo.dir, date: DATE });
  assert.deepEqual(result.problems, []);
  assert.equal(result.version, "1.0.0");
  assert.equal(result.changesets, 0);
  assertEntries(result, entries);
  const json = path.join(repo.dir, "plan.json"), notes = path.join(repo.dir, "notes.md");
  const cli = spawnSync(process.execPath, [SCRIPT, "--root", repo.dir, "--date", DATE, "--json", json, "--notes", notes], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assertEntries(JSON.parse(readFileSync(json, "utf8")), entries);
  assert.equal(readFileSync(notes, "utf8"), result.notes);
  assertEntries(planRelease({ tree: commitTree(repo.dir, repo.base), date: DATE }), entries);
});

test("multiline entries keep their groups, whole-body deduplication and continuation links", (t) => {
  const first = "Use the updated memory configuration.";
  const covered = `${first}\n  Keep the documented defaults.`;
  const pending = `${first}\n  - Review [the upgrade guide](docs/upgrade.md).\n  - Keep the transaction boundary.`;
  const repo = fixtureRepo({
    ...demoRepoFiles(),
    "CHANGELOG.md": changelog([covered]) + `\n#### Memory\n\n- ${pending}\n`,
    ".changeset/demo.md": changeset({ "@omega/demo": "major" }, `Breaking: ${first}\n\nUpgrade: Keep the documented defaults.`),
    ".github/workflow-policy.json": { publish: { repository: "example-org/omega" } },
    "docs/upgrade.md": "# Upgrading\n"
  });
  t.after(repo.cleanup);
  const result = planRelease({ root: repo.dir, date: DATE });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.changelogEntries, [covered, pending]);
  assert.equal(result.changelogBreakingEntries, 2);
  assert.equal(result.notes, [
    `# 1.0.0 (${DATE})`,
    "",
    "## Breaking",
    "",
    `- ${first} (@future-agi/omega-demo) Upgrade: Keep the documented defaults.`,
    "",
    "### CHANGELOG.md",
    "",
    "#### Memory",
    "",
    `- ${first}`,
    "  - Review [the upgrade guide](https://github.com/example-org/omega/blob/v1.0.0/docs/upgrade.md).",
    "  - Keep the transaction boundary.",
    ""
  ].join("\n"));
  assert.equal(planRelease({ tree: commitTree(repo.dir, repo.base), date: DATE }).notes, result.notes);
});

test("CHANGELOG-only notes do not create a version bump or waive the Breaking-major check", (t) => {
  const repo = fixtureRepo(demoRepoFiles());
  t.after(repo.cleanup);
  const entries = realtimeEntries();
  writeFiles(repo.dir, {
    "release/version-policy.json": versionPolicy([{ version: "1.0.0", date: "2026-11-01", commit: repo.base }]),
    "CHANGELOG.md": changelog(entries)
  });
  const noBump = planRelease({ root: repo.dir, date: DATE });
  assert.equal(noBump.version, null);
  assert.equal(noBump.notes, null);
  assert.equal(noBump.changesets, 0);
  assert.deepEqual(noBump.changelogEntries, entries);
  assert.equal(noBump.checks.find((check) => check.check === "breaking-bumps-major").result, "fail");
  writeFiles(repo.dir, { ".changeset/demo.md": changeset({ "@omega/demo": "minor" }, "Added: a demo option.") });
  const minor = planRelease({ root: repo.dir, date: DATE });
  assert.equal(minor.version, "1.1.0");
  assert.equal(minor.checks.find((check) => check.check === "breaking-bumps-major").result, "fail");
  writeFiles(repo.dir, { ".changeset/demo.md": changeset({ "@omega/demo": "major" }, "Breaking: the demo option changes.\n\nUpgrade: use the new option.") });
  const major = planRelease({ root: repo.dir, date: DATE });
  assert.equal(major.version, "2.0.0");
  assert.deepEqual(major.problems, []);
  assertEntries(major, entries);
  assert.ok(major.notes.includes("the demo option changes. (@future-agi/omega-demo) Upgrade: use the new option."));
});

test("maintenance notes omit CHANGELOG entries already shipped on that line", (t) => {
  const shipped = "The old option is removed.";
  const repo = fixtureRepo({ ...demoRepoFiles(), "CHANGELOG.md": changelog([shipped]) });
  t.after(repo.cleanup);
  writeFiles(repo.dir, {
    "release/version-policy.json": versionPolicy([
      { version: "1.0.0", date: "2026-11-01", commit: repo.base },
      { version: "2.0.0", date: "2027-01-01", commit: repo.base }
    ]),
    ".changeset/security.md": changeset({ "@omega/demo": "patch" }, "Security: validate the session before use.")
  });
  commit(repo.dir, "record releases and the security fix");
  const result = planRelease({ root: repo.dir, line: "1", date: DATE });
  assert.deepEqual(result.problems, []);
  assert.equal(result.version, "1.0.1");
  assert.deepEqual(result.changelogEntries, []);
  assert.equal(result.changelogBreakingEntries, 0);
  assert.ok(!result.notes.includes(shipped));
  assert.ok(result.notes.includes("validate the session before use."));
});

test("package maintenance filtering matches complete bodies and consumes each shipped copy once", (t) => {
  const first = "Use the updated memory configuration.";
  const shipped = `${first}\n  - Keep the original transaction boundary.`;
  const changed = `${first}\n  - Use the updated transaction boundary.`;
  const file = "packages/studio/CHANGELOG.md";
  const repo = fixtureRepo({
    ...demoRepoFiles(),
    "packages/studio/package.json": { name: "@omega/studio", version: "0.0.1", private: true },
    [file]: changelog([shipped])
  });
  t.after(repo.cleanup);
  writeFiles(repo.dir, {
    "release/version-policy.json": versionPolicy([
      { version: "1.0.0", date: "2026-11-01", commit: repo.base },
      { version: "2.0.0", date: "2027-01-01", commit: repo.base }
    ]),
    ".changeset/security.md": changeset({ "@omega/demo": "patch" }, "Security: validate the session before use.")
  });
  const released = planRelease({ root: repo.dir, line: "1", date: DATE });
  assert.deepEqual(released.problems, []);
  assert.equal(released.packageChangelogBreakingEntries, 0);
  assert.ok(!released.notes.includes(first));
  writeFiles(repo.dir, { [file]: changelog([changed, shipped, shipped]) });
  const pending = planRelease({ root: repo.dir, line: "1", date: DATE });
  assert.equal(pending.changelogBreakingEntries, 0);
  assert.equal(pending.packageChangelogBreakingEntries, 2);
  assert.ok(pending.notes.includes(`### @future-agi/omega-studio (${file})\n\n#### Realtime\n\n- ${changed}\n- ${shipped}\n`));
  assert.equal(pending.notes.split(`- ${shipped}\n`).length - 1, 1);
  assert.equal(pending.version, "1.0.1");
  assert.equal(pending.checks.find((check) => check.check === "breaking-bumps-major").result, "fail");
});

for (const fence of ["````", "~~~~"]) {
  for (const heading of ["## Example heading, not a release", "### Example heading, not a label"]) {
    test(`package maintenance retains changed instructions after fenced ${heading} (${fence})`, (t) => {
      const shipped = [
        "Use the updated memory configuration.",
        "",
        `  ${fence}text`,
        heading,
        `  ${fence.slice(0, 3)}`,
        "#### Example topic, not a group",
        "- An example, not another entry",
        "  Keep the original transaction boundary.",
        `  ${fence}`,
        "",
        "Keep this continuation after the example."
      ].join("\n");
      const changed = shipped.replace("Keep the original transaction boundary.", "Use the updated transaction boundary.");
      const file = "packages/studio/CHANGELOG.md";
      const packageChangelog = (entries) => changelog(entries).replace("## Unreleased", "## [Unreleased]");
      const repo = fixtureRepo({
        ...demoRepoFiles(),
        "packages/studio/package.json": { name: "@omega/studio", version: "0.0.1", private: true },
        [file]: packageChangelog([shipped])
      });
      t.after(repo.cleanup);
      writeFiles(repo.dir, {
        "release/version-policy.json": versionPolicy([
          { version: "1.0.0", date: "2026-11-01", commit: repo.base },
          { version: "2.0.0", date: "2027-01-01", commit: repo.base }
        ]),
        ".changeset/security.md": changeset({ "@omega/demo": "patch" }, "Security: validate the session before use.")
      });
      const released = planRelease({ root: repo.dir, line: "1", date: DATE });
      assert.deepEqual(released.problems, []);
      assert.equal(released.packageChangelogBreakingEntries, 0);
      assert.ok(!released.notes.includes("Use the updated memory configuration."));
      const text = packageChangelog([changed, shipped, shipped]);
      assert.deepEqual(changelogEntries(text, { section: "[Unreleased]" }).entries, [changed, shipped, shipped]);
      writeFiles(repo.dir, { [file]: text });
      const head = commit(repo.dir, "change an instruction after a fenced heading");
      for (const pending of [planRelease({ root: repo.dir, line: "1", date: DATE }), planRelease({ root: repo.dir, tree: commitTree(repo.dir, head), line: "1", date: DATE })]) {
        assert.equal(pending.changelogBreakingEntries, 0);
        assert.equal(pending.packageChangelogBreakingEntries, 2);
        assert.ok(pending.notes.includes(`### @future-agi/omega-studio (${file})\n\n#### Realtime\n\n- ${changed}\n- ${shipped}\n`));
        assert.equal(pending.notes.split(`- ${changed}\n`).length - 1, 1);
        assert.equal(pending.notes.split(`- ${shipped}\n`).length - 1, 1);
        assert.equal(pending.version, "1.0.1");
        assert.equal(pending.checks.find((check) => check.check === "breaking-bumps-major").result, "fail");
        assert.equal(pending.problems.length, 2);
      }
    });
  }
}

test("maintenance filtering compares complete multiline bodies and does not waive a changed instruction", (t) => {
  const shipped = pgVectorEntry();
  const repo = fixtureRepo({ ...demoRepoFiles(), "CHANGELOG.md": changelog([shipped]) });
  t.after(repo.cleanup);
  writeFiles(repo.dir, {
    "release/version-policy.json": versionPolicy([
      { version: "1.0.0", date: "2026-11-01", commit: repo.base },
      { version: "2.0.0", date: "2027-01-01", commit: repo.base }
    ]),
    ".changeset/security.md": changeset({ "@omega/demo": "patch" }, "Security: validate the session before use.")
  });
  const result = planRelease({ root: repo.dir, line: "1", date: DATE });
  assert.deepEqual(result.problems, []);
  assert.equal(result.version, "1.0.1");
  assert.deepEqual(result.changelogEntries, []);
  assert.ok(!result.notes.includes(shipped));
  const changed = `${shipped}\n  - Review the updated configuration before upgrading.`;
  writeFiles(repo.dir, { "CHANGELOG.md": changelog([changed]) });
  const pending = planRelease({ root: repo.dir, line: "1", date: DATE });
  assertEntries(pending, [changed]);
  assert.equal(pending.version, "1.0.1", "the reader does not manufacture a major bump");
  assert.equal(pending.checks.find((check) => check.check === "breaking-bumps-major").result, "fail");
});
