// The secret-scan gates cannot be silenced from inside the tree they gate: not by a config wider
// than exact reviewed values (judged by its text and by gitleaks' own behaviour), not by an inline
// allow comment, not by a `.gitleaksignore`, not by trufflehog's inline ignore marker, and not by a
// history scan that quietly covered fewer commits than it was given.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative as relativePath } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { collectValues, renderToml } from "./gitleaks-allowlist.mjs";
import { describeShape, fingerprint } from "./secret-findings.mjs";
import { git } from "./snapshot-git.mjs";
import { canaryValues, gitleaksCanaryGate, gitleaksConfigGate, gitleaksGate, trufflehogGate } from "./snapshot-gates.mjs";

const HAVE_GITLEAKS = spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status === 0;
const REPOSITORY_CONFIG = fileURLToPath(new URL("../../../.gitleaks.toml", import.meta.url));
// Assembled at run time so this file is not itself a finding.
const KEY = "AK" + "IA" + "Z7Q4ZJXM5V2LWH3K";
const ALLOW_COMMENT = ["gitleaks", "allow"].join(":");
const DEV = { GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.com" };

function repository(files) {
  const root = mkdtempSync(join(tmpdir(), "omega-gates-"));
  git(["init", "-q", "-b", "main"], { cwd: root });
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  git(["add", "-A", "-f"], { cwd: root });
  git(["commit", "-q", "-m", "tree"], { cwd: root, env: DEV });
  return root;
}

// The fix-round-2 verifier's config: one generated entry, then a value whose TOML string ends early
// and adds the pattern `$`, which matches every secret.
function smuggledConfig() {
  const value = "abc$''', '''";
  const { values } = collectValues([{ RuleID: "generic-api-key", File: "docs/x.md", StartLine: 1, Secret: "fixture-value-1" }], {
    [fingerprint("fixture-value-1")]: { verdict: "synthetic", reason: "a docs placeholder" },
  });
  return renderToml(values).replace(/\n\]\n$/, () => `\n  # ${fingerprint(value)} generic-api-key: synthetic: a docs placeholder (docs/x.md)\n  '''^\\x61bc\\$''', '''$''',\n]\n`);
}

test("the canaries are fresh, of the two shapes, and clear the rules' entropy thresholds", () => {
  const first = canaryValues();
  const second = canaryValues();
  assert.deepEqual(first.map((canary) => canary.rule), ["aws-access-token", "github-pat"]);
  assert.match(first[0].value, /^AKIA[A-Z2-7]{16}$/);
  assert.match(first[1].value, /^ghp_[A-Za-z0-9]{36}$/);
  for (const canary of first) assert.ok(describeShape(canary.value).entropy >= 3.6);
  assert.notEqual(first[0].value, second[0].value);
  assert.notEqual(first[1].value, second[1].value);
});

