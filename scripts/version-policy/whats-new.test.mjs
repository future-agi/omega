// The chat's lines "New" for a release: asked for on the pull request of a release only, right when they are missing, old, too long or
// for another version, and never a reason to stop a publish or an ordinary pull request.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkWhatsNew, readWhatsNew, WHATS_NEW_FILE } from "./lib/whats-new.mjs";
import { workflowJobs, workflowStep } from "./lib/workflow-jobs.mjs";
import { planRelease } from "./release-plan.mjs";
import {
  changeset,
  commit,
  demoRepoFiles,
  fixtureRepo,
  versionPolicy,
  writeFiles,
} from "./test-fixtures.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const file = (list) =>
  `/** Why. */\nexport const WHATS_NEW: Readonly<Record<string, readonly string[]>> = ${JSON.stringify(list, null, 2)};\n\nconst LINES = 3;\n`;
const added = [
  { label: "Fixed", file: ".changeset/a.md" },
  { label: "Added", file: ".changeset/b.md" },
];
const repairs = [
  { label: "Fixed", file: ".changeset/a.md" },
  { label: "Security", file: ".changeset/c.md" },
];
const wrong = (list, changesets = added) =>
  checkWhatsNew(file(list), "1.3.0", changesets).problems.join("\n");

test("the lines of the next release pass, with those of older ones beside them", () => {
  const { problems, detail } = checkWhatsNew(
    file({ "1.3.0": ["A thing that opens", "Another one"], "1.2.0": ["An old thing"] }),
    "1.3.0",
    added,
  );
  assert.deepEqual(problems, []);
  assert.equal(detail, "2 line(s) for 1.3.0");
});

test("missing lines fail a release that brings more than repairs, and name a changeset that is more", () => {
  assert.match(
    wrong({ "1.2.0": ["An old thing"] }),
    /says nothing of 1\.3\.0: .*1 of the 2 pending changesets.*\.changeset\/b\.md/,
  );
  assert.equal(wrong({ "1.2.0": ["An old thing"] }, repairs), "");
  assert.match(checkWhatsNew(file({}), "1.3.0", repairs).detail, /repairs only/);
});

test("old lines, lines for another version and lines that do not fit fail", () => {
  assert.match(
    wrong({ "1.3.0": ["An old thing"], "1.2.0": ["An old thing"] }),
    /was said of an older version/,
  );
  assert.match(
    wrong({ "1.4.0": ["A thing"] }),
    /has lines for 1\.4\.0, and the next release is 1\.3\.0/,
  );
  assert.match(wrong({ "1.3.0": ["x".repeat(49)] }), /at most 48 characters/);
  assert.equal(wrong({ "1.3.0": ["x".repeat(48)] }), "");
  assert.match(wrong({ "1.3.0": [] }), /one to 3 lines/);
  assert.match(wrong({ "1.3.0": ["a", "b", "c", "d"] }), /one to 3 lines/);
  assert.match(wrong({ next: ["A thing"] }), /"next" is no version/);
  assert.match(
    checkWhatsNew("export const OTHER = {};\n", "1.3.0", added).problems.join(),
    /has no list/,
  );
  assert.match(
    checkWhatsNew(file({}).replace("{}", "{\n  // later\n}"), "1.3.0", added).problems.join(),
    /not plain JSON/,
  );
});

test("the plan fails for the lines only when it is asked to, and says how they stand either way", (t) => {
  const repo = fixtureRepo({
    ...demoRepoFiles(),
    [WHATS_NEW_FILE]: file({ "1.2.0": ["An old thing"] }),
  });
  t.after(repo.cleanup);
  writeFiles(repo.dir, {
    "release/version-policy.json": versionPolicy([
      { version: "1.0.0", date: "2026-11-01", commit: repo.base },
      { version: "1.1.0", date: "2026-12-01", commit: repo.base },
      { version: "1.2.0", date: "2027-01-10", commit: repo.base },
    ]),
    ".changeset/add.md": changeset({ "@omega/demo": "minor" }, "Added: a thing."),
  });
  commit(repo.dir, "record the release");
  const plan = (options) => planRelease({ root: repo.dir, date: "2027-03-01", ...options });
  const check = (result) => result.checks.find(({ check: name }) => name === "whats-new");
  const ordinary = plan({});
  assert.deepEqual(ordinary.problems, []);
  assert.equal(check(ordinary).result, "info");
  const release = plan({ needsWhatsNew: true });
  assert.equal(check(release).result, "fail");
  assert.match(release.problems.join("\n"), /says nothing of 1\.3\.0/);
  writeFiles(repo.dir, {
    [WHATS_NEW_FILE]: file({ "1.3.0": ["A thing that opens"], "1.2.0": ["An old thing"] }),
  });
  const ready = plan({ needsWhatsNew: true });
  assert.deepEqual(ready.problems, []);
  assert.equal(check(ready).result, "pass");
});

test("the plan asks for them by itself in the pull request of a release, and nowhere else", (t) => {
  const repo = fixtureRepo({
    ...demoRepoFiles(),
    [WHATS_NEW_FILE]: file({ "1.2.0": ["An old thing"] }),
  });
  t.after(repo.cleanup);
  writeFiles(repo.dir, {
    "release/version-policy.json": versionPolicy([
      { version: "1.0.0", date: "2026-11-01", commit: repo.base },
      { version: "1.1.0", date: "2026-12-01", commit: repo.base },
      { version: "1.2.0", date: "2027-01-10", commit: repo.base },
    ]),
    ".changeset/add.md": changeset({ "@omega/demo": "minor" }, "Added: a thing."),
  });
  commit(repo.dir, "record the release");
  const {
    GITHUB_EVENT_NAME: _event,
    GITHUB_BASE_REF: _base,
    DEFAULT_BRANCH: _branch,
    ...plain
  } = process.env;
  const run = (env) =>
    spawnSync(
      process.execPath,
      [
        path.join(ROOT, "scripts", "version-policy", "release-plan.mjs"),
        "--root",
        repo.dir,
        "--date",
        "2027-03-01",
      ],
      { encoding: "utf8", env: { ...plain, ...env } },
    );
  const release = run({
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_BASE_REF: "main",
    DEFAULT_BRANCH: "main",
  });
  assert.equal(release.status, 1, release.stderr);
  assert.match(release.stdout, /FAIL .*says nothing of 1\.3\.0/);
  for (const env of [
    {},
    { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "develop", DEFAULT_BRANCH: "main" },
    { GITHUB_EVENT_NAME: "push", GITHUB_BASE_REF: "", DEFAULT_BRANCH: "main" },
    { GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "main" },
  ]) {
    const other = run(env);
    assert.equal(other.status, 0, other.stdout);
    assert.match(other.stdout, /whats-new: info \(no line for 1\.3\.0\)/);
  }
});

test("the chat's own list can be read, and the dry-run still names the default branch", () => {
  assert.ok(
    Object.keys(readWhatsNew(readFileSync(path.join(ROOT, WHATS_NEW_FILE), "utf8"))).length > 0,
  );
  const step = workflowStep(
    workflowJobs(
      readFileSync(path.join(ROOT, ".github", "workflows", "version-policy.yml"), "utf8"),
    ).get("api-reports"),
    "Release dry-run",
  );
  assert.match(JSON.stringify(step), /DEFAULT_BRANCH/);
});
