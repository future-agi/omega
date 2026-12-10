/**
 * Product-boundary history gate — the property the tree scanner structurally cannot have.
 *
 * The load-bearing test is the DELETED-FILE one. It builds a throwaway repository, commits a private
 * path, then deletes it, and asserts the two scanners disagree: the deleted file is absent from the
 * working tree (so a tree scan is clean) and still a reachable blob (so the history scan fails). That
 * divergence is the entire reason this gate exists, and a fixture repository cannot be committed —
 * a repo inside a repo is not a thing git tracks — so it is built here at runtime.
 */

import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "check-product-boundary-history.mjs");
const REPO_ROOT = path.resolve(HERE, "..");

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** A repository whose HEAD tree is clean and whose HISTORY is not. */
function buildFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-boundary-history-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "fixture@omega.invalid"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "commit.gpgsign", "false"]);

  // The scanner reads product-boundary.json from ITS OWN repo root, so the fixture only has to
  // reproduce the private path shape the real policy names.
  mkdirSync(path.join(dir, "packages", "server"), { recursive: true });
  writeFileSync(path.join(dir, "packages", "server", "secret-plane.ts"), "export const managed = true;\n");
  writeFileSync(path.join(dir, "README.md"), "public\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "add a private path"]);

  git(dir, ["rm", "-q", "-r", "packages/server"]);
  git(dir, ["commit", "-qm", "delete it again, which does not unmake the blob"]);
  return dir;
}

