// End-to-end: builds snapshots of throwaway repositories and checks the properties the recipe
// promises: the tree equals the tip's, the commit hash is the same on every rebuild, a seeded
// violation stops the build, and the papers tag is a second root commit with a clean mapping.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { buildSnapshot, checkReproducible, loadPapersSpec, parseArgs } from "./build-snapshot.mjs";
import { collectValues, renderToml } from "./gitleaks-allowlist.mjs";
import { sha256 } from "./papers-overlay.mjs";
import { fingerprint } from "./secret-findings.mjs";
import { git, isolatedGitEnv } from "./snapshot-git.mjs";

const HAVE_GITLEAKS = spawnSync("gitleaks", ["version"], { encoding: "utf8" }).status === 0;
const STUB_GATE = `import { existsSync } from "node:fs";
if (existsSync("INTERNAL.md")) { console.error("Repository hygiene check failed: INTERNAL.md"); process.exit(1); }
console.log("Repository hygiene check passed.");\n`;
const PASSING_GATE = 'console.log("ok");\n';
// The policy script's shape: it exports main(argv, { root }) and judges the tree at `root`.
const POLICY_STUB = `import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
export async function main(argv, { root, log = console.log } = {}) {
  const file = join(root, "SECURITY.md");
  if (existsSync(file) && readFileSync(file, "utf8").includes("security@")) { log("security policy: static checks pass"); return 0; }
  // More findings than a 12-line tail holds, as the real research tree has (17).
  log("security policy: 15 violation(s) in the static checks");
  for (let index = 1; index <= 15; index += 1) log(\`  SECURITY.md [channel.email] finding \${index}\`);
  return 1;
}\n`;

function scratch(name) {
  return mkdtempSync(join(tmpdir(), `omega-snapshot-${name}-`));
}

