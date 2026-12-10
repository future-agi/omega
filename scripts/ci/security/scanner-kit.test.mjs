// The scanner kit's own tests: the pins, the seed bookkeeping, the gate, and a self-test that must fail
// when a scanner goes quiet (lockfile enumeration: lockfiles.test.mjs). No scanner binary is needed here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { osvLevel } from "./adapters.mjs";
import { blocks, candidateKeys, entryId, gate } from "./gate.mjs";
import { LOCK, platformKey } from "./install.mjs";
import { dropSeedFindings, EXPECTED, REPO_ROOT, SEED_DIR, seedDrift } from "./seeds.mjs";
import { selftest } from "./selftest.mjs";

const DAY = 24 * 60 * 60 * 1000;
const BASELINE = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/ci/security/baseline.json"), "utf8"));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

test("every scanner pin has both platforms, digests for artifact and binary, and is old enough", () => {
  const pinnedOn = Date.parse(`${LOCK.pinnedOn}T23:59:59Z`);
  for (const [name, tool] of Object.entries(LOCK.tools)) {
    assert.ok((pinnedOn - Date.parse(`${tool.released}T00:00:00Z`)) / DAY >= LOCK.minAgeDays, `${name} ${tool.version} is too new`);
    assert.match(tool.reusedFrom, /^SEC-S0 8fdee531c/, `${name} reuses SEC-S0's pin`);
    for (const key of ["linux-x64", "darwin-arm64"]) {
      const artifact = tool.artifacts[key];
      assert.ok(artifact, `${name} ${key}`);
      if (artifact.files) for (const file of Object.values(artifact.files)) assert.match(file.sha256, /^[0-9a-f]{64}$/);
      else {
        assert.match(artifact.sha256, /^[0-9a-f]{64}$/);
        for (const binary of Object.keys(artifact.binaries)) assert.match(artifact.binarySha256[binary], /^[0-9a-f]{64}$/, `${name} ${binary}`);
      }
    }
  }
  const semgrep = LOCK.python.packages.semgrep;
  const pythonPinnedOn = Date.parse(`${LOCK.python.pinnedOn}T23:59:59Z`);
  assert.ok((pythonPinnedOn - Date.parse(`${semgrep.released}T00:00:00Z`)) / DAY >= LOCK.minAgeDays);
  assert.equal(sha256(readFileSync(join(REPO_ROOT, "scripts/ci/security", LOCK.python.lockFile))), LOCK.python.sha256, "the hashed Python lock is the one SEC-S0 recorded");
  assert.match(LOCK.rules["semgrep-rules"].commit, /^[0-9a-f]{40}$/);
  assert.equal(platformKey("linux", "x64"), "linux-x64");
  assert.equal(platformKey("darwin", "arm64"), "darwin-arm64");
  assert.throws(() => platformKey("win32", "x64"), /no scanner pins/);
});

