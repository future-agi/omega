import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isChangesetPath, parseChangeset } from "./changesets.mjs";
import { bumpBetween, bumpRank, bumpVersion, compareVersions, maxBump, parseVersion } from "./semver.mjs";

test("a major bump from 0.x goes to 1.0.0: the major-zero exception is not used", () => {
  assert.equal(bumpVersion("0.4.2", "major"), "1.0.0");
  assert.equal(bumpVersion("1.4.2", "major"), "2.0.0");
  assert.equal(bumpVersion("1.4.2", "minor"), "1.5.0");
  assert.equal(bumpVersion("1.4.2", "patch"), "1.4.3");
  assert.equal(bumpVersion("1.4.2", "none"), "1.4.2");
});

test("a patch of a pre-release is its release; other bumps drop the suffix", () => {
  assert.equal(bumpVersion("2.0.0-rc.1", "patch"), "2.0.0");
  assert.equal(bumpVersion("2.0.0-rc.1", "minor"), "2.1.0");
});

test("versions order as semver item 11 says, build metadata ignored", () => {
  const sorted = ["1.0.0", "1.0.0-rc.1", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.11", "0.9.9"]
    .sort(compareVersions);
  assert.deepEqual(sorted, ["0.9.9", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"]);
  assert.equal(compareVersions("1.2.3+build.7", "1.2.3"), 0);
});

test("bumpBetween names a single bump and refuses anything else", () => {
  assert.equal(bumpBetween("1.2.3", "2.0.0"), "major");
  assert.equal(bumpBetween("1.2.3", "1.3.0"), "minor");
  assert.equal(bumpBetween("1.2.3", "1.2.4"), "patch");
  assert.equal(bumpBetween("1.2.3", "1.2.3"), "none");
  assert.equal(bumpBetween("1.2.3", "1.3.1"), null);
  assert.equal(bumpBetween("1.2.3", "3.0.0"), null);
  assert.equal(bumpBetween("1.2.3", "1.2.2"), null);
});

test("malformed versions and unknown levels throw instead of ranking as none", () => {
  for (const bad of ["1.2", "01.2.3", "v1.2.3", "", null]) assert.throws(() => parseVersion(bad), TypeError);
  assert.throws(() => bumpRank("huge"), /unknown bump level/);
  assert.equal(maxBump([]), "none");
  assert.equal(maxBump(["patch", "major", "minor"]), "major");
});

const known = new Set(["@omega/core", "@omega/sdk", "@omega/cli"]);
const parse = (text, file = ".changeset/a-change.md") => parseChangeset(text, { file, knownPackages: known });

test("a well-formed changeset parses into packages, label, summary and upgrade", () => {
  const result = parse(`---\n"@omega/core": major\n"@omega/sdk": minor\n---\n\nBreaking: createOmega no longer takes legacyTools.\n\nUpgrade: pass tools instead.\n`);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.packages, { "@omega/core": "major", "@omega/sdk": "minor" });
  assert.equal(result.label, "Breaking");
  assert.equal(result.summary, "createOmega no longer takes legacyTools.");
  assert.equal(result.upgrade, "pass tools instead.");
});

test("Breaking and major go together, and a Breaking changeset says how to upgrade", () => {
  assert.match(parse(`---\n"@omega/core": minor\n---\n\nBreaking: x changed.\n\nUpgrade: do y.\n`).errors.join(), /Breaking changeset bumps major/);
  assert.match(parse(`---\n"@omega/core": major\n---\n\nChanged: x changed.\n`).errors.join(), /label the changeset "Breaking:"/);
  assert.match(parse(`---\n"@omega/core": major\n---\n\nBreaking: x changed.\n`).errors.join(), /Upgrade:/);
});

test("front matter problems are reported, not thrown", () => {
  assert.match(parse("no front matter").errors.join(), /starts with a "---" line/);
  assert.match(parse(`---\n"@omega/core": minor\n`).errors.join(), /no closing/);
  assert.match(parse(`---\n"@omega/core": huge\n---\n\nAdded: x.\n`).errors.join(), /patch, minor or major/);
  assert.match(parse(`---\n"@omega/agent-harness": minor\n---\n\nAdded: x.\n`).errors.join(), /not a package the release ships/);
  assert.match(parse(`---\n"@omega/core": minor\n"@omega/core": patch\n---\n\nAdded: x.\n`).errors.join(), /listed twice/);
  assert.match(parse(`---\n---\n\nAdded: x.\n`).errors.join(), /names no package/);
  assert.match(parse(`---\n"@omega/core": minor\n---\n\nWe added x.\n`).errors.join(), /first paragraph must start with/);
  assert.match(parse(`---\n"@omega/core": patch\n---\n\nFixed: x.\n`, ".changeset/Bad Name.md").errors.join(), /lower-case letters/);
});

test("api-compatible annotations need a package from the front matter and a reason", () => {
  const ok = parse(`---\n"@omega/core": minor\n---\n\nChanged: retries is optional.\n\n<!-- api-compatible: @omega/core#ThingOptions.retries - the member became optional, so every old object still type-checks -->\n`);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.compatible, [{ package: "@omega/core", entry: ".", item: "ThingOptions.retries", reason: "the member became optional, so every old object still type-checks" }]);
  const sub = parse(`---\n"@omega/core": minor\n---\n\nChanged: y.\n\n<!-- api-compatible: @omega/core/testing#Fake - a widened parameter type accepts every old argument -->\n`);
  assert.equal(sub.compatible[0].entry, "./testing");
  assert.match(parse(`---\n"@omega/core": minor\n---\n\nChanged: y.\n\n<!-- api-compatible: @omega/core#X - ok -->\n`).errors.join(), /needs a reason/);
  assert.match(parse(`---\n"@omega/core": minor\n---\n\nChanged: y.\n\n<!-- api-compatible: @omega/sdk#X - a widened parameter type accepts every old argument -->\n`).errors.join(), /does not list/);
});

test("only Markdown files directly under .changeset, other than its README, are changesets", () => {
  assert.equal(isChangesetPath(".changeset/add-thing.md"), true);
  assert.equal(isChangesetPath(".changeset/README.md"), false);
  assert.equal(isChangesetPath(".changeset/config.json"), false);
  assert.equal(isChangesetPath(".changeset/nested/x.md"), false);
  assert.equal(isChangesetPath("docs/.changeset/x.md"), false);
});

test("the example changesets the versioning page shows are valid", () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
  const parsed = [
    parseChangeset(read("../examples/added.changeset.md"), { file: ".changeset/added.md", knownPackages: known }),
    parseChangeset(read("../examples/breaking.changeset.md"), { file: ".changeset/breaking.md", knownPackages: known }),
    parseChangeset(read("../examples/compatible.changeset.md"), { file: ".changeset/compatible.md", knownPackages: known })
  ];
  for (const changeset of parsed) assert.deepEqual(changeset.errors, [], changeset.file);
  assert.deepEqual(parsed.map((c) => c.label), ["Added", "Breaking", "Changed"]);
  assert.match(parsed[1].upgrade, /^add `usage:/);
  assert.equal(parsed[2].compatible[0].item, "DefineAgentOptions.instructions");
  assert.equal(parsed[2].compatible[0].package, "@omega/core");
});
