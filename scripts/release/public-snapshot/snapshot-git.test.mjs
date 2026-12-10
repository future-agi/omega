import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assertEmptyDirectory, attributesThatChangeArchives, canonicalIsoDate, commitTree, committerDate, git, initRepository,
  isolatedGitEnv, repositoryFacts, setRef, stageAll,
} from "./snapshot-git.mjs";

function repository() {
  const directory = mkdtempSync(join(tmpdir(), "snapshot-git-"));
  initRepository(directory);
  writeFileSync(join(directory, "a.txt"), "a\n");
  const tree = stageAll(directory);
  const commit = commitTree(directory, tree, { message: "one", date: "2026-10-01T00:00:00Z" });
  setRef(directory, "refs/heads/main", commit);
  return { directory, tree, commit };
}

test("isolatedGitEnv drops inherited repository and identity variables and disables global config", () => {
  const saved = { ...process.env };
  try {
    process.env.GIT_DIR = "/elsewhere";
    process.env.GIT_AUTHOR_NAME = "Someone";
    const env = isolatedGitEnv();
    assert.equal(env.GIT_DIR, undefined);
    assert.equal(env.GIT_AUTHOR_NAME, undefined);
    assert.equal(env.GIT_CONFIG_GLOBAL, "/dev/null");
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  } finally {
    process.env = saved;
  }
});

test("commitTree is deterministic and refuses to run without a fixed date or a message", () => {
  const { directory, tree, commit } = repository();
  try {
    assert.equal(commitTree(directory, tree, { message: "one", date: "2026-10-01T00:00:00Z" }), commit);
    assert.notEqual(commitTree(directory, tree, { message: "one", date: "2026-10-01T00:00:01Z" }), commit);
    assert.throws(() => commitTree(directory, tree, { message: "one" }), /fixed date/);
    assert.throws(() => commitTree(directory, tree, { message: " ", date: "2026-10-01T00:00:00Z" }), /message/);
    assert.equal(git(["log", "-1", "--format=%an <%ae>|%cn <%ce>", commit], { cwd: directory }), "Future AGI <oss@futureagi.com>|Future AGI <oss@futureagi.com>");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("committerDate spells a UTC commit date with Z whichever git printed it, and keeps any other offset", () => {
  // git 2.43 prints "+00:00" for a UTC offset where git 2.49 prints "Z": the receipt must not depend on it.
  assert.equal(canonicalIsoDate("2026-10-01T10:00:00+00:00"), "2026-10-01T10:00:00Z");
  assert.equal(canonicalIsoDate("2026-10-01T10:00:00Z"), "2026-10-01T10:00:00Z");
  assert.equal(canonicalIsoDate("2026-10-01T10:00:00-07:00"), "2026-10-01T10:00:00-07:00");
  assert.equal(canonicalIsoDate("2026-10-01T10:00:00+05:30"), "2026-10-01T10:00:00+05:30");
  const { directory, commit } = repository();
  try {
    assert.equal(committerDate(directory, commit), "2026-10-01T00:00:00Z");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("repositoryFacts reports remotes, unreachable objects and a dirty working tree", () => {
  const { directory, tree } = repository();
  try {
    let facts = repositoryFacts(directory);
    assert.deepEqual(facts.remotes, []);
    assert.deepEqual(facts.unreachable, []);
    assert.deepEqual(facts.status, []);
    assert.equal(facts.commitCount, 1);

    commitTree(directory, tree, { message: "dangling", date: "2026-10-02T00:00:00Z" });
    writeFileSync(join(directory, "b.txt"), "b\n");
    git(["remote", "add", "origin", "https://example.invalid/repo.git"], { cwd: directory });
    facts = repositoryFacts(directory);
    assert.deepEqual(facts.remotes, ["origin"]);
    assert.equal(facts.unreachable.length, 1);
    assert.deepEqual(facts.status, ["?? b.txt"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("attributes that would make git archive differ from the tree are detected", () => {
  const { directory } = repository();
  try {
    assert.deepEqual(attributesThatChangeArchives(directory, "main"), []);
    writeFileSync(join(directory, ".gitattributes"), "docs/ export-ignore\n");
    const tree = stageAll(directory);
    setRef(directory, "refs/heads/main", commitTree(directory, tree, { message: "attrs", date: "2026-10-03T00:00:00Z" }));
    assert.deepEqual(attributesThatChangeArchives(directory, "main"), [".gitattributes"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("assertEmptyDirectory accepts a missing or empty directory and refuses anything else", () => {
  const directory = mkdtempSync(join(tmpdir(), "snapshot-empty-"));
  try {
    assertEmptyDirectory(join(directory, "missing"));
    assertEmptyDirectory(directory);
    writeFileSync(join(directory, "x"), "x");
    assert.throws(() => assertEmptyDirectory(directory), /not empty/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("snapshot repositories never run background maintenance, and packAndVerify leaves a packed, valid store", async () => {
  const { packAndVerify } = await import("./snapshot-git.mjs");
  const { directory } = repository();
  try {
    assert.equal(git(["config", "--local", "gc.auto"], { cwd: directory }), "0");
    assert.equal(git(["config", "--local", "maintenance.auto"], { cwd: directory }), "false");
    packAndVerify(directory);
    assert.match(git(["count-objects", "-v"], { cwd: directory }), /^count: 0$/m);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