test("the canary gate passes the repository's config and fails a config that hides secrets", { skip: !HAVE_GITLEAKS && "gitleaks is not installed" }, () => {
  const work = mkdtempSync(join(tmpdir(), "omega-canary-"));
  try {
    const committed = gitleaksCanaryGate(REPOSITORY_CONFIG);
    assert.equal(committed.ok, true, committed.detail);
    assert.match(committed.detail, /2 of 2 fresh canaries reported \(aws-access-token, github-pat\)/);
    const configs = {
      smuggled: smuggledConfig(),
      paths: `${renderToml([])}\n[[allowlists]]\npaths = ['''.*''']\n`,
      "rule off": `${renderToml([])}\n[[allowlists]]\nregexTarget = "secret"\nregexes = ['''^AKIA''']\n`,
    };
    for (const [name, text] of Object.entries(configs)) {
      const path = join(work, `${name.replace(" ", "-")}.toml`);
      writeFileSync(path, text);
      const gate = gitleaksCanaryGate(path);
      assert.equal(gate.ok, false, `${name}: ${gate.detail}`);
      assert.match(gate.detail, /the config hides fresh canaries: aws-access-token/);
      assert.equal(gitleaksConfigGate(path).ok, false, `${name} must fail the text check too`);
    }
    assert.match(gitleaksConfigGate(join(work, "smuggled.toml")).detail, /raw single quote/);
    assert.equal(gitleaksCanaryGate(REPOSITORY_CONFIG, { gitleaks: "/nonexistent/gitleaks" }).ok, false, "a canary scan that did not run fails");
    // A relative path still names the config: gitleaks runs in the scratch directory, not here.
    const relative = relativePath(process.cwd(), REPOSITORY_CONFIG);
    assert.ok(!relative.startsWith("/"));
    assert.equal(gitleaksCanaryGate(relative).ok, true, gitleaksCanaryGate(relative).detail);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("an inline allow comment does not hide a key from either gitleaks gate", { skip: !HAVE_GITLEAKS && "gitleaks is not installed" }, () => {
  const root = repository({ ".gitleaks.toml": renderToml([]), "config.ts": `export const key = "${KEY}"; // ${ALLOW_COMMENT}\n` });
  try {
    for (const mode of ["dir", "git"]) {
      const gate = gitleaksGate(root, { mode });
      assert.equal(gate.ok, false, `${mode}: ${gate.detail}`);
      assert.deepEqual(gate.findings.map((item) => [item.rule, item.file, item.line]), [["aws-access-token", "config.ts", 1]]);
      assert.ok(!JSON.stringify(gate).includes(KEY));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a .gitleaksignore in the tree fails both gitleaks gates instead of hiding a key", { skip: !HAVE_GITLEAKS && "gitleaks is not installed" }, () => {
  const root = repository({ ".gitleaks.toml": renderToml([]), "config.ts": `export const key = "${KEY}";\n`, ".gitleaksignore": "config.ts:aws-access-token:1\n" });
  try {
    for (const mode of ["dir", "git"]) {
      const gate = gitleaksGate(root, { mode });
      assert.equal(gate.ok, false);
      assert.match(gate.detail, /\.gitleaksignore, which gitleaks always reads/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the gitleaks-git gate records its coverage, and fails an incomplete scan even with 0 findings", { skip: !HAVE_GITLEAKS && "gitleaks is not installed" }, () => {
  const root = repository({ ".gitleaks.toml": renderToml([]), "README.md": "# clean\n" });
  const work = mkdtempSync(join(tmpdir(), "omega-short-"));
  try {
    const clean = gitleaksGate(root, { mode: "git" });
    assert.equal(clean.ok, true, clean.detail);
    assert.match(clean.detail, /^0 findings; 1 of 1 commit\(s\) with something to scan \(1 non-merge; 0 with nothing to scan\)$/);
    assert.equal(clean.coverage.expected.mustScan, 1);
    assert.deepEqual(clean.coverage.runs.map((run) => run.commits), [1]);

    const stub = join(work, "gitleaks");
    writeFileSync(stub, "#!/bin/sh\necho 'INF 0 commits scanned.' >&2\necho '[]'\n");
    chmodSync(stub, 0o755);
    const short = gitleaksGate(root, { mode: "git", gitleaks: stub });
    assert.equal(short.ok, false);
    assert.match(short.detail, /^INCOMPLETE SCAN: 0 findings; 0 of 1 commit\(s\)/);
    assert.equal(short.coverage.runs.length, 2, "one retry, both attempts recorded");
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("trufflehog's inline ignore marker fails the trufflehog gate before it runs", () => {
  const marker = ["trufflehog", "ignore"].join(":");
  const marked = repository({ "config.ts": `export const key = "x"; // ${marker}\n` });
  const clean = repository({ "README.md": "# clean\n" });
  try {
    const gate = trufflehogGate(marked, { trufflehog: "/nonexistent/trufflehog" });
    assert.equal(gate.ok, false);
    assert.match(gate.detail, /1 file\(s\) hold trufflehog's inline ignore marker, which it always honors: config\.ts/);
    const missing = trufflehogGate(clean, { trufflehog: "/nonexistent/trufflehog" });
    assert.equal(missing.ok, false, "a trufflehog that did not run fails");
    assert.doesNotMatch(missing.detail, /ignore marker/);
    const notRepository = mkdtempSync(join(tmpdir(), "omega-plain-"));
    try {
      assert.match(trufflehogGate(notRepository).detail, /cannot check for inline ignore markers/);
    } finally {
      rmSync(notRepository, { recursive: true, force: true });
    }
  } finally {
    rmSync(marked, { recursive: true, force: true });
    rmSync(clean, { recursive: true, force: true });
  }
  assert.ok(!readFileSync(new URL("./snapshot-gates.mjs", import.meta.url), "utf8").includes(["trufflehog", "ignore"].join(":")), "the gate's own source holds no marker");
});

// The public text of a release is the curated notes: the snapshot tree holds no raw changeset and no
// hand-written changelog. The gate and the curation step share one pointer text.
const releaseText = () => import("./curate-release-text.mjs");
const gates = () => import("./snapshot-gates.mjs");

function textTree(files) {
  const root = mkdtempSync(join(tmpdir(), "omega-release-text-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

async function curatedFiles() {
  const { RELEASE_TEXT_POINTER } = await releaseText();
  return {
    ".changeset/README.md": "# Changesets\n",
    ".changeset/config.json": "{}\n",
    "CHANGELOG.md": RELEASE_TEXT_POINTER,
    "packages/x/CHANGELOG.md": RELEASE_TEXT_POINTER,
    "src/index.mjs": "export {};\n",
  };
}

test("the release text pointer names the curated notes", async () => {
  const { RELEASE_TEXT_POINTER } = await releaseText();
  assert.equal(RELEASE_TEXT_POINTER, "# Changelog\n\nRelease notes for this version are published at docs/public-docs/releases/1.0.0.md.\n");
});

test("the release text gate passes the curated tree", async () => {
  const { releaseTextGate } = await gates();
  const root = textTree(await curatedFiles());
  try {
    const result = releaseTextGate(root);
    assert.equal(result.name, "release-text");
    assert.equal(result.ok, true, result.detail);
    assert.equal(typeof result.detail, "string");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the release text gate fails a raw changeset", async () => {
  const { releaseTextGate } = await gates();
  const root = textTree({ ...(await curatedFiles()), ".changeset/foo.md": "---\n\"@omega/core\": patch\n---\n\nFixed: x.\n" });
  try {
    const result = releaseTextGate(root);
    assert.equal(result.ok, false);
    assert.match(result.detail, /\.changeset\/foo\.md/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the release text gate fails a hand-written changelog at the root or in a package", async () => {
  const { releaseTextGate } = await gates();
  for (const path of ["CHANGELOG.md", "packages/x/CHANGELOG.md"]) {
    const root = textTree({ ...(await curatedFiles()), [path]: "# @omega/x\n\n## Unreleased\n\n### Fixed\n\n- y\n" });
    try {
      const result = releaseTextGate(root);
      assert.equal(result.ok, false, path);
      assert.match(result.detail, new RegExp(path.replace(/[.]/g, "\\.")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("curate-release-text leaves the curated tree, is idempotent and prints what it changed", async () => {
  const { RELEASE_TEXT_POINTER } = await releaseText();
  const { releaseTextGate } = await gates();
  const script = fileURLToPath(new URL("./curate-release-text.mjs", import.meta.url));
  const root = textTree({
    ".changeset/README.md": "# Changesets\n",
    ".changeset/config.json": "{}\n",
    ".changeset/notes.txt": "kept\n",
    ".changeset/a.md": "---\n\"@omega/core\": patch\n---\n\nFixed: a.\n",
    ".changeset/b.md": "---\n\"@omega/cli\": minor\n---\n\nAdded: b.\n",
    "CHANGELOG.md": "# Changelog\n\nhand-written\n",
    "packages/x/CHANGELOG.md": "# @omega/x\n\n## Unreleased\n",
    "packages/y/index.mjs": "export {};\n",
  });
  try {
    assert.equal(releaseTextGate(root).ok, false);
    const first = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    for (const path of [".changeset/a.md", ".changeset/b.md", "CHANGELOG.md", "packages/x/CHANGELOG.md"]) assert.match(first.stdout, new RegExp(path.replace(/[.]/g, "\\.")));
    assert.equal(existsSync(join(root, ".changeset/a.md")), false);
    assert.equal(existsSync(join(root, ".changeset/b.md")), false);
    assert.equal(readFileSync(join(root, ".changeset/README.md"), "utf8"), "# Changesets\n");
    assert.equal(readFileSync(join(root, ".changeset/config.json"), "utf8"), "{}\n");
    assert.equal(readFileSync(join(root, ".changeset/notes.txt"), "utf8"), "kept\n");
    assert.equal(readFileSync(join(root, "CHANGELOG.md"), "utf8"), RELEASE_TEXT_POINTER);
    assert.equal(readFileSync(join(root, "packages/x/CHANGELOG.md"), "utf8"), RELEASE_TEXT_POINTER);
    assert.equal(existsSync(join(root, "packages/y/CHANGELOG.md")), false, "a package without a changelog does not get one");
    assert.equal(releaseTextGate(root).ok, true);
    const second = spawnSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /\b0 file\(s\) changed\b/);
    assert.doesNotMatch(second.stdout, /CHANGELOG\.md|\.changeset\/[ab]\.md/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the release text gate exempts only the README directly in .changeset", async () => {
  const { releaseTextGate } = await gates();
  const raw = "---\n\"@omega/core\": patch\n---\n\nFixed: x.\n";
  for (const path of [".changeset/sub/README.md", ".changeset/x.md/README.md", "packages/x/.changeset/README.md"]) {
    const root = textTree({ ...(await curatedFiles()), [path]: raw });
    try {
      const result = releaseTextGate(root);
      assert.equal(result.ok, false, path);
      assert.match(result.detail, new RegExp(path.replace(/[.]/g, "\\.")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