function runGate(cwd, ref, extra = [], { script = SCRIPT, env = process.env } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [script, "--ref", ref, "--repo", cwd, ...extra], { cwd, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, stdout };
  } catch (error) {
    return { code: error.status ?? 1, stdout: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

test("a deleted private file leaves the tree clean and the history dirty", () => {
  const dir = buildFixture();
  try {
    // The tree-scanner equivalent: what is actually checked out at HEAD. `check-product-boundary.mjs`
    // itself needs a full workspace shape to run, so its DEFINING behaviour is asserted directly —
    // it sees the working tree, and the working tree no longer has the file.
    const tracked = git(dir, ["ls-tree", "-r", "--name-only", "HEAD"]);
    assert.ok(!tracked.includes("packages/server"), "HEAD tree must be clean — that is the premise");

    // The history scanner, run against the same ref, must disagree.
    const result = runGate(dir, "HEAD");
    assert.equal(result.code, 1, "history gate must FAIL on a ref whose history carries a private path");
    assert.match(result.stdout, /private-path/);
    assert.match(result.stdout, /packages\/server\/secret-plane\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repository that never held a private path passes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-boundary-history-clean-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.email", "fixture@omega.invalid"]);
    git(dir, ["config", "user.name", "Fixture"]);
    git(dir, ["config", "commit.gpgsign", "false"]);
    writeFileSync(path.join(dir, "README.md"), "public only\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "public only"]);

    const result = runGate(dir, "HEAD");
    assert.equal(result.code, 0, result.stdout);
    assert.match(result.stdout, /CLEAN/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a secret shape in history fails, and the output never prints the matched bytes", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-boundary-history-secret-"));
  try {
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.email", "fixture@omega.invalid"]);
    git(dir, ["config", "user.name", "Fixture"]);
    git(dir, ["config", "commit.gpgsign", "false"]);
    // A shape the rules catch. Not a real credential; the point is that the gate must not echo it.
    const token = `AKIA${"Q".repeat(16)}`;
    writeFileSync(path.join(dir, "ops.sh"), `#!/bin/sh\nexport KEY=${token}\n`);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "operational script"]);

    const result = runGate(dir, "HEAD");
    assert.equal(result.code, 1);
    assert.match(result.stdout, /secret-shape/);
    assert.match(result.stdout, /aws-access-key-id/);
    // Program rule 9: a secret never enters a receipt, and this output IS the receipt.
    assert.ok(!result.stdout.includes(token), "the gate must report the RULE, never the matched bytes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unresolvable ref exits 2 rather than passing", () => {
  const result = runGate(REPO_ROOT, "refs/heads/definitely-not-a-branch");
  assert.equal(result.code, 2);
});

/** A repository with `count` clean blobs plus the files given, in one commit. */
function buildRepository(files, count = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-boundary-history-batch-"));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "fixture@omega.invalid"]);
  git(dir, ["config", "user.name", "Fixture"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  for (let index = 0; index < count; index += 1) {
    mkdirSync(path.join(dir, "notes", String(index % 7)), { recursive: true });
    writeFileSync(path.join(dir, "notes", String(index % 7), `n${index}.md`), `note ${index}\n${"x".repeat(index)}\n`);
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), content);
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "fixture"]);
  return dir;
}

test("batched scanning finds every shaped blob among many clean ones, and --all lists each by full sha", () => {
  const token = `AKIA${"Q".repeat(16)}`;
  const github = `ghp_${"Z".repeat(36)}`;
  const dir = buildRepository({ "a/first.sh": `KEY=${token}\n`, "z/last.txt": `token ${github}\n` }, 300);
  try {
    const result = runGate(dir, "HEAD");
    assert.equal(result.code, 1);
    assert.match(result.stdout, /verdict: FAIL — 2 private object\(s\)/);
    const all = runGate(dir, "HEAD", ["--all"]);
    assert.equal(all.code, 1);
    assert.match(all.stdout, /all, by sha and path/);
    const shas = [...all.stdout.matchAll(/\[secret-shape\] ([0-9a-f]+) /g)].map((match) => match[1]);
    assert.deepEqual(shas.map((sha) => sha.length), [40, 40]);
    assert.ok(!all.stdout.includes(token) && !all.stdout.includes(github));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large unreviewed JSONL evidence is flagged as a dump", () => {
  const big = `${"{\"k\":1}\n".repeat(40_000)}`;
  const dir = buildRepository({ "docs/other/dump.jsonl": big });
  try {
    const result = runGate(dir, "HEAD");
    assert.equal(result.code, 1);
    assert.match(result.stdout, /oversized-non-source-blob: 1/);
    assert.match(result.stdout, /docs\/other\/dump\.jsonl/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the reviewed-blob registry is well formed and names no credential shape itself", async () => {
  const { loadReviewedBlobs, firstContentRule } = await import("./check-product-boundary-history.mjs");
  const file = path.join(HERE, "product-boundary-history-reviewed.json");
  const reviewed = loadReviewedBlobs(file);
  assert.ok(reviewed.size > 0);
  assert.equal(firstContentRule(readFileSync(file, "utf8")), undefined);
  assert.equal(firstContentRule(readFileSync(SCRIPT, "utf8")), undefined, "the gate must not match its own source");
  const bad = path.join(mkdtempSync(path.join(tmpdir(), "omega-reviewed-")), "bad.json");
  const sha = "f".repeat(40);
  const refused = [
    [[{ sha, path: "a", rules: ["aws-access-key-id"] }], /needs sha, path, rules \(a non-empty list\) and reason/],
    [[{ sha, path: "a", rules: [], reason: "x" }], /needs sha, path, rules \(a non-empty list\) and reason/],
    [[{ sha, path: "a", rules: "aws-access-key-id", reason: "x" }], /needs sha, path, rules \(a non-empty list\) and reason/],
    // The single-rule form cleared a blob for its first rule only; it is refused, never read as one rule.
    [[{ sha, path: "a", rule: "aws-access-key-id", reason: "x" }], /has a single "rule"; an entry lists every rule its blob fires in "rules"/],
    [[{ sha, path: "a", rules: ["reviewed-2026-09-02"], reason: "x" }], /not a content rule/],
    [[{ sha, path: "a", rules: ["aws-access-key-id", "aws-access-key-id"], reason: "x" }], /lists a rule twice/],
    [[{ sha, path: "a", rules: ["aws-access-key-id"], reason: "x" }, { sha, path: "b", rules: ["aws-access-key-id"], reason: "y" }], /duplicate sha/],
  ];
  for (const [entries, message] of refused) {
    writeFileSync(bad, JSON.stringify(entries));
    assert.throws(() => loadReviewedBlobs(bad), message, JSON.stringify(entries));
  }
  rmSync(path.dirname(bad), { recursive: true, force: true });
});

/** A `git` first on PATH that breaks `cat-file --batch-check` and passes everything else to the real git. */
function fakeGit(mode) {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const dir = mkdtempSync(path.join(tmpdir(), "omega-fake-git-"));
  const broken = mode === "fail"
    ? 'echo "fatal: simulated batch-check failure" >&2; exit 128'
    : `"${real}" "$@" | head -n 1; exit 0`;
  writeFileSync(path.join(dir, "git"), `#!/bin/sh\ncase "$1 $2" in\n  "cat-file --batch-check"*) ${broken} ;;\nesac\nexec "${real}" "$@"\n`);
  chmodSync(path.join(dir, "git"), 0o755);
  return { dir, env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` } };
}

test("a failed or cut-short batch-check stops the gate with exit 2; it never prints CLEAN for blobs it did not read", () => {
  // The shaped blob sorts last, so a batch-check that stops after its first line never types it.
  const token = `AKIA${"Q".repeat(16)}`;
  const dir = buildRepository({ "a/clean.md": "nothing here\n", "z/ops.sh": `KEY=${token}\n` });
  try {
    assert.equal(runGate(dir, "HEAD").code, 1, "the control: with a working git the shaped blob is found");
    for (const mode of ["fail", "truncate"]) {
      const fake = fakeGit(mode);
      try {
        const result = runGate(dir, "HEAD", [], { env: fake.env });
        assert.equal(result.code, 2, `${mode}: ${result.stdout}`);
        assert.match(result.stdout, /verdict: NOT RUN/);
        assert.match(result.stdout, mode === "fail" ? /batch-check failed/ : /gave no type for/);
        assert.ok(!result.stdout.includes("CLEAN"), mode);
        assert.ok(!result.stdout.includes(token), mode);
      } finally {
        rmSync(fake.dir, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A copy of the gate (and the files it reads) with a registry the test controls. */
function gateWithRegistry(entries) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-boundary-gate-copy-"));
  mkdirSync(path.join(root, "scripts"));
  for (const file of ["check-product-boundary-history.mjs", "product-boundary-history-objects.mjs", "check-repository-hygiene.mjs"]) {
    copyFileSync(path.join(HERE, file), path.join(root, "scripts", file));
  }
  copyFileSync(path.join(REPO_ROOT, "product-boundary.json"), path.join(root, "product-boundary.json"));
  writeFileSync(path.join(root, "scripts", "product-boundary-history-reviewed.json"), JSON.stringify(entries));
  return { root, script: path.join(root, "scripts", "check-product-boundary-history.mjs") };
}

test("a reviewed blob is cleared only for exactly the rules it was reviewed for, and a bad registry exits 2", () => {
  const token = `AKIA${"Q".repeat(16)}`;
  const dir = buildRepository({ "fixtures/ops.sh": `KEY=${token}\n` });
  const sha = git(dir, ["rev-parse", "HEAD:fixtures/ops.sh"]).trim();
  const copies = [];
  try {
    const right = gateWithRegistry([{ sha, path: "fixtures/ops.sh", rules: ["aws-access-key-id"], reason: "synthetic fixture" }]);
    const wrong = gateWithRegistry([{ sha, path: "fixtures/ops.sh", rules: ["github-token"], reason: "synthetic fixture" }]);
    const wider = gateWithRegistry([{ sha, path: "fixtures/ops.sh", rules: ["aws-access-key-id", "slack-token"], reason: "synthetic fixture" }]);
    const legacy = gateWithRegistry([{ sha, path: "ops.sh", rule: "aws-access-key-id", reason: "synthetic fixture" }]);
    copies.push(right.root, wrong.root, wider.root, legacy.root);

    const cleared = runGate(dir, "HEAD", [], { script: right.script });
    assert.equal(cleared.code, 0, cleared.stdout);
    assert.match(cleared.stdout, /reviewed synthetic fixtures cleared: 1/);
    assert.match(cleared.stdout, /\[aws-access-key-id\] [0-9a-f]{12} fixtures\/ops\.sh — fixtures\/ops\.sh — synthetic fixture/);

    const mismatched = runGate(dir, "HEAD", [], { script: wrong.script });
    assert.equal(mismatched.code, 1, mismatched.stdout);
    assert.match(mismatched.stdout, /\(aws-access-key-id; the registry reviewed these bytes for github-token only, so they are not cleared\)/);

    // A registry that lists a rule the bytes do not fire is not the review of these bytes either.
    const overclaimed = runGate(dir, "HEAD", [], { script: wider.script });
    assert.equal(overclaimed.code, 1, overclaimed.stdout);
    assert.match(overclaimed.stdout, /reviewed these bytes for aws-access-key-id, slack-token only/);

    const malformed = runGate(dir, "HEAD", [], { script: legacy.script });
    assert.equal(malformed.code, 2, malformed.stdout);
    assert.match(malformed.stdout, /has a single "rule"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    for (const root of copies) rmSync(root, { recursive: true, force: true });
  }
});

test("every rule a blob fires must be reviewed: a second shape in a reviewed blob is not cleared under the first rule's review", () => {
  // The gate used to read only the first rule a blob fires, so an entry reviewed for that rule
  // cleared the blob whatever else it held. Here the key id is the reviewed first rule, and the
  // GitHub-shaped token after it is the shape nobody reviewed.
  const aws = `AKIA${"Q".repeat(16)}`;
  const github = `ghp_${"Q".repeat(36)}`;
  const dir = buildRepository({ "fixtures/ops.sh": `KEY=${aws}\nTOKEN=${github}\n` });
  const sha = git(dir, ["rev-parse", "HEAD:fixtures/ops.sh"]).trim();
  const copies = [];
  try {
    const first = gateWithRegistry([{ sha, path: "fixtures/ops.sh", rules: ["aws-access-key-id"], reason: "synthetic fixture" }]);
    // Order does not matter: the gate compares the sets, in its own rule order.
    const both = gateWithRegistry([{ sha, path: "fixtures/ops.sh", rules: ["github-token", "aws-access-key-id"], reason: "synthetic fixtures" }]);
    copies.push(first.root, both.root);

    const partial = runGate(dir, "HEAD", [], { script: first.script });
    assert.equal(partial.code, 1, partial.stdout);
    assert.match(partial.stdout, /\(aws-access-key-id, github-token; the registry reviewed these bytes for aws-access-key-id only, so they are not cleared\)/);
    assert.ok(!partial.stdout.includes("CLEAN"), partial.stdout);

    const cleared = runGate(dir, "HEAD", [], { script: both.script });
    assert.equal(cleared.code, 0, cleared.stdout);
    assert.match(cleared.stdout, /\[aws-access-key-id, github-token\] [0-9a-f]{12} fixtures\/ops\.sh/);
    for (const result of [partial, cleared]) {
      assert.ok(!result.stdout.includes(aws) && !result.stdout.includes(github), "the gate never prints the matched bytes");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    for (const root of copies) rmSync(root, { recursive: true, force: true });
  }
});

test("every registry entry lists exactly the rules its blob fires, and a path where this tree holds it", async () => {
  const { contentRulesFired, loadReviewedBlobs } = await import("./check-product-boundary-history.mjs");
  const entries = JSON.parse(readFileSync(path.join(HERE, "product-boundary-history-reviewed.json"), "utf8"));
  assert.equal(loadReviewedBlobs().size, entries.length);
  const headPaths = new Map();
  const tree = execFileSync("git", ["ls-tree", "-r", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const rootNames = new Set(tree.split("\n").map((line) => line.split("\t")[1]).filter((name) => name && !name.includes("/")));
  for (const line of tree.split("\n")) {
    const match = /^\d+ blob ([0-9a-f]{40})\t(.*)$/.exec(line);
    if (match) headPaths.set(match[1], [...(headPaths.get(match[1]) ?? []), match[2]]);
  }
  let checked = 0;
  for (const entry of entries) {
    let body;
    try {
      body = execFileSync("git", ["cat-file", "blob", entry.sha], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    } catch {
      assert.ok(!headPaths.has(entry.sha), `${entry.sha} is in HEAD but could not be read`);
      continue; // history-only blob that a shallow clone does not hold
    }
    checked += 1;
    assert.deepEqual(entry.rules, contentRulesFired(body), `${entry.sha.slice(0, 12)} ${entry.path}`);
    if (headPaths.has(entry.sha)) assert.ok(headPaths.get(entry.sha).includes(entry.path), `${entry.sha.slice(0, 12)}: ${entry.path} is not where HEAD holds it`);
    else assert.ok(entry.path.includes("/") || rootNames.has(entry.path), `${entry.sha.slice(0, 12)}: ${entry.path} is a bare file name, not a path`);
  }
  assert.ok(checked >= [...headPaths.keys()].filter((sha) => entries.some((entry) => entry.sha === sha)).length);
});