test("the seed directory matches its recorded digests, and any drift is reported", () => {
  assert.deepEqual(seedDrift(), []);
  const root = mkdtempSync(join(tmpdir(), "omega-seeds-"));
  try {
    cpSync(join(REPO_ROOT, SEED_DIR), join(root, SEED_DIR), { recursive: true });
    writeFileSync(join(root, SEED_DIR, "secrets", "aws-access-key-id.txt"), "changed\n");
    writeFileSync(join(root, SEED_DIR, "planted.txt"), "not a recorded seed\n");
    rmSync(join(root, SEED_DIR, "workflows", "compliant.yml"));
    const drift = seedDrift(root).join("\n");
    assert.match(drift, /aws-access-key-id\.txt has sha256/);
    assert.match(drift, /planted\.txt is in the seed directory but not recorded/);
    assert.match(drift, /compliant\.yml is recorded in expected\.json but missing/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a real scan drops a finding on a recorded seed only while the file is byte-identical", () => {
  const seed = `${SEED_DIR}/secrets/aws-access-key-id.txt`;
  const bytes = readFileSync(join(REPO_ROOT, seed));
  const findings = [{ tool: "gitleaks", file: seed, fingerprint: "a" }, { tool: "gitleaks", file: `${SEED_DIR}/secrets/new.txt`, fingerprint: "b" }, { tool: "gitleaks", file: "packages/x.ts", fingerprint: "c" }];
  const intact = dropSeedFindings(findings, (finding) => (finding.file === seed ? bytes : Buffer.from("x")));
  assert.deepEqual(intact.seeds.map((item) => item.fingerprint), ["a"]);
  assert.deepEqual(intact.kept.map((item) => item.fingerprint), ["b", "c"]);
  const tampered = dropSeedFindings(findings.slice(0, 1), () => Buffer.from("tampered"));
  assert.deepEqual(tampered.kept.map((item) => item.fingerprint), ["a"], "a changed seed file is scanned like any other");
});

test("the gate blocks what the baseline does not list, an expired acceptance and an unknown tool", () => {
  // A fingerprint is a sha256 digest; each fixture's is the digest of its name.
  const finding = (tool, name, severity = "high") => ({ tool, fingerprint: sha256(name), rule: "r", file: "f", severity });
  const baseline = { scannedTools: ["gitleaks", "osv-scanner"], entries: [{ tool: "gitleaks", fingerprint: sha256("known"), reason: "fixture" }, { tool: "osv-scanner", fingerprint: sha256("old"), file: "f", reason: "accepted", expires: "2026-10-01" }, { tool: "osv-scanner", fingerprint: sha256("gone"), file: "f", reason: "fixed since" }] };
  const result = gate([finding("gitleaks", "known"), finding("gitleaks", "new"), finding("osv-scanner", "old"), finding("osv-scanner", "medium", "medium"), finding("trivy", "x")], baseline, "2026-10-20");
  assert.equal(result.ok, false);
  assert.deepEqual(result.blocking.map((item) => item.fingerprint), [sha256("new"), sha256("x")]);
  assert.deepEqual(result.expired.map((item) => item.fingerprint), [sha256("old")]);
  assert.deepEqual(result.accepted.map((item) => item.fingerprint), [sha256("known")]);
  assert.deepEqual(result.reported.map((item) => item.fingerprint), [sha256("medium")]);
  assert.deepEqual(result.stale.map((item) => item.fingerprint), [sha256("gone")]);
  assert.equal(gate([finding("gitleaks", "known")], { ...baseline, scannedTools: ["gitleaks"] }, "2026-10-20").ok, true);
  const silent = gate([finding("gitleaks", "known")], baseline, "2026-10-20");
  assert.deepEqual(silent.empty, [{ tool: "osv-scanner", stale: 2 }], "fix round 2: a complete scan in which a tool found nothing while its entries went stale blocks");
  assert.equal(silent.ok, false);
  assert.deepEqual(gate([], { ...baseline, scannedTools: [] }, "2026-10-20").stale, [], "a commit-range scan never calls an entry stale");
  assert.ok(blocks(finding("semgrep", "s", "high")), "a high-impact Semgrep finding blocks");
  assert.ok(!blocks(finding("semgrep", "s", "medium")), "a medium Semgrep finding is reported, as L26 sets the bar at high");
  assert.ok(!blocks(finding("osv-scanner", "m", "medium")));
  assert.equal(osvLevel("9.8"), "critical");
  assert.equal(osvLevel("7.0"), "high");
  assert.equal(osvLevel(""), "high", "an advisory without a score (a malicious package) blocks");
});

test("an OSV acceptance follows its advisory under another alias, for that package only (fix round 1)", () => {
  // 2026-10-20: osv.dev added PYSEC-2026-4320 beside GHSA-6q48-6c7w-9gw2 (certifi 2026.7.22) and
  // OSV-Scanner began naming the group by the PYSEC id, so the reviewed GHSA entry matched nothing and
  // the same advisory blocked as new. The gate now matches the entry through the group's aliases.
  // The fingerprint of an advisory is the sha256 of package:advisory id; an alias is digested the same way.
  const osv = (pkg, ids, severity = "critical") => ({ tool: "osv-scanner", rule: ids[ids.length - 1], ids: [...ids].sort(), package: pkg, file: "f", severity, fingerprint: sha256(`${pkg}:${ids[ids.length - 1]}`) });
  const entry = (identity, expires = "2026-10-28") => ({ tool: "osv-scanner", fingerprint: sha256(identity), file: "f", reason: "accepted", expires });
  const baseline = { scannedTools: ["osv-scanner"], entries: [entry("PyPI:certifi@2026.7.22:GHSA-6q48-6c7w-9gw2"), entry("npm:x@1.0.0:GHSA-aaaa-bbbb-cccc", "2026-10-01")] };
  const renamed = osv("PyPI:certifi@2026.7.22", ["GHSA-6q48-6c7w-9gw2", "PYSEC-2026-4320"]);
  assert.deepEqual(candidateKeys(renamed), [`osv-scanner|f|${sha256("PyPI:certifi@2026.7.22:PYSEC-2026-4320")}`, `osv-scanner|f|${sha256("PyPI:certifi@2026.7.22:GHSA-6q48-6c7w-9gw2")}`]);
  const result = gate([renamed, osv("PyPI:certifi@2026.8.1", ["GHSA-6q48-6c7w-9gw2", "PYSEC-2026-4320"]), osv("npm:x@1.0.0", ["GHSA-aaaa-bbbb-cccc", "PYSEC-2026-9"])], baseline, "2026-10-20");
  assert.deepEqual(result.accepted.map((item) => item.fingerprint), [sha256("PyPI:certifi@2026.7.22:PYSEC-2026-4320")], "the renamed advisory is the reviewed one");
  assert.deepEqual(result.blocking.map((item) => item.package), ["PyPI:certifi@2026.8.1"], "another version of the package is not covered");
  assert.deepEqual(result.expired.map((item) => item.package), ["npm:x@1.0.0"], "an alias match still expires");
  assert.deepEqual(result.stale, [], "an entry matched through an alias is not stale");
  assert.deepEqual(candidateKeys({ tool: "gitleaks", fingerprint: sha256("k"), ids: ["other"], package: "p" }), [`gitleaks|${sha256("k")}`], "aliases are an OSV notion only");
});

test("an OSV acceptance covers only the lockfile its entry names (fix round 3)", () => {
  // Verify 3: once Semgrep's hashed lock was scanned, its certifi 2026.7.22 passed through the entry
  // written for the bench requirements file, whose reason (a deps.dev resolution of an optional
  // benchmark requirement) says nothing about the scanner kit's own install.
  const finding = (file) => ({ tool: "osv-scanner", rule: "PYSEC-2026-4320", ids: ["GHSA-6q48-6c7w-9gw2", "PYSEC-2026-4320"], package: "PyPI:certifi@2026.7.22", file, severity: "critical", fingerprint: sha256("PyPI:certifi@2026.7.22:PYSEC-2026-4320") });
  const bench = { tool: "osv-scanner", fingerprint: sha256("PyPI:certifi@2026.7.22:GHSA-6q48-6c7w-9gw2"), file: "bench/sources/requirements-optional.txt", reason: "bench only", expires: "2026-10-28" };
  const result = gate([finding("bench/sources/requirements-optional.txt"), finding("scripts/ci/security/python-requirements.lock")], { scannedTools: ["osv-scanner"], entries: [bench] }, "2026-10-21");
  assert.deepEqual(result.accepted.map((item) => item.file), ["bench/sources/requirements-optional.txt"]);
  assert.deepEqual(result.blocking.map((item) => item.file), ["scripts/ci/security/python-requirements.lock"], "the same advisory in another lockfile is a new finding");
  const noFile = gate([finding("bench/sources/requirements-optional.txt")], { scannedTools: ["osv-scanner"], entries: [{ ...bench, file: undefined }] }, "2026-10-21");
  assert.equal(noFile.blocking.length, 1, "an OSV entry that names no lockfile accepts nothing");
  assert.notEqual(entryId(bench), entryId({ ...bench, file: "scripts/ci/security/python-requirements.lock" }), "one advisory may be accepted in two lockfiles, each with its own reason");
});

test("a scanner's real path under a symlinked root is named relative to that root (fix round 1)", async () => {
  // On macOS the temporary directory is /var/folders/..., a symlink to /private/var; OSV-Scanner
  // reports the real path, which made receipts name "../../../private/var/.../pnpm-lock.yaml".
  const { osvScanner, within } = await import("./adapters.mjs");
  const { mkdirSync, symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "omega-realpath-"));
  try {
    mkdirSync(join(dir, "real", "bench"), { recursive: true });
    symlinkSync(join(dir, "real"), join(dir, "link"));
    writeFileSync(join(dir, "real", "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const fake = join(dir, "osv-scanner");
    // Reports the lockfile by its real path (pwd -P), as OSV-Scanner does.
    writeFileSync(fake, [
      "#!/bin/sh",
      'p="$(pwd -P)/pnpm-lock.yaml"',
      'printf \'{"results":[{"source":{"path":"%s"},"packages":[{"package":{"ecosystem":"npm","name":"vite","version":"6.4.2"},"groups":[{"ids":["GHSA-587h-7wmj-h5pm"],"aliases":["CVE-2026-112942"],"max_severity":"7.5"}]}]}]}\' "$p"',
      "exit 1",
      "",
    ].join("\n"));
    chmodSync(fake, 0o755);
    const [finding] = osvScanner({ "osv-scanner": fake }, ["pnpm-lock.yaml"], join(dir, "link"));
    assert.equal(finding.file, "pnpm-lock.yaml");
    assert.equal(finding.fingerprint, sha256("npm:vite@6.4.2:GHSA-587h-7wmj-h5pm"), "an advisory's fingerprint is the sha256 of package:advisory id");
    assert.equal(Object.hasOwn(finding, "key"), false, "a finding carries its identity as fingerprint");
    assert.equal(within(join(dir, "link"), join(dir, "real", "bench")), "bench");
    assert.equal(within(join(dir, "link"), "bench/missing.txt"), "bench/missing.txt", "a relative name that does not exist is kept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the baseline is exact: one entry per fingerprint, every entry explained, every dependency acceptance owned by a person and dated", () => {
  const people = Object.fromEntries(Object.entries(BASELINE.owners ?? {}).filter(([login]) => !login.startsWith("$")));
  for (const login of Object.keys(people)) assert.match(login, /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, `${login} is a GitHub login`);
  const keys = BASELINE.entries.map(entryId);
  assert.equal(new Set(keys).size, keys.length);
  for (const entry of BASELINE.entries) {
    assert.ok(entry.reason && entry.fingerprint && entry.tool, JSON.stringify(entry));
    assert.equal(Object.hasOwn(entry, "key"), false, `${entry.tool} ${entry.rule}: an entry names its identity fingerprint, never key (run node scripts/ci/security/baseline-migrate.mjs)`);
    assert.match(entry.fingerprint, /^[0-9a-f]{64}$/, `${entry.tool} ${entry.rule}: a fingerprint is a bare sha256 digest (run node scripts/ci/security/baseline-migrate.mjs)`);
    if (entry.tool === "osv-scanner") assert.ok(entry.file && !entry.file.startsWith("requirements.txt:"), `${entry.fingerprint}: an accepted advisory names the lockfile it is accepted in`);
    if (entry.tool === "gitleaks") {
      assert.equal(entry.expires, undefined, "a reviewed false positive does not expire");
    } else if (entry.tool === "semgrep" && entry.kind === "false-positive") {
      // A Semgrep match read in context and found not to be a vulnerability: its fingerprint digests the
      // sha256 of the matched source, so any edit to those lines makes it a new finding that must be read again.
      assert.equal(entry.expires, undefined);
      assert.ok(entry.reviewed, "a false positive says who read it and when");
    } else {
      const what = `${entry.tool} ${entry.fingerprint}`;
      assert.match(entry.expires, /^\d{4}-\d{2}-\d{2}$/, `${what}: an accepted risk expires`);
      // Fix round 1: an owner is a person (a GitHub login listed in owners), never a lane or programme.
      assert.ok(Object.hasOwn(people, entry.owner ?? ""), `${what}: owner ${JSON.stringify(entry.owner)} is not a person listed in baseline.json owners`);
      assert.ok(entry.tracking, `${what}: an accepted risk names the work that fixes it`);
      const accepted = /^(\d{4}-\d{2}-\d{2}) /.exec(entry.accepted ?? "")?.[1];
      assert.ok(accepted, `${what}: accepted starts with the date it was accepted`);
      const days = (Date.parse(`${entry.expires}T00:00:00Z`) - Date.parse(`${accepted}T00:00:00Z`)) / DAY;
      assert.ok(days > 0 && days <= 30, `${what}: accepted ${accepted}, expires ${entry.expires}; an acceptance lasts at most 30 days`);
    }
  }
});

test("the self-test fails when a scanner reports nothing on its seed", () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-quiet-"));
  try {
    const quiet = join(dir, "gitleaks");
    // A gitleaks that runs, exits 0 and writes an empty report: the silent failure the self-test exists for.
    writeFileSync(quiet, '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "--report-path" ]; then echo "[]" > "$2"; fi; shift; done\nexit 0\n');
    chmodSync(quiet, 0o755);
    const result = selftest({ gitleaks: quiet }, ["gitleaks"]);
    assert.equal(result.ok, false);
    const check = result.checks.find((item) => item.tool === "gitleaks" && item.seed === "secrets/aws-access-key-id.txt");
    assert.deepEqual(check.missing, ["aws-access-token"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expected.json gives every tree scanner a seed, and the two workflow seeds the plan names are there", () => {
  assert.deepEqual([...new Set(EXPECTED.tree.map((check) => check.tool))].sort(), ["gitleaks", "osv-scanner", "semgrep"]);
  assert.deepEqual(EXPECTED.workflows["workflows/mutable-action-ref.yml"], { policy: ["action-not-pinned"], actionlint: [], zizmor: ["unpinned-uses"] });
  assert.deepEqual(EXPECTED.workflows["workflows/injectable-expression.yml"], { policy: ["untrusted-expression-in-run"], actionlint: ["expression"], zizmor: ["template-injection"] });
});

test("the scan and gate CLIs write their receipts into a directory that does not exist yet", async () => {
  // Run 3 of the act proof: scan.mjs used dirname without importing it, so every real scan in CI
  // failed after scanning. This runs both CLIs end to end with a stand-in gitleaks.
  const { spawnSync } = await import("node:child_process");
  const { existsSync, mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "omega-cli-"));
  try {
    mkdirSync(join(dir, "tools", "bin"), { recursive: true });
    const fake = join(dir, "tools", "bin", "gitleaks");
    writeFileSync(fake, '#!/bin/sh\nwhile [ $# -gt 0 ]; do if [ "$1" = "--report-path" ]; then echo "[]" > "$2"; fi; shift; done\nexit 0\n');
    chmodSync(fake, 0o755);
    writeFileSync(join(dir, "tools", "tools.json"), JSON.stringify({ platform: "test", paths: { gitleaks: fake }, versions: {} }));
    const out = join(dir, "receipts", "nested", "scan.json");
    const scan = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/ci/security/scan.mjs"), "--tools", join(dir, "tools"), "--tool", "gitleaks", "--mode", "history", "--out", out], { encoding: "utf8", env: { ...process.env, RUNNER_TEMP: dir } });
    assert.equal(scan.status, 0, scan.stderr);
    assert.ok(existsSync(out));
    const gateOut = join(dir, "receipts", "other", "gate.json");
    const gateRun = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/ci/security/gate.mjs"), "--findings", out, "--out", gateOut], { encoding: "utf8" });
    // The stand-in reports nothing over every commit while the baseline holds reviewed gitleaks
    // entries: the floor (fix round 2) blocks such a scan, and the receipt is still written.
    assert.equal(gateRun.status, 1, gateRun.stdout + gateRun.stderr);
    assert.match(gateRun.stdout, /BLOCK {2}gitleaks: a complete scan reported no finding while \d+ reviewed baseline entries went stale/);
    assert.ok(existsSync(gateOut));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Semgrep id loses its config directory prefix, in the forms seen on a Mac and under act", async () => {
  const { semgrepRuleId } = await import("./adapters.mjs");
  const configs = ["/tmp/tools/semgrep-rules.yaml", "/home/omega/x/lane/scripts/ci/security/semgrep/omega-rules.yaml"];
  assert.equal(semgrepRuleId("tmp.tools.javascript.express.security.injection.tainted-sql-string.tainted-sql-string", configs, "/tmp/scan"), "javascript.express.security.injection.tainted-sql-string.tainted-sql-string");
  assert.equal(semgrepRuleId("home.omega.x.lane.scripts.ci.security.semgrep.omega.js.sql-built-from-strings", configs, "/tmp/scan"), "omega.js.sql-built-from-strings", "a path that itself contains 'omega.' is not cut short");
  assert.equal(semgrepRuleId("Volumes.ssd.t.kit-tools.python.flask.x", ["/Volumes/ssd/t/kit-tools/semgrep-rules.yaml"], "/Volumes/ssd/t/seeds"), "python.flask.x");
  assert.equal(semgrepRuleId("other.rule", configs, "/tmp/scan"), "other.rule", "an id from no known config is left as it is");
});

test("gitleaks runs with its own allow paths closed: no inline marker, no .gitleaksignore (fix round 1)", async () => {
  const { gitleaks } = await import("./adapters.mjs");
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "omega-allowpaths-"));
  const log = join(dir, "log.txt");
  const previous = process.env.OMEGA_FAKE_GITLEAKS_LOG;
  try {
    // A stand-in gitleaks that records how it was run: its arguments, GIT_DIR, and what the ignore
    // path and the scanned source hold (gitleaks reads a .gitleaksignore from both).
    const fake = join(dir, "gitleaks");
    writeFileSync(fake, [
      "#!/bin/sh",
      'log="$OMEGA_FAKE_GITLEAKS_LOG"',
      '{ echo "git_dir=$GIT_DIR"; echo "source_entries=$(ls -A "$2" | wc -l | tr -d " ")"; } > "$log"',
      'prev=""',
      'for a in "$@"; do',
      '  echo "arg=$a" >> "$log"',
      '  if [ "$prev" = "--report-path" ]; then echo "[]" > "$a"; fi',
      '  if [ "$prev" = "--gitleaks-ignore-path" ]; then echo "ignore_entries=$(ls -A "$a" | wc -l | tr -d " ")" >> "$log"; fi',
      '  prev="$a"',
      "done",
      "exit 0",
      "",
    ].join("\n"));
    chmodSync(fake, 0o755);
    process.env.OMEGA_FAKE_GITLEAKS_LOG = log;
    const config = join(REPO_ROOT, "scripts/ci/security/gitleaks.toml");
    const recorded = () => readFileSync(log, "utf8").split("\n").filter(Boolean);

    gitleaks({ gitleaks: fake }, { mode: "git", target: REPO_ROOT, logOpts: "HEAD~1..HEAD", config });
    const git = recorded();
    assert.ok(git.includes("arg=--ignore-gitleaks-allow"), git.join("\n"));
    assert.equal(git[git.indexOf("arg=--max-archive-depth") + 1], "arg=8", "fix round 3: archives are opened in a git scan");
    assert.ok(git.includes("ignore_entries=0"), "the ignore path is an empty directory");
    assert.ok(git.includes("source_entries=0"), "a git scan runs from an empty directory, so the checkout's .gitleaksignore is never read");
    assert.ok(git.includes(`git_dir=${execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: REPO_ROOT, encoding: "utf8" }).trim()}`));

    const tree = join(dir, "tree");
    mkdirSync(tree);
    writeFileSync(join(tree, "a.js"), "x\n");
    gitleaks({ gitleaks: fake }, { mode: "dir", target: tree, config });
    assert.ok(recorded().includes("arg=--ignore-gitleaks-allow"));
    assert.equal(recorded()[recorded().indexOf("arg=--max-archive-depth") + 1], "arg=8", "fix round 3: archives are opened in a tree scan");
    writeFileSync(join(tree, ".gitleaksignore"), "a.js:aws-access-token:1\n");
    assert.throws(() => gitleaks({ gitleaks: fake }, { mode: "dir", target: tree, config }), /\.gitleaksignore would make gitleaks skip findings/);
  } finally {
    if (previous === undefined) delete process.env.OMEGA_FAKE_GITLEAKS_LOG;
    else process.env.OMEGA_FAKE_GITLEAKS_LOG = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
