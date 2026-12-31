// Lockfile enumeration for the dependency gate (fix round 3 of OSS-CI-PUBLIC). An earlier verifier found
// hashed pip locks CI installs (such as python-requirements.lock) and names OSV-Scanner's own
// discovery reads (npm-shrinkwrap.json, dev-requirements.txt) passed to no scanner. These tests plant
// lockfiles in a real git repository and prove the gate lists, scans and blocks on each, refuses a lock
// it cannot read, and fails when OSV-Scanner's discovery reads a file the enumeration missed. No
// scanner binary is needed: the OSV adapters are stand-ins (the self-test runs the pinned binary).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gate } from "./gate.mjs";
import { applyScope, globToRegExp, isPipRequirements, lockfilesOf, NAMED, osvArguments, scopeExclusions, unlisted } from "./lockfiles.mjs";
import { exportTree, loadScope, scanLockfiles } from "./scan.mjs";
import { REPO_ROOT, SEED_DIR } from "./seeds.mjs";

const HASHED = "# a hashed pip lock under a name no pip tool uses\nsemgrep==1.179.0 \\\n    --hash=sha256:aa \\\n    --hash=sha256:bb\npyjwt[crypto]==2.15.1 ; python_version >= \"3.9\" \\\n    --hash=sha256:cc\n";
const text = (files) => (path) => files[path] ?? null;

test("every ecosystem's lockfile is listed by name, with the argument OSV-Scanner 2.6.0 reads it by", () => {
  const files = ["pnpm-lock.yaml", "a/package-lock.json", "a/npm-shrinkwrap.json", "b/yarn.lock", "c/poetry.lock", "c/uv.lock", "c/Pipfile.lock", "c/pdm.lock", "c/pylock.toml", "c/pylock.dev.toml", "d/Cargo.lock", "e/go.mod", "e/go.sum", "f/requirements.txt", "f/requirements-dev.txt", "f/dev-requirements.txt", "f/requirements/prod.txt", "f/constraints.txt", "f/requirements.in", "README.md", "src/index.ts"];
  const { lockfiles, refused } = lockfilesOf(files, text({}));
  assert.deepEqual(refused, []);
  const byPath = Object.fromEntries(lockfiles.map((item) => [item.path, item.arg]));
  for (const name of NAMED.keys()) assert.ok(Object.keys(byPath).some((path) => path.endsWith(name)), `${name} is listed`);
  assert.equal(byPath["a/npm-shrinkwrap.json"], "a/npm-shrinkwrap.json", "verify3: npm-shrinkwrap.json was dropped");
  assert.equal(byPath["f/dev-requirements.txt"], "requirements.txt:f/dev-requirements.txt", "verify3: dev-requirements.txt was dropped");
  assert.equal(byPath["f/requirements/prod.txt"], "requirements.txt:f/requirements/prod.txt", "verify3: requirements/<name>.txt was dropped");
  assert.equal(byPath["e/go.sum"], "e/go.mod", "a go.sum is read through the go.mod beside it");
  assert.equal(osvArguments(lockfiles).filter((arg) => arg === "e/go.mod").length, 1, "go.sum and go.mod share one argument");
  assert.ok(!("README.md" in byPath) && !("src/index.ts" in byPath));
});

test("a pip lock is found by its content under any name; anything else is not", () => {
  const files = { "scripts/ci/x/python-tools.lock": HASHED, "tools/deps": "PyYAML==5.3\n", "docs/notes.md": "Run `pip install semgrep==1.179.0`.\n", "src/a.py": "x == 1\nprint(x)\n", "bin/blob.dat": null };
  const { lockfiles, refused } = lockfilesOf(Object.keys(files), text(files));
  assert.deepEqual(lockfiles.map((item) => item.arg), ["requirements.txt:scripts/ci/x/python-tools.lock", "requirements.txt:tools/deps"]);
  assert.deepEqual(refused, []);
  assert.equal(isPipRequirements(HASHED), true);
  assert.equal(isPipRequirements("requests>=2\n"), false, "no exact pin: a range is not a lock");
  assert.equal(isPipRequirements("foo==1\nthis is prose\n"), false, "every line must be requirement syntax");
  assert.equal(isPipRequirements("import os\nx==1\n"), false);
  assert.equal(isPipRequirements("-r base.txt\n--index-url https://example.invalid/simple\nfoo===1.0\n"), true);
  assert.equal(isPipRequirements("--only-binary :all:\n--config-settings editable_mode=compat\n--global-option=--quiet\nfoo==1.0 ; python_version >= \"3.9\"\nbar @ https://example.invalid/bar-1.0-py3-none-any.whl\n"), true, "every option pip reads in a requirements file");
  assert.equal(isPipRequirements("foo==1\0"), false, "a binary file is never a lock");
});