function write(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function commitAll(root, message) {
  git(["add", "-A"], { cwd: root });
  git(["commit", "-q", "-m", message], {
    cwd: root,
    env: { GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.com", GIT_AUTHOR_DATE: "2026-10-01T10:00:00Z", GIT_COMMITTER_DATE: "2026-10-01T10:00:00Z" },
  });
  return git(["rev-parse", "HEAD"], { cwd: root });
}

/** A private repository with a release branch and a research branch, plus the gate scripts. */
function sourceRepository(extra = {}) {
  const root = scratch("source");
  git(["init", "-q", "-b", "release"], { cwd: root });
  write(root, {
    "README.md": "# Fixture\n",
    "SECURITY.md": "Report to security@example.com.\n",
    "src/index.mjs": "export const answer = 42;\n",
    "scripts/check-repository-hygiene.mjs": STUB_GATE,
    "scripts/check-security-policy.mjs": POLICY_STUB,
    "scripts/check-product-boundary-history.mjs": PASSING_GATE,
    ".gitleaks.toml": renderToml([]),
    ...extra,
  });
  chmodSync(join(root, "src/index.mjs"), 0o755);
  const release = commitAll(root, "release tip");
  git(["checkout", "-q", "-b", "research"], { cwd: root });
  // The research tree predates the release line's disclosure policy, as b49d0b97a does.
  write(root, { "src/research.mjs": "export const arm = 'single';\n", "SECURITY.md": "Private reporting is not enabled yet.\n" });
  const research = commitAll(root, "research tree");
  git(["checkout", "-q", "release"], { cwd: root });
  return { root, release, research };
}

function papersInputs(directory) {
  const bundle = join(directory, "bundle");
  write(bundle, {
    "runner/run.sh": "#!/bin/sh\ncd /Volumes/internal-root/work && ./go\n",
    "runner/splits/test.json": '{"test":["t1"]}\n',
  });
  chmodSync(join(bundle, "runner/run.sh"), 0o755);
  const overlay = join(directory, "overlay");
  write(overlay, { "README.md": "# Lab runner\n" });
  const list = ["runner/run.sh", "runner/splits/test.json"]
    .map((path) => `${sha256(readFileSync(join(bundle, path)))}  ${path}`).join("\n");
  const frozenFiles = join(directory, "FROZEN-FILES.txt");
  writeFileSync(frozenFiles, `${list}\n`);
  return {
    ref: "research",
    prefix: "experiments/lab",
    frozenFiles,
    frozenFilesSha256: sha256(readFileSync(frozenFiles)),
    placements: [{ frozenPrefix: "runner/", publicPrefix: "runner/", source: "bundle" }],
    roots: { bundle },
    overlayDir: overlay,
    rules: [{ id: "R1", from: "/Volumes/internal-root", to: "/srv/research", reason: "workstation path" }],
    mustBeAbsent: ["internal-root"],
    tag: "papers/lab-a1",
    message: "Research code for the papers\n",
  };
}

const quiet = { skipTrufflehog: true };

test("the snapshot is one root commit whose tree equals the tip's, and a rebuild gives the same hash", { skip: !HAVE_GITLEAKS && "gitleaks is not installed" }, async () => {
  const { root, release } = sourceRepository();
  const work = scratch("out");
  try {
    const out = join(work, "public");
    const receipt = await buildSnapshot({ source: root, ref: "release", out, ...quiet });
    assert.equal(receipt.main.tree, git(["rev-parse", `${release}^{tree}`], { cwd: root }));
    assert.equal(receipt.facts.commitCount, 1);
    assert.deepEqual(receipt.facts.identities, ["Future AGI <oss@futureagi.com>"]);
    assert.deepEqual(receipt.facts.remotes, []);
    assert.equal(receipt.main.date, "2026-10-01T10:00:00Z");
    assert.ok(receipt.gates.every((gate) => gate.ok), JSON.stringify(receipt.gates));
    assert.deepEqual(receipt.gates.map((gate) => gate.name), [
      "repository-hygiene", "security-policy", "gitleaks-config-exact", "gitleaks-config-canary", "gitleaks-dir", "gitleaks-git",
      "product-boundary-history:main",
    ]);
    const history = receipt.gates.find((gate) => gate.name === "gitleaks-git");
    assert.equal(history.coverage.expected.mustScan, 1, "the receipt says how many commits gitleaks had to scan");
    assert.deepEqual(history.coverage.runs.map((run) => [run.commits, run.ok]), [[1, true]]);
    assert.equal(git(["log", "-1", "--format=%P"], { cwd: out }), "");
    assert.equal(git(["ls-files", "-s", "src/index.mjs"], { cwd: out }).split(" ")[0], "100755");

    const again = await buildSnapshot({ source: root, ref: release, out: join(work, "again"), runGates: false });
    assert.equal(again.main.commit, receipt.main.commit);
    const check = await checkReproducible({ source: root, ref: "release", out }, receipt);
    assert.equal(check.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("a seeded internal file or an unreviewed key stops the build before any commit", { skip: !HAVE_GITLEAKS && "gitleaks is not installed" }, async () => {
  const internal = sourceRepository({ "INTERNAL.md": "internal notes\n" });
  const leaked = sourceRepository({ "src/config.mjs": `export const key = "${"AKIA" + "Z7Q4ZJXM5V2LWH3K"}";\n` });
  const work = scratch("seeded");
  try {
    await assert.rejects(buildSnapshot({ source: internal.root, ref: "release", out: join(work, "a"), ...quiet }), (error) => {
      assert.match(error.message, /main tree: gate\(s\) failed: repository-hygiene/);
      assert.equal(error.receipt.main, undefined);
      return true;
    });
    assert.equal(spawnSync("git", ["rev-parse", "--verify", "refs/heads/main"], { cwd: join(work, "a"), env: isolatedGitEnv() }).status, 128);
    await assert.rejects(buildSnapshot({ source: leaked.root, ref: "release", out: join(work, "b"), ...quiet }), (error) => {
      assert.match(error.message, /gitleaks-dir/);
      const gate = error.receipt.gates.find((item) => item.name === "gitleaks-dir");
      assert.deepEqual(gate.findings.map((item) => [item.rule, item.file, item.line]), [["aws-access-token", "src/config.mjs", 1]]);
      assert.ok(!JSON.stringify(error.receipt).includes("Z7Q4ZJXM5V2LWH3K"));
      return true;
    });
  } finally {
    for (const item of [internal.root, leaked.root, work]) rmSync(item, { recursive: true, force: true });
  }
});

test("an allowlist broader than exact reviewed values stops the build before any commit", async () => {
  const exact = renderToml([]);
  const broad = `${exact}\n[[allowlists]]\nregexTarget = "secret"\nregexes = [\n  '''.*''',\n]\n`;
  const paths = `${exact}\n[[allowlists]]\npaths = ['''.*''']\n`;
  // The fix-round-2 bypass: a value holding the TOML delimiter adds the pattern `$` to the list.
  const smuggledValue = "abc$''', '''";
  const { values } = collectValues([{ RuleID: "generic-api-key", File: "docs/x.md", StartLine: 1, Secret: "fixture-value-1" }], {
    [fingerprint("fixture-value-1")]: { verdict: "synthetic", reason: "a docs placeholder" },
  });
  const smuggled = renderToml(values).replace(/\n\]\n$/, () => `\n  # ${fingerprint(smuggledValue)} generic-api-key: synthetic: x (docs/x.md)\n  '''^\\x61bc\\$''', '''$''',\n]\n`);
  const work = scratch("broad");
  try {
    for (const [index, config] of [broad, paths, smuggled].entries()) {
      const { root } = sourceRepository({ ".gitleaks.toml": config });
      try {
        const out = join(work, String(index));
        await assert.rejects(buildSnapshot({ source: root, ref: "release", out, ...quiet }), (error) => {
          assert.match(error.message, /main tree: gate\(s\) failed: .*gitleaks-config-exact/);
          assert.equal(error.receipt.gates.find((gate) => gate.name === "gitleaks-config-exact").ok, false);
          // gitleaks itself, with the same config, no longer reports a fresh secret.
          if (HAVE_GITLEAKS) assert.equal(error.receipt.gates.find((gate) => gate.name === "gitleaks-config-canary").ok, false);
          assert.equal(error.receipt.main, undefined);
          return true;
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("the build refuses a directory that is not empty", async () => {
  const { root } = sourceRepository();
  const work = scratch("busy");
  try {
    writeFileSync(join(work, "existing.txt"), "x\n");
    await assert.rejects(buildSnapshot({ source: root, ref: "release", out: work, runGates: false }), /not empty/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("the papers tag is a second root commit: research tree plus the scrubbed runner and its mapping", { skip: !HAVE_GITLEAKS && "gitleaks is not installed" }, async () => {
  const { root, research } = sourceRepository();
  const work = scratch("papers");
  try {
    const papers = papersInputs(work);
    const out = join(work, "public");
    const receipt = await buildSnapshot({ source: root, ref: "release", out, papers, ...quiet });
    assert.ok(receipt.gates.every((gate) => gate.ok), JSON.stringify(receipt.gates.filter((gate) => !gate.ok)));
    // The receipt names exactly what ran on the papers tree, so a write-up can quote it rather than
    // recall it. The security-policy check is not among the gates: it is recorded, never gating.
    assert.deepEqual(receipt.gates.filter((gate) => gate.name.startsWith("papers:")).map((gate) => gate.name), [
      "papers:repository-hygiene", "papers:gitleaks-dir", "papers:scrubbed-identifiers-absent",
    ]);
    assert.equal(receipt.papers.informational.length, 1);
    const [policy] = receipt.papers.informational;
    assert.equal(policy.name, "papers:security-policy");
    assert.equal(policy.gating, false);
    assert.equal(policy.ok, false, "the research tree's SECURITY.md predates the policy, and the record must say so");
    const lines = policy.detail.split("\n");
    assert.match(lines[0], /^security policy: 15 violation\(s\)/, "the record keeps the summary line");
    assert.equal(lines.length, 16, "the record keeps every finding");
    assert.match(policy.reason, new RegExp(`frozen at ${research.slice(0, 12)}`));
    assert.equal(receipt.facts.commitCount, 2);
    assert.equal(receipt.facts.roots.length, 2);
    const tagged = git(["rev-parse", "refs/tags/papers/lab-a1"], { cwd: out });
    assert.equal(tagged, receipt.papers.commit);
    assert.equal(git(["log", "-1", "--format=%P", tagged], { cwd: out }), "");
    assert.equal(receipt.papers.baseCommit, research);
    const files = git(["ls-tree", "-r", "--name-only", tagged], { cwd: out }).split("\n");
    assert.ok(files.includes("src/research.mjs"));
    assert.ok(files.includes("experiments/lab/runner/run.sh"));
    assert.ok(files.includes("experiments/lab/README.md"));
    assert.equal(git(["show", `${tagged}:experiments/lab/runner/run.sh`], { cwd: out }), "#!/bin/sh\ncd /srv/research/work && ./go");
    assert.equal(git(["ls-tree", tagged, "experiments/lab/runner/run.sh"], { cwd: out }).split(" ")[0], "100755");
    const mapping = JSON.parse(git(["show", `${tagged}:experiments/lab/evidence/frozen-to-public.json`], { cwd: out }));
    assert.equal(mapping.files.length, 2);
    assert.equal(mapping.scrub[0].occurrences, 1);
    assert.ok(!JSON.stringify(mapping).includes("internal-root"));
    assert.deepEqual(receipt.papers.added, ["experiments/lab/README.md", "experiments/lab/evidence/frozen-to-public.json"]);

    const again = await buildSnapshot({ source: root, ref: "release", out: join(work, "again"), papers, runGates: false });
    assert.equal(again.papers.commit, receipt.papers.commit);
    assert.equal(again.main.commit, receipt.main.commit);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("the papers build fails closed on a changed frozen file or an identifier the scrub missed", { skip: !HAVE_GITLEAKS && "gitleaks is not installed" }, async () => {
  const leftover = sourceRepository();
  git(["checkout", "-q", "research"], { cwd: leftover.root });
  write(leftover.root, { "docs/notes.md": "see /Volumes/internal-root/notes\n" });
  commitAll(leftover.root, "research notes");
  git(["checkout", "-q", "release"], { cwd: leftover.root });
  const work = scratch("papers-fail");
  try {
    const papers = papersInputs(work);
    await assert.rejects(
      buildSnapshot({ source: leftover.root, ref: "release", out: join(work, "a"), papers, ...quiet }),
      /papers tree: gate\(s\) failed: papers:scrubbed-identifiers-absent/,
    );
    writeFileSync(join(papers.roots.bundle, "runner/run.sh"), "#!/bin/sh\necho changed\n");
    await assert.rejects(
      buildSnapshot({ source: leftover.root, ref: "release", out: join(work, "b"), papers, runGates: false }),
      /does not match its frozen hash/,
    );
    await assert.rejects(
      buildSnapshot({ source: leftover.root, ref: "release", out: join(work, "c"), papers: { ...papers, frozenFilesSha256: "0".repeat(64) }, runGates: false }),
      /frozen file list hash/,
    );
  } finally {
    rmSync(leftover.root, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("the spec and flags are validated before anything is built", () => {
  const work = scratch("spec");
  try {
    const path = join(work, "spec.json");
    writeFileSync(path, JSON.stringify({ ref: "x" }));
    assert.throws(() => loadPapersSpec(path), /missing prefix/);
    const valid = papersInputs(work);
    writeFileSync(path, JSON.stringify({ ...valid, prefix: "../escape" }));
    assert.throws(() => loadPapersSpec(path), /plain relative path/);
    writeFileSync(path, JSON.stringify({ ...valid, tag: "-bad" }));
    assert.throws(() => loadPapersSpec(path), /plain tag name/);
    assert.throws(() => parseArgs(["--push"]), /unknown argument/);
    assert.throws(() => parseArgs(["--ref"]), /needs a value/);
    assert.equal(parseArgs(["--ref", "a", "--out", "b", "--check-reproducible"]).checkReproducible, true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("the builder never configures a remote or pushes", () => {
  const source = readFileSync(new URL("./build-snapshot.mjs", import.meta.url), "utf8")
    + readFileSync(new URL("./snapshot-git.mjs", import.meta.url), "utf8");
  assert.ok(!/["']push["']/.test(source));
  assert.ok(!/["']remote["'],\s*\[?["']add/.test(source));
  assert.ok(!execFileSync("git", ["--version"], { encoding: "utf8" }).includes("unknown"));
});

test("a raw changeset or a hand-written changelog in the release tip stops the build before any commit", async () => {
  const work = scratch("release-text");
  try {
    for (const [index, extra] of [{ ".changeset/foo.md": "---\n\"@omega/core\": patch\n---\n\nFixed: x.\n" }, { "CHANGELOG.md": "# Changelog\n\nhand-written\n" }].entries()) {
      const { root } = sourceRepository(extra);
      try {
        await assert.rejects(buildSnapshot({ source: root, ref: "release", out: join(work, String(index)), ...quiet }), (error) => {
          assert.match(error.message, /main tree: gate\(s\) failed: .*release-text/);
          assert.equal(error.receipt.gates.find((gate) => gate.name === "release-text").ok, false);
          assert.equal(error.receipt.main, undefined);
          return true;
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

// The npm tarballs carry no hand-written changelog either: every package that is public, or that the
// release plan ships (release/export-stability.json, read by scripts/version-policy/release-plan.mjs),
// leaves CHANGELOG out of its `files` list, or has no `files` list and no CHANGELOG.md.
test("no shipped package publishes a CHANGELOG", async () => {
  const repository = new URL("../../../", import.meta.url);
  const { readJson, releasablePackages, packageDirectory } = await import("../../version-policy/lib/policy.mjs");
  const root = fileURLToPath(repository);
  const shipped = new Set([...releasablePackages(readJson(root, "release/export-stability.json"))].map(packageDirectory));
  const checked = [];
  for (const name of readdirSync(join(root, "packages"))) {
    const directory = `packages/${name}`;
    const manifest = join(root, directory, "package.json");
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    if (pkg.private === true && !shipped.has(directory)) continue;
    checked.push(directory);
    if (Array.isArray(pkg.files)) {
      const listed = pkg.files.filter((entry) => /changelog/i.test(String(entry)));
      assert.deepEqual(listed, [], `${directory}/package.json files lists ${listed.join(", ")}`);
    } else {
      const present = readdirSync(join(root, directory)).filter((file) => /^changelog/i.test(file));
      assert.deepEqual(present, [], `${directory} has no files list and holds ${present.join(", ")}`);
    }
  }
  for (const directory of shipped) assert.ok(checked.includes(directory), `${directory} is shipped and was checked`);
  assert.ok(checked.length >= shipped.size);
});
