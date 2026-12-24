// The text of a GitHub release has a limit. Notes over it go out in a short form that says where the full text is,
// and a release whose short form is too long as well is refused by the plan, so before anything is published.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pushRelease, releasePlanAt } from "../ci/publish/guard.mjs";
import {
  GITHUB_RELEASE_TEXT_MAX,
  PULL_REQUEST_LIST_ROOM,
  RELEASE_NOTES_MAX,
  firstSentence,
  shortChangeset,
} from "./lib/github-release-text.mjs";
import { planRelease } from "./release-plan.mjs";
import { changeset, demoRepoFiles, fixtureRepo } from "./test-fixtures.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "release-plan.mjs");
const REPOSITORY = "future-agi/omega";
const FOLDER = `https://github.com/${REPOSITORY}/tree/v1.0.0/.changeset`;
const plan = (dir) => planRelease({ root: dir, date: "2027-03-01" });
const more = (length) => ` ${"More words about it. ".repeat(Math.ceil(length / 21))}`.trimEnd();

/** A repository with these changesets: the text of each file by name. */
function repoWith(t, texts) {
  const files = Object.fromEntries(
    Object.entries(texts).map(([name, text]) => [
      `.changeset/${name}.md`,
      changeset({ "@omega/demo": "minor" }, text),
    ]),
  );
  const repo = fixtureRepo({
    ...demoRepoFiles(),
    ".github/workflow-policy.json": `${JSON.stringify({ publish: { repository: REPOSITORY } })}\n`,
    ...files,
  });
  t.after(repo.cleanup);
  return repo.dir;
}

