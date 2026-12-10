import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import {
  byteContentIdentity,
  captureRunProvenance,
  completeRunProvenance,
  gitRepositoryIdentity,
  harnessSourceIdentity,
  omegaBinaryIdentity,
  RUN_PROVENANCE_KIND,
} from "./run-provenance.mjs";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function git(repoDir, args, encoding = "utf8") {
  const result = spawnSync("git", ["-C", repoDir, "--no-pager", ...args], { encoding });
  assert.equal(result.status, 0, result.stderr?.toString() || result.error?.message);
  return result.stdout;
}

function initializeRepository(repoDir) {
  mkdirSync(repoDir);
  git(repoDir, ["init", "-q"]);
  writeFileSync(resolve(repoDir, "tracked.txt"), "base\n");
  git(repoDir, ["add", "tracked.txt"]);
  git(repoDir, [
    "-c",
    "user.name=Provenance Test",
    "-c",
    "user.email=provenance@example.invalid",
    "commit",
    "-qm",
    "base",
  ]);
}

test("hashes only the tracked Git diff while dirty includes untracked files", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-run-provenance-git-"));
  try {
    const repoDir = resolve(root, "repo");
    initializeRepository(repoDir);

    const clean = gitRepositoryIdentity(repoDir);
    assert.equal(clean.dirty, false);
    assert.equal(clean.trackedDiffSha256, sha256(Buffer.alloc(0)));

    writeFileSync(resolve(repoDir, "untracked.txt"), "not part of the tracked diff\n");
    const untracked = gitRepositoryIdentity(repoDir);
    assert.equal(untracked.dirty, true);
    assert.equal(untracked.trackedDiffSha256, clean.trackedDiffSha256);

    const trackedSecret = "TRACKED_DIFF_SECRET_MUST_NOT_BE_EMBEDDED";
    writeFileSync(resolve(repoDir, "tracked.txt"), `${trackedSecret}\n`);
    const modified = gitRepositoryIdentity(repoDir);
    const diff = git(repoDir, [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--no-indent-heuristic",
      "--diff-algorithm=myers",
      "--unified=3",
      "--inter-hunk-context=0",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--submodule=short",
      "--ignore-submodules=none",
      "--binary",
      "--full-index",
      modified.head,
      "--",
    ], null);
    assert.equal(modified.trackedDiffSha256, sha256(diff));
    assert.equal(JSON.stringify(modified).includes(trackedSecret), false);

    git(repoDir, ["add", "tracked.txt"]);
    assert.equal(gitRepositoryIdentity(repoDir).trackedDiffSha256, modified.trackedDiffSha256);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uses a stable harness source set and resolves regular Omega binaries", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-run-provenance-source-"));
  try {
    const harnessDir = resolve(root, "harness");
    const binDir = resolve(root, "bin");
    mkdirSync(harnessDir);
    mkdirSync(binDir);
    writeFileSync(resolve(harnessDir, "runner.mjs"), "export const runner = 1;\n");
    writeFileSync(resolve(harnessDir, "helper.mjs"), "export const helper = 1;\n");
    writeFileSync(resolve(harnessDir, "runner.test.mjs"), "ignored test revision 1\n");
    writeFileSync(resolve(harnessDir, "capture.fixture.txt"), "ignored capture revision 1\n");
    writeFileSync(resolve(harnessDir, "package.json"), "{\"type\":\"module\"}\n");
    writeFileSync(resolve(harnessDir, "package-lock.json"), "{\"lockfileVersion\":3}\n");
    writeFileSync(resolve(harnessDir, "model-sandbox.Dockerfile"), "FROM scratch\n");

    const source = harnessSourceIdentity(harnessDir);
    assert.equal(source.sourceFileCount, 5);
    writeFileSync(resolve(harnessDir, "runner.test.mjs"), "ignored test revision 2\n");
    writeFileSync(resolve(harnessDir, "capture.fixture.txt"), "ignored capture revision 2\n");
    assert.deepEqual(harnessSourceIdentity(harnessDir), source);
    writeFileSync(resolve(harnessDir, "helper.mjs"), "export const helper = 2;\n");
    assert.notEqual(harnessSourceIdentity(harnessDir).sha256, source.sha256);

    const binaryPath = resolve(binDir, "omega-real");
    const binaryLink = resolve(binDir, "omega");
    const binaryBytes = Buffer.from("#!/bin/sh\nprintf omega\\n\n");
    writeFileSync(binaryPath, binaryBytes);
    chmodSync(binaryPath, 0o755);
    symlinkSync(binaryPath, binaryLink);

    const explicit = omegaBinaryIdentity(binaryLink);
    assert.deepEqual(explicit, {
      resolvedPath: realpathSync(binaryPath),
      regularFile: true,
      sizeBytes: binaryBytes.byteLength,
      sha256: sha256(binaryBytes),
    });
    assert.deepEqual(omegaBinaryIdentity("omega", { pathValue: binDir }), explicit);

    const directory = omegaBinaryIdentity(harnessDir);
    assert.equal(directory.resolvedPath, realpathSync(harnessDir));
    assert.equal(directory.regularFile, false);
    assert.equal(Object.hasOwn(directory, "sha256"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("captures immutable metadata and never embeds source, diff, or environment values", () => {
  const root = mkdtempSync(resolve(tmpdir(), "omega-run-provenance-capture-"));
  const previousSecret = process.env.OMEGA_PROVENANCE_TEST_SECRET;
  try {
    const repoDir = resolve(root, "repo");
    const inputDir = resolve(root, "inputs");
    const harnessDir = resolve(inputDir, "harness");
    initializeRepository(repoDir);
    mkdirSync(inputDir);
    mkdirSync(harnessDir);

    const corpusSecret = "CORPUS_CONTENT_MUST_NOT_BE_EMBEDDED";
    const sourceSecret = "HARNESS_SOURCE_MUST_NOT_BE_EMBEDDED";
    const binarySecret = "BINARY_CONTENT_MUST_NOT_BE_EMBEDDED";
    const environmentSecret = "ENVIRONMENT_VALUE_MUST_NOT_BE_EMBEDDED";
    const corpusPath = resolve(inputDir, "corpus.json");
    const omegaPath = resolve(inputDir, "omega");
    writeFileSync(corpusPath, corpusSecret);
    writeFileSync(resolve(harnessDir, "runner.mjs"), sourceSecret);
    writeFileSync(omegaPath, binarySecret);
    chmodSync(omegaPath, 0o755);
    process.env.OMEGA_PROVENANCE_TEST_SECRET = environmentSecret;

    const startedAt = "2026-07-10T12:00:00.000Z";
    const provenance = captureRunProvenance({
      corpusPath,
      repoDir,
      harnessDir,
      omegaCommand: omegaPath,
      startedAt,
    });
    assert.equal(provenance.kind, RUN_PROVENANCE_KIND);
    assert.equal(provenance.startedAt, startedAt);
    assert.equal(provenance.corpus.sizeBytes, Buffer.byteLength(corpusSecret));
    assert.equal(provenance.corpus.sha256, sha256(corpusSecret));
    assert.equal(Object.isFrozen(provenance), true);
    assert.equal(Object.isFrozen(provenance.repository), true);

    const serialized = JSON.stringify(provenance);
    for (const secret of [corpusSecret, sourceSecret, binarySecret, environmentSecret]) {
      assert.equal(serialized.includes(secret), false);
    }
    assert.equal(serialized.includes("diff --git"), false);
    assert.deepEqual(byteContentIdentity(environmentSecret), {
      sizeBytes: Buffer.byteLength(environmentSecret),
      sha256: sha256(environmentSecret),
    });
    assert.equal(JSON.stringify(byteContentIdentity(environmentSecret)).includes(environmentSecret), false);

    const completedAt = "2026-07-10T12:00:01.000Z";
    const complete = completeRunProvenance(provenance, completedAt);
    assert.equal(complete.completedAt, completedAt);
    assert.equal(provenance.completedAt, undefined);
    assert.equal(Object.isFrozen(complete.corpus), true);
    assert.throws(() => {
      complete.corpus.sha256 = "changed";
    }, TypeError);
    assert.throws(() => completeRunProvenance(complete, completedAt), /already complete/u);
  } finally {
    if (previousSecret === undefined) delete process.env.OMEGA_PROVENANCE_TEST_SECRET;
    else process.env.OMEGA_PROVENANCE_TEST_SECRET = previousSecret;
    rmSync(root, { recursive: true, force: true });
  }
});

test("routes every cycle artifact through the safe provenance writer", () => {
  const source = readFileSync(resolve(import.meta.dirname, "run-cycle.mjs"), "utf8");
  assert.equal(source.match(/writeFileSync\(cyclePath/gu)?.length, 1);
  assert.equal(source.match(/writeCycleArtifact\(output\);/gu)?.length, 5);
  assert.match(source, /const omegaCommand = resolveOmegaBin\(\);/u);
  assert.doesNotMatch(source, /\.local\/bin\/omega/u);
  assert.doesNotMatch(source, /argv:\s*process\.argv/u);
  assert.doesNotMatch(source, /\{\s*extraOmegaArgs\s*\}/u);
  assert.doesNotMatch(source, /stderr[^\n]*\.slice/u);
});