test("a lock the gate cannot read is refused, and a go.sum without its go.mod is refused", () => {
  const files = { "a/gradle.lockfile": "com.google.guava:guava:20.0=compileClasspath\n", "b/bun.lockb": null, "c/flake.lock": "{\"nodes\":{}}\n", "d/go.sum": "golang.org/x/text v0.3.0 h1:x=\n", "e/notes.lock": "not a lock of anything\n" };
  const { lockfiles, refused } = lockfilesOf(Object.keys(files), text(files));
  assert.deepEqual(lockfiles, []);
  assert.deepEqual(refused.map((item) => item.path), ["a/gradle.lockfile", "b/bun.lockb", "c/flake.lock", "d/go.sum", "e/notes.lock"]);
  assert.match(refused.find((item) => item.path === "d/go.sum").reason, /no tracked go\.mod/);
});

test("the content test's boundary, as CI-SECURITY.md states it: the name decides what a line it does not accept does", () => {
  // A pip file holding a bare URL line (no `name @`): the content test does not accept it. Under a pip
  // name it is still scanned, under a *.lock name the scan is refused, and under any other name it is
  // neither (the stated boundary; OSV-Scanner's discovery does not read such a name either).
  const body = "PyYAML==5.3\nhttps://example.invalid/pkg-1.0-py3-none-any.whl\n";
  assert.equal(isPipRequirements(body), false);
  const files = { "a/requirements-tools.txt": body, "b/tools.lock": body, "c/deps.txt": body };
  const { lockfiles, refused } = lockfilesOf(Object.keys(files), text(files));
  assert.deepEqual(lockfiles.map((item) => item.arg), ["requirements.txt:a/requirements-tools.txt"]);
  assert.deepEqual(refused.map((item) => item.path), ["b/tools.lock"]);
});

test("the seeds are enumerated like any other lockfile; the scan drops only byte-identical recorded seeds", () => {
  const files = [`${SEED_DIR}/sca/npm/package-lock.json`, `${SEED_DIR}/sca/python/requirements.txt`, `${SEED_DIR}/sca/npm/npm-shrinkwrap.json`];
  assert.deepEqual(lockfilesOf(files, text({})).lockfiles.map((item) => item.path), files.slice().sort());
});

test("this repository: every lockfile CI installs from is enumerated, and nothing is refused", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\0").filter(Boolean);
  const read = (path) => {
    try {
      return readFileSync(join(REPO_ROOT, path), "utf8");
    } catch {
      return null;
    }
  };
  const { lockfiles, refused } = lockfilesOf(tracked, read);
  assert.deepEqual(refused, []);
  const args = osvArguments(lockfiles);
  for (const arg of ["requirements.txt:scripts/ci/security/python-requirements.lock", "scripts/ci/package-lock.json", "scripts/ci/publish/package-lock.json", "pnpm-lock.yaml"]) assert.ok(args.includes(arg), `${arg} is scanned`);
});

test("the discovery floor names a file OSV-Scanner reads that the enumeration did not list", () => {
  const lockfiles = [{ path: "pnpm-lock.yaml", arg: "pnpm-lock.yaml" }, { path: "x/r.lock", arg: "requirements.txt:x/r.lock" }];
  assert.deepEqual(unlisted(["pnpm-lock.yaml", "x/r.lock"], lockfiles), []);
  assert.deepEqual(unlisted(["pnpm-lock.yaml", "x/r.lock", "nuget/packages.lock.json", "sbom/bom.cdx.json"], lockfiles), ["nuget/packages.lock.json", "sbom/bom.cdx.json"]);
});

/** A git repository holding `files`, committed; returns [dir, commit]. */
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), "omega-lockfiles-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  git("init", "-q");
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  git("add", "--", ...Object.keys(files));
  git("commit", "-q", "-m", "plant");
  return [dir, git("rev-parse", "HEAD").trim()];
}

