// The Breaking entries under Unreleased are what a reader acts on during an upgrade, so each one stays
// within the docs prose limits (scripts/docs/gates/prose.mjs: 90 words a list item, 40 a sentence).
// `pnpm docs:check` only warns on a long entry; `pnpm docs:check:release` fails on it. The entries are
// the top-level list under `### Breaking`, up to its first `####` sub-section.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "../../../../..");
const CHECKER = join(REPO, "scripts/check-public-docs.mjs");
const CHANGELOG = "CHANGELOG.md";

type Finding = { file: string; line: number; check: string; code: string; message: string };

/** The 1-based lines of the top-level Breaking list under `## Unreleased`, or null without one. */
export function breakingLines(text: string): { first: number; last: number } | null {
  const lines = text.split("\n");
  const unreleased = lines.findIndex((line) => line === "## Unreleased");
  if (unreleased === -1) return null;
  const end = lines.findIndex((line, index) => index > unreleased && /^## /.test(line));
  const stop = end === -1 ? lines.length : end;
  const breaking = lines.findIndex((line, index) => index > unreleased && index < stop && line === "### Breaking");
  if (breaking === -1) return null;
  const next = lines.findIndex((line, index) => index > breaking && /^#{2,4} /.test(line));
  return { first: breaking + 2, last: next === -1 ? stop : next };
}

/** The prose gate's findings on `CHANGELOG.md` in `root`. */
function proseFindings(root: string): Finding[] {
  const run = spawnSync(process.execPath, [CHECKER, "--json", "--only", "prose", "--root", root, "--paths", CHANGELOG], { encoding: "utf8" });
  assert.ok(run.status === 0 || run.status === 1, `check-public-docs exited ${run.status}: ${run.stderr}`);
  const report = JSON.parse(run.stdout) as { checks: string[]; warnings?: Finding[]; violations?: Finding[] };
  assert.deepEqual(report.checks, ["prose"]);
  return [...(report.warnings ?? []), ...(report.violations ?? [])].filter((finding) => finding.file === CHANGELOG && finding.check === "prose");
}

/** The prose findings that fall on a Breaking entry, as `L<line> <code>: <message>`. */
function breakingFindings(root: string): string[] {
  const range = breakingLines(readFileSync(join(root, CHANGELOG), "utf8"));
  assert.ok(range, `${CHANGELOG} has no "### Breaking" under "## Unreleased"`);
  return proseFindings(root)
    .filter((finding) => finding.line >= range.first && finding.line <= range.last)
    .map((finding) => `L${finding.line} ${finding.code}: ${finding.message}`);
}

test("each Breaking entry under Unreleased is within the prose limits", () => {
  const text = readFileSync(join(REPO, CHANGELOG), "utf8");
  const range = breakingLines(text);
  if (range === null) return; // Fresh release: no Unreleased Breaking section yet.
  const entries = text.split("\n").slice(range.first - 1, range.last).filter((line) => line.startsWith("- "));
  assert.ok(entries.length > 0, "the Breaking list has entries");
  assert.deepEqual(breakingFindings(REPO), []);
});

test("known positive: a 95-word Breaking entry is found, one under a sub-section is not counted", () => {
  const root = mkdtempSync(join(tmpdir(), "omega-changelog-breaking-"));
  try {
    const long = Array.from({ length: 95 }, () => "word").join(" ");
    const short = "- `thing` is gone. Use `other` instead.";
    writeFileSync(join(root, CHANGELOG), ["# Changelog", "", "## Unreleased", "", "### Breaking", "", short, `- ${long}.`, "", "#### Sub-section", "", `- ${long}.`, "", "## 2026-01-01", "", `- ${long}.`, ""].join("\n"));
    assert.deepEqual(breakingLines(readFileSync(join(root, CHANGELOG), "utf8")), { first: 6, last: 9 });
    const found = breakingFindings(root);
    assert.equal(found.length, 2, found.join("\n"));
    assert.ok(found.every((line) => line.startsWith("L8 ")), found.join("\n"));
    assert.ok(found.some((line) => / paragraph-too-long: a 95-word list item/.test(line)), found.join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
