// The MANIFEST and provenance name the commit the bytes came from: a dirty checkout is refused or
// recorded as dirty, never passed off as its HEAD commit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { provenanceStatement } from "./attest.mjs";
import { buildRelease, sourceState } from "./build-release.mjs";
import { loadDistribution } from "./coordinates.mjs";

const dist = loadDistribution();

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_GLOBAL: path.join(cwd, ".no-global"), GIT_CONFIG_NOSYSTEM: "1" },
    encoding: "utf8"
  }).trim();
}

async function withRepo(run) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-source-state-"));
  try {
    git(dir, "init", "-q");
    await writeFile(path.join(dir, "a.txt"), "one\n");
    git(dir, "add", "a.txt");
    git(dir, "commit", "-q", "-m", "one");
    return await run(dir, git(dir, "rev-parse", "HEAD"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a clean checkout records its HEAD as clean; an edit or a new file makes it dirty", async () => {
  await withRepo(async (repo, head) => {
    assert.deepEqual(await sourceState(repo), { commit: head, tree: "clean" });
    await writeFile(path.join(repo, "a.txt"), "two\n");
    await writeFile(path.join(repo, "b.txt"), "new\n");
    assert.deepEqual(await sourceState(repo), { commit: head, tree: "dirty", changed: 2 });
  });
});

test("--source-commit must be the checkout's HEAD; a tree with no git of its own records it as asserted", async () => {
  await withRepo(async (repo, head) => {
    assert.equal((await sourceState(repo, head.slice(0, 12))).tree, "clean");
    await assert.rejects(sourceState(repo, "f".repeat(40)), /is not the checkout's HEAD/);
  });
  const exported = await mkdtemp(path.join(tmpdir(), "omega-source-export-"));
  try {
    assert.deepEqual(await sourceState(exported, "c".repeat(40)), { commit: "c".repeat(40), tree: "asserted" });
    assert.deepEqual(await sourceState(exported), { commit: "unknown", tree: "unknown" });
  } finally {
    await rm(exported, { recursive: true, force: true });
  }
});

test("build-release refuses a dirty checkout before staging anything, unless --allow-dirty", async () => {
  await withRepo(async (repo) => {
    await writeFile(path.join(repo, "a.txt"), "edited\n");
    const out = path.join(repo, "out");
    await assert.rejects(buildRelease({ repoRoot: repo, out }), /1 uncommitted change\(s\).*--allow-dirty/s);
    // With --allow-dirty it goes on to staging, which fails here only because this repo has no packages.
    await assert.rejects(buildRelease({ repoRoot: repo, out, allowDirty: true }), /packages\/cli\/package\.json|ENOENT/);
  });
});

test("a dirty tree's provenance carries no commit digest and says why", () => {
  const build = { packages: [{ published: "@future-agi/omega", workspace: "@omega/cli", sha512: "ff" }], version: "1.0.0", names: dist.names, sourceCommit: "a".repeat(40), sourceRepository: "https://github.com/future-agi/omega", node: "v22", npm: "10", startedOn: "s", finishedOn: "f", invocationId: "i" };
  const dirty = provenanceStatement({ ...build, sourceTree: "dirty" }, {});
  assert.equal(dirty.predicate.buildDefinition.resolvedDependencies[0].digest, undefined);
  assert.equal(dirty.predicate.buildDefinition.internalParameters.sourceTree, "dirty");
  const clean = provenanceStatement({ ...build, sourceTree: "clean" }, {});
  assert.deepEqual(clean.predicate.buildDefinition.resolvedDependencies[0].digest, { gitCommit: "a".repeat(40) });
  assert.equal(clean.predicate.buildDefinition.internalParameters.sourceTree, "clean");
});