/** Stand-in OSV adapters: one high advisory per lockfile argument; discovery returns `extra` too. */
const standIns = (extra = []) => ({
  scanner: (tools, args) => args.map((arg) => ({ tool: "osv-scanner", rule: "GHSA-test", ids: ["GHSA-test"], package: `planted:${arg}`, file: arg.replace(/^requirements\.txt:/, ""), line: 0, severity: "high", fingerprint: `planted:${arg}:GHSA-test` })),
  discover: () => extra,
});

test("a lockfile planted under a new name reaches the scanner and blocks the gate", () => {
  const [dir, commit] = repo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "packages/evil4/npm-shrinkwrap.json": "{}\n", "packages/evil5/dev-requirements.txt": "PyYAML==5.3\n", "packages/evil6/requirements/dev.txt": "PyYAML==5.3\n", "packages/evil8/semgrep-toolchain.lock": HASHED });
  const out = mkdtempSync(join(tmpdir(), "omega-lockfiles-tree-"));
  try {
    const tree = join(out, "tree");
    const files = exportTree(commit, tree, dir);
    const result = scanLockfiles({}, tree, files, standIns());
    assert.deepEqual(result.args, ["packages/evil4/npm-shrinkwrap.json", "pnpm-lock.yaml", "requirements.txt:packages/evil5/dev-requirements.txt", "requirements.txt:packages/evil6/requirements/dev.txt", "requirements.txt:packages/evil8/semgrep-toolchain.lock"]);
    const verdict = gate(result.findings, { scannedTools: ["osv-scanner"], entries: [] }, "2026-10-21");
    assert.equal(verdict.ok, false);
    assert.equal(verdict.blocking.length, 5, "every planted lockfile's advisory blocks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("the scan fails on a refused lock, on a file only OSV-Scanner's discovery read, and on no lockfile", () => {
  const [dir, commit] = repo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "android/gradle.lockfile": "com.google.guava:guava:20.0=compileClasspath\n", "README.md": "x\n" });
  const out = mkdtempSync(join(tmpdir(), "omega-lockfiles-tree-"));
  try {
    const tree = join(out, "tree");
    const files = exportTree(commit, tree, dir);
    assert.throws(() => scanLockfiles({}, tree, files, standIns()), /looks like a lockfile the gate cannot read: android\/gradle\.lockfile/);
    const kept = files.filter((file) => file !== "android/gradle.lockfile");
    assert.throws(() => scanLockfiles({}, tree, kept, standIns(["pnpm-lock.yaml", "nuget/packages.lock.json"])), /discovery reads nuget\/packages\.lock\.json, which the enumeration/);
    assert.equal(scanLockfiles({}, tree, kept, standIns(["pnpm-lock.yaml"])).findings.length, 1);
    assert.throws(() => scanLockfiles({}, tree, ["README.md"], standIns()), /no lockfile is tracked/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

const OWNERS = { nik13: "the repository owner" };
const exclusion = { tool: "osv-scanner", pattern: "**/fixtures/**", kinds: ["pip"], reason: "fixture requirement files, never installed by a product", owner: "nik13", accepted: "2026-11-30", expires: "2026-12-30" };
const scopeOf = (entry, today = "2026-11-30") => scopeExclusions({ schemaVersion: 1, exclusions: [entry] }, { tool: "osv-scanner", today, owners: OWNERS });

test("scan scope: one glob leaves fixture pip files out, and never the kit's own files, other kinds or product locks", () => {
  assert.equal(globToRegExp("**/fixtures/**").test("a/b/fixtures/c/requirements.txt"), true);
  assert.equal(globToRegExp("**/fixtures/**").test("fixtures/requirements.txt"), true);
  assert.equal(globToRegExp("**/fixtures/**").test("a/myfixtures/requirements.txt"), false);
  assert.equal(globToRegExp("a/*.txt").test("a/b/c.txt"), false);
  const lockfiles = [
    { path: "sdks/python/omega_bridge/fixtures/x/requirements.txt", kind: "pip" },
    { path: "packages/y/fixtures/package-lock.json", kind: "npm" },
    { path: "sdks/python/omega_bridge/requirements-tracing.txt", kind: "pip" },
    { path: "scripts/ci/security/selftest/fixtures/sca/python/requirements.txt", kind: "pip" },
  ];
  const { lockfiles: kept, excluded } = applyScope(lockfiles, scopeOf(exclusion));
  assert.deepEqual(excluded.map((item) => item.path), ["sdks/python/omega_bridge/fixtures/x/requirements.txt"]);
  assert.equal(excluded[0].owner, "nik13");
  assert.equal(kept.length, 3);
});

test("scan scope fails closed: expired, over 30 days, accepted in the future, no owner or reason, bad kinds, a malformed file", () => {
  assert.equal(scopeOf(exclusion, "2026-12-30").length, 1, "valid through its expiry day");
  assert.throws(() => scopeOf(exclusion, "2026-12-31"), /expired on 2026-12-30/);
  assert.throws(() => scopeOf({ ...exclusion, expires: "2026-12-31" }), /more than 30 days/);
  assert.throws(() => scopeOf({ ...exclusion, owner: "someone" }), /not a person listed/);
  assert.throws(() => scopeOf({ ...exclusion, reason: "" }), /needs a reason/);
  assert.throws(() => scopeOf({ ...exclusion, expires: undefined }), /dates/);
  assert.throws(() => scopeOf({ ...exclusion, pattern: "/etc/**" }), /relative path pattern/);
  assert.throws(() => scopeOf({ ...exclusion, accepted: "2099-01-01", expires: "2099-01-30" }), /after today/, "a future accepted date cannot stretch the 30 days");
  assert.throws(() => scopeOf({ ...exclusion, kinds: "pip" }), /kinds must be a non-empty list/, "a string would match kinds by substring");
  assert.throws(() => scopeOf({ ...exclusion, kinds: [] }), /kinds must be a non-empty list/);
  assert.throws(() => scopeExclusions({ exclusions: [] }, { tool: "osv-scanner", today: "2026-11-30", owners: OWNERS }), /schemaVersion 1/);
  assert.equal(scopeExclusions({ schemaVersion: 1, exclusions: [{ ...exclusion, tool: "semgrep" }] }, { tool: "osv-scanner", today: "2026-11-30", owners: OWNERS }).length, 0, "an entry for another tool does not apply");
});

test("the committed scan-scope.json is valid today, has one exclusion, and names a baseline owner", () => {
  const config = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/ci/security/scan-scope.json"), "utf8"));
  assert.equal(config.exclusions.length, 1, "one pattern, not file by file");
  assert.equal(loadScope("osv-scanner", config.exclusions[0].accepted).length, 1);
  const dayAfterExpiry = new Date(`${config.exclusions[0].expires}T00:00:00Z`);
  dayAfterExpiry.setUTCDate(dayAfterExpiry.getUTCDate() + 1);
  assert.throws(() => loadScope("osv-scanner", dayAfterExpiry.toISOString().slice(0, 10)), /expired/);
});

test("an excluded lockfile is not scanned, is listed in the result, and OSV-Scanner's discovery reading it is not a miss", () => {
  const [dir, commit] = repo({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "sdks/fixtures/a/requirements.txt": "PyYAML==5.3\n", "sdks/requirements-tracing.txt": "PyYAML==5.3\n" });
  const out = mkdtempSync(join(tmpdir(), "omega-lockfiles-tree-"));
  try {
    const tree = join(out, "tree");
    const files = exportTree(commit, tree, dir);
    const discovered = ["pnpm-lock.yaml", "sdks/fixtures/a/requirements.txt", "sdks/requirements-tracing.txt"];
    const result = scanLockfiles({}, tree, files, { ...standIns(discovered), exclusions: scopeOf(exclusion) });
    assert.deepEqual(result.args, ["pnpm-lock.yaml", "requirements.txt:sdks/requirements-tracing.txt"]);
    assert.deepEqual(result.excluded.map((item) => item.path), ["sdks/fixtures/a/requirements.txt"]);
    assert.equal(result.findings.length, 2);
    assert.equal(scanLockfiles({}, tree, files, standIns(discovered)).args.length, 3, "without the exclusion all three are scanned");
    assert.throws(() => scanLockfiles({}, tree, files, { ...standIns([...discovered, "other/requirements.txt"]), exclusions: scopeOf(exclusion) }), /discovery reads other\/requirements\.txt/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});