test("notes that fit are the notes as they are", (t) => {
  const result = plan(
    repoWith(t, { a: `Added: a thing.${more(2_000)}\n\nUpgrade: nothing to change.` }),
  );
  assert.equal(result.notes, result.fullNotes);
  assert.match(result.notes, /^# 1\.0\.0 \(2027-03-01\)\n\n## Added\n\n- a thing\. More words/);
  assert.equal(
    result.checks.some((check) => check.check === "notes-length"),
    false,
  );
  assert.deepEqual(result.problems, []);
});

test("longer notes go out in the short form, which says where the full text is", (t) => {
  const dir = repoWith(t, {
    a: `Added: a thing.${more(60_000)}\n\nUpgrade: call \`thing()\`. Then restart.`,
    b: `Fixed: a fault.${more(60_000)}\n\nUpgrade: remove the workaround.`,
    b2: "Fixed: a slow start.\n\nUpgrade: nothing to change. The option `wait` stays.",
    b3: "Fixed: a wrong word.\n\nUpgrade: nothing to change.",
    c: `Fixed: another fault.${more(20)}`,
    d: "Security: a check. It reads the name first.\n\nUpgrade: nothing to change.",
  });
  const result = plan(dir);
  assert.ok(result.fullNotes.length > RELEASE_NOTES_MAX);
  assert.deepEqual(result.problems, []);
  assert.equal(
    result.notes,
    `# 1.0.0 (2027-03-01)

This is the short form: the first sentence of each change. The full text is in [the change notes at this tag](${FOLDER}) and in \`release-notes.md\`, attached to this release.

## Added

- a thing. (@future-agi/omega-demo) Upgrade: call \`thing()\`. Then restart.

## Fixed

- a fault. (@future-agi/omega-demo) Upgrade: see the full notes.
- a slow start. (@future-agi/omega-demo) Upgrade: nothing to change. More in the full notes.
- a wrong word. (@future-agi/omega-demo) Upgrade: nothing to change.
- another fault. (@future-agi/omega-demo)

## Security

- a check. It reads the name first. (@future-agi/omega-demo) Upgrade: nothing to change.
`,
  );
  assert.match(result.checks.find((check) => check.check === "notes-length").detail, /short form/);
  assert.deepEqual(pushRelease(result), { version: "1.0.0", notesLinks: [] });

  const written = path.join(dir, "..", `${path.basename(dir)}-full.md`);
  t.after(() => spawnSync("rm", [written]));
  assert.equal(
    spawnSync(process.execPath, [
      SCRIPT,
      "--root",
      dir,
      "--date",
      "2027-03-01",
      "--full-notes",
      written,
    ]).status,
    0,
  );
  assert.equal(readFileSync(written, "utf8"), result.fullNotes);
});

test("when the short form is too long as well, the fixes are counted and not listed", (t) => {
  const dir = repoWith(t, {
    a: "Added: a thing. It is new.\n\nUpgrade: call `thing()`.",
    b: `Fixed: a fault with ${"many words ".repeat(12_000)}and an end.`,
    c: "Fixed: another fault.\n\nUpgrade: remove the workaround.",
    d: "Docs: a page.",
    e: "Security: a check. It reads the name first.",
  });
  const result = plan(dir);
  assert.deepEqual(result.problems, []);
  assert.equal(
    result.notes,
    `# 1.0.0 (2027-03-01)

This is the short form: the first sentence of each change, and only the number of the fixes. The full text is in [the change notes at this tag](${FOLDER}) and in \`release-notes.md\`, attached to this release.

## Added

- a thing. (@future-agi/omega-demo) Upgrade: call \`thing()\`.

## Fixed

- 2 changes, listed in the full notes.

## Security

- a check. It reads the name first. (@future-agi/omega-demo)

## Docs

- 1 change, listed in the full notes.
`,
  );
  assert.match(result.fullNotes, /- another fault\./);
  assert.match(
    result.checks.find((check) => check.check === "notes-length").detail,
    /only the number of the fixes/,
  );
});

test("a release whose shortest form is too long is refused before anything is published", (t) => {
  const dir = repoWith(t, {
    a: `Added: a thing with ${"many words ".repeat(12_000)}and an end.`,
    b: "Fixed: a fault.",
  });
  const result = plan(dir);
  assert.ok(result.notes.length > RELEASE_NOTES_MAX);
  assert.equal(result.checks.find((check) => check.check === "notes-length").result, "fail");
  const reason =
    /the release notes are [\d,]+ characters in their shortest form, and the text of a GitHub release has room for 115,000/;
  assert.match(result.problems.join("\n"), reason);
  assert.match(pushRelease(result).refuse.join("\n"), reason, "a push to main");
  assert.match(releasePlanAt(dir, "1.0.0").planProblems.join("\n"), reason, "a run on a tag");
});

test("room is left for the list of pull requests that GitHub puts behind the notes", () => {
  assert.equal(RELEASE_NOTES_MAX + PULL_REQUEST_LIST_ROOM, GITHUB_RELEASE_TEXT_MAX);
  assert.equal(GITHUB_RELEASE_TEXT_MAX, 125_000);
});

test("the first sentence ends where a person reads its end", () => {
  const rows = [
    ["a thing. More.", "a thing."],
    ["a thing", "a thing"],
    ["works on 1.9.0 and later. More.", "works on 1.9.0 and later."],
    ["`a. B` is read. More.", "`a. B` is read."],
    ['asks "Found KEY. Use it? Enter yes". Enter uses it.', 'asks "Found KEY. Use it? Enter yes".'],
    ["a tool (see A. B) runs. More.", "a tool (see A. B) runs."],
    ["other tools, e.g. Docker, run. More.", "other tools, e.g. Docker, run."],
    ["is it so? `omega` says it. More.", "is it so?"],
    ["reads ./a.md. `b` stays.", "reads ./a.md."],
    ["three things:\n- One. Two.\n- Three.", "three things:\n- One."],
    ["ends here.\n\nMore.", "ends here."],
    ["a sign ` that stays open. More.", "a sign ` that stays open. More."],
  ];
  for (const [text, first] of rows) assert.equal(firstSentence(text), first);
});

test("a Breaking or Security change stays whole", () => {
  for (const label of ["Breaking", "Security"]) {
    const item = { label, summary: "one. Two.", upgrade: "do it. Then this." };
    assert.deepEqual(shortChangeset(item), item);
  }
});
