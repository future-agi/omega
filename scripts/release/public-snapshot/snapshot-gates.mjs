// The checks a public snapshot must pass, run inside the built repository.
//
// Each gate returns { name, ok, detail } and never throws for a failed check, so the receipt lists
// every result. A gate whose tool is missing FAILS (it does not skip): a scan that did not run is
// not a clean scan.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { CHANGESET_README, RELEASE_TEXT_POINTER } from "./curate-release-text.mjs";
import { lintConfig } from "./gitleaks-allowlist.mjs";
import { coverageLine, scanGitHistory } from "./gitleaks-coverage.mjs";
import { describeShape, fingerprint, normalizeReport } from "./secret-findings.mjs";
import { isolatedGitEnv } from "./snapshot-git.mjs";

function run(command, args, { cwd, env = {}, timeoutMs = 30 * 60 * 1000 } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: isolatedGitEnv(env),
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
  });
  return {
    status: result.error ? null : result.status,
    error: result.error ? result.error.message : null,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

function tail(text, lines = 12) {
  return String(text).trim().split("\n").slice(-lines).join("\n");
}

export function toolVersion(command, args) {
  const result = run(command, args, { timeoutMs: 60 * 1000 });
  if (result.status !== 0) return null;
  return `${result.stdout}${result.stderr}`.trim().split("\n").pop() ?? null;
}

// The repository's own hygiene gate. `gateScript` may come from another tree (the release line's
// gate is applied to the papers tree, so both trees are judged by the same rules).
export function hygieneGate(directory, { gateScript = join(directory, "scripts/check-repository-hygiene.mjs") } = {}) {
  if (!existsSync(gateScript)) return { name: "repository-hygiene", ok: false, detail: `gate script missing: ${gateScript}` };
  const result = run(process.execPath, [gateScript], { cwd: directory });
  return { name: "repository-hygiene", ok: result.status === 0, detail: tail(`${result.stdout}${result.stderr}`) };
}

// The security-policy check of `directory`. The policy script judges the tree it lives in, so it is
// imported and pointed at `directory`: that way the release line's script can judge another tree
// (the papers tree has no copy of its own), exactly as the hygiene gate does.
const POLICY_PROGRAM = "const [script, root] = process.argv.slice(1); const policy = await import(script); process.exitCode = await policy.main([], { root });";

export function securityPolicyGate(directory, { gateScript = join(directory, "scripts/check-security-policy.mjs") } = {}) {
  if (!existsSync(gateScript)) return { name: "security-policy", ok: false, detail: `gate script missing: ${gateScript}` };
  const result = run(process.execPath, ["--input-type=module", "-e", POLICY_PROGRAM, pathToFileURL(gateScript).href, directory], { cwd: directory });
  // The whole report (its summary line and every finding), not a tail: the papers tree's record is
  // read as the list of what does not hold there.
  return { name: "security-policy", ok: result.status === 0, detail: tail(`${result.stdout}${result.stderr}`, 200) };
}

// The gitleaks gates read their allowlist from the tree they gate, so the config is checked first:
// it may hold reviewed exact values only (gitleaks-allowlist.mjs lintConfig), never a broad regex,
// a `paths` or `stopwords` key or a second allowlist, any of which would turn the gates green unseen.
export function gitleaksConfigGate(config) {
  const name = "gitleaks-config-exact";
  if (!existsSync(config)) return { name, ok: false, detail: `config missing: ${config}` };
  const { ok, values, problems } = lintConfig(readFileSync(config, "utf8"));
  return { name, ok, detail: ok ? `${values} reviewed exact value(s), nothing broader; a TOML parser reads the same ${values} pattern(s)` : problems.join("\n") };
}

// Fresh random values of two credential shapes the default rules report. A config that hides
// them is broader than exact reviewed values, whatever its text looks like. Each value is drawn
// again until its entropy clears the rules' thresholds (3 bits per character) with room to spare,
// so the check never fails by chance.
function shannon(value) {
  return describeShape(value).entropy;
}

function draw(prefix, alphabet, length, minimum) {
  for (;;) {
    const bytes = randomBytes(length);
    const value = prefix + Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
    if (shannon(value) >= minimum) return value;
  }
}

export function canaryValues() {
  const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return [
    { rule: "aws-access-token", value: draw("AK" + "IA", `${upper}234567`, 16, 3.6) },
    { rule: "github-pat", value: draw("gh" + "p_", `${upper}${upper.toLowerCase()}0123456789`, 36, 4.5) },
  ];
}

// gitleaks itself, run with the config on a scratch directory holding the canaries, must report
// every one. This is the config's behaviour, checked by its consumer; gitleaks-config-exact checks
// its text. The canaries are fresh on every run and never written outside the scratch directory.
export function gitleaksCanaryGate(configPath, { gitleaks = "gitleaks" } = {}) {
  const name = "gitleaks-config-canary";
  // gitleaks runs in the scratch directory, so a relative path would name a file that is not there.
  const config = resolve(configPath);
  if (!existsSync(config)) return { name, ok: false, detail: `config missing: ${config}` };
  const scratch = mkdtempSync(join(tmpdir(), "omega-gitleaks-canary-"));
  try {
    const canaries = canaryValues();
    writeFileSync(join(scratch, "canary.env"), canaries.map((canary, index) => `CANARY_${index}=${canary.value}\n`).join(""));
    const result = run(gitleaks, ["dir", "--no-banner", "-l", "error", "-c", config, "-i", scratch, "--ignore-gitleaks-allow", "-f", "json", "-r", "-", "--exit-code", "0", "."], { cwd: scratch });
    if (result.status !== 0) return { name, ok: false, detail: result.error ?? tail(result.stderr) };
    const reported = new Set(normalizeReport("gitleaks", result.stdout).map((finding) => `${finding.rule}:${finding.fp12}`));
    const missed = canaries.filter((canary) => !reported.has(`${canary.rule}:${fingerprint(canary.value)}`)).map((canary) => canary.rule);
    return {
      name,
      ok: missed.length === 0,
      detail: missed.length === 0
        ? `${canaries.length} of ${canaries.length} fresh canaries reported (${canaries.map((canary) => canary.rule).join(", ")})`
        : `the config hides fresh canaries: ${missed.join(", ")}`,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// A tree can silence gitleaks from the inside in two ways: an inline allow comment (turned off with
// --ignore-gitleaks-allow) and a `.gitleaksignore` file, which gitleaks reads from the scanned
// directory whatever --gitleaks-ignore-path says. So a tree with that file fails, and the reviewed
// exact values in the linted `.gitleaks.toml` are the only way a finding is cleared.
function gitleaksIgnoreFile(directory) {
  return existsSync(join(directory, ".gitleaksignore")) ? `${directory} has a .gitleaksignore, which gitleaks always reads` : null;
}

// gitleaks on the working tree (`dir`) or on every commit of the repository (`git`). Zero findings
// is the bar (READINESS L26). The raw report goes straight into the normalizer, so no secret value
// is written anywhere; the gate keeps only rule, file, line and fingerprint. The `git` mode also
// requires that gitleaks scanned every commit with something to scan (gitleaks-coverage.mjs).
export function gitleaksGate(directory, { mode, config: configPath = join(directory, ".gitleaks.toml"), gitleaks = "gitleaks", attempts = 2 }) {
  const name = `gitleaks-${mode}`;
  const config = resolve(configPath);
  if (!existsSync(config)) return { name, ok: false, detail: `config missing: ${config}` };
  const ignoreFile = gitleaksIgnoreFile(directory);
  if (ignoreFile) return { name, ok: false, detail: ignoreFile };
  const keep = (findings) => findings.map(({ rule, file, line, commit, fp12 }) => ({ rule, file, line, commit, fp12 }));
  if (mode === "git") {
    const scan = scanGitHistory({ repo: directory, revisions: ["--all"], config, gitleaks, attempts });
    const coverage = { expected: scan.expected, runs: scan.runs };
    if (scan.error) return { name, ok: false, detail: scan.error, coverage, findings: keep(scan.findings) };
    const counted = scan.findings.length === 0 ? "0 findings" : `${scan.findings.length} finding(s)`;
    return {
      name,
      ok: scan.ok && scan.findings.length === 0,
      detail: `${scan.ok ? "" : "INCOMPLETE SCAN: "}${counted}; ${coverageLine(scan)}`,
      coverage,
      findings: keep(scan.findings),
    };
  }
  const ignoreDirectory = mkdtempSync(join(tmpdir(), "omega-gitleaks-ignore-"));
  let result;
  try {
    result = run(gitleaks, [
      "dir", "--no-banner", "-l", "error", "-c", config, "-i", ignoreDirectory, "--ignore-gitleaks-allow",
      "-f", "json", "-r", "-", "--exit-code", "0", ".",
    ], { cwd: directory });
  } finally {
    rmSync(ignoreDirectory, { recursive: true, force: true });
  }
  if (result.status !== 0) return { name, ok: false, detail: result.error ?? tail(result.stderr) };
  let findings;
  try {
    findings = normalizeReport("gitleaks", result.stdout);
  } catch (error) {
    return { name, ok: false, detail: `unreadable report: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { name, ok: findings.length === 0, detail: findings.length === 0 ? "0 findings" : `${findings.length} finding(s)`, findings: keep(findings) };
}

// trufflehog skips any line holding its inline ignore marker, and has no switch to stop that, so a
// tree with one fails. The marker is assembled here, so this file does not hold it.
const TRUFFLEHOG_IGNORE = ["trufflehog", "ignore"].join(":");

// trufflehog with live verification: any verified credential fails the snapshot. Unverified
// matches are reported by count only; gitleaks above is the exhaustive pattern scan.
export function trufflehogGate(directory, { trufflehog = "trufflehog" } = {}) {
  const marked = run("git", ["grep", "-l", "-F", "--cached", "-e", TRUFFLEHOG_IGNORE], { cwd: directory });
  if (marked.status === 0) {
    const files = marked.stdout.split("\n").filter(Boolean);
    return { name: "trufflehog-verified", ok: false, detail: `${files.length} file(s) hold trufflehog's inline ignore marker, which it always honors: ${files.slice(0, 5).join(", ")}` };
  }
  if (marked.status !== 1) return { name: "trufflehog-verified", ok: false, detail: `cannot check for inline ignore markers: ${marked.error ?? tail(marked.stderr)}` };
  const result = run(trufflehog, ["filesystem", directory, "--results=verified,unknown", "--json", "--no-update", "--concurrency", "4"], {
    cwd: directory,
  });
  if (result.status !== 0) return { name: "trufflehog-verified", ok: false, detail: result.error ?? tail(result.stderr) };
  const findings = normalizeReport("trufflehog", result.stdout);
  const verified = findings.filter((finding) => finding.verified);
  const unknown = findings.length - verified.length;
  return {
    name: "trufflehog-verified",
    ok: verified.length === 0,
    detail: `${verified.length} verified, ${unknown} unverifiable (verification could not reach a host)`,
    findings: verified.map(({ rule, file, line, fp12 }) => ({ rule, file, line, fp12 })),
  };
}

// The repository's own publish gate: every object reachable from `ref`, by path and by shape.
export function boundaryHistoryGate(directory, ref, { gateScript = join(directory, "scripts/check-product-boundary-history.mjs") } = {}) {
  const name = `product-boundary-history:${ref}`;
  if (!existsSync(gateScript)) return { name, ok: false, detail: `gate script missing: ${gateScript}` };
  const result = run(process.execPath, [gateScript, "--ref", ref, "--repo", directory], { cwd: directory });
  return { name, ok: result.status === 0, detail: tail(`${result.stdout}${result.stderr}`, 30) };
}

// Strings that must not appear anywhere in the tree, checked byte for byte with `git grep`.
// Used for the papers scrub: every replaced identifier is listed, and one hit fails the build.
export function absentStringsGate(directory, strings) {
  const hits = [];
  for (const value of strings) {
    const result = run("git", ["grep", "-l", "-F", "--cached", "-e", value], { cwd: directory });
    if (result.status === 0) hits.push(...result.stdout.split("\n").filter(Boolean));
    else if (result.status !== 1) return { name: "scrubbed-identifiers-absent", ok: false, detail: tail(result.stderr) };
  }
  const files = [...new Set(hits)].sort();
  return {
    name: "scrubbed-identifiers-absent",
    ok: files.length === 0,
    detail: files.length === 0 ? `${strings.length} identifier(s) absent` : `still present in ${files.join(", ")}`,
  };
}

// The public text of a release is the curated notes (curate-release-text.mjs), so the tree holds no
// raw changeset and no hand-written changelog. The whole tree is walked without following links
// (only the repository's own `.git` is skipped), and names are matched without regard to case:
//   - in any `.changeset` directory, at any depth, a Markdown file fails, except a regular
//     `.changeset/README.md` at the root of the tree;
//   - a file named CHANGELOG (bare, .md, .markdown, .mdx, .txt or .rst, in any case) anywhere fails
//     unless it is a regular file holding exactly RELEASE_TEXT_POINTER;
//   - a link or a non-regular entry under either kind of name fails, as does a `.changeset` that is
//     not a plain directory.
const CHANGELOG_NAME = /^changelog(\.(md|markdown|mdx|txt|rst))?$/i;

export function releaseTextGate(directory) {
  const name = "release-text";
  const root = resolve(directory);
  if (!existsSync(root)) return { name, ok: false, detail: `tree missing: ${root}` };
  const pointer = Buffer.from(RELEASE_TEXT_POINTER, "utf8");
  const changesets = [];
  const changelogs = [];
  let curated = 0;
  let changesetDirectories = 0;
  const walk = (absolute, relative, inChangeset) => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (!relative && entry.name === ".git") continue;
      const full = join(absolute, entry.name);
      const changesetDirectory = /^\.changeset$/i.test(entry.name);
      if (entry.isDirectory()) {
        if (changesetDirectory) changesetDirectories += 1;
        walk(full, path, inChangeset || changesetDirectory);
        continue;
      }
      if (changesetDirectory) {
        changesets.push(`${path} (not a directory)`);
        continue;
      }
      if (inChangeset && /\.md$/i.test(entry.name)) {
        if (path === `.changeset/${CHANGESET_README}` && entry.isFile()) continue;
        changesets.push(entry.isFile() ? path : `${path} (not a regular file)`);
        continue;
      }
      if (CHANGELOG_NAME.test(entry.name)) {
        if (!entry.isFile()) changelogs.push(`${path} (not a regular file)`);
        else if (!readFileSync(full).equals(pointer)) changelogs.push(path);
        else curated += 1;
      }
    }
  };
  try {
    if (!lstatSync(root).isDirectory()) return { name, ok: false, detail: `not a directory: ${root}` };
    walk(root, "", false);
  } catch (error) {
    return { name, ok: false, detail: `cannot read the tree: ${error instanceof Error ? error.message : String(error)}` };
  }
  const problems = [...changesets.sort(), ...changelogs.sort()];
  const counts = `${changesets.length} raw changeset(s), ${changelogs.length} changelog(s) other than the pointer text, ${curated} changelog(s) holding the pointer text, ${changesetDirectories} .changeset director${changesetDirectories === 1 ? "y" : "ies"}`;
  if (problems.length === 0) return { name, ok: true, detail: counts, changesets: 0, changelogs: 0, curated };
  const shown = problems.slice(0, 20).join(", ");
  return {
    name,
    ok: false,
    detail: `${counts}; run curate-release-text.mjs on the release tip: ${shown}${problems.length > 20 ? `, and ${problems.length - 20} more` : ""}`,
    changesets: changesets.length,
    changelogs: changelogs.length,
    curated,
    files: problems,
  };
}
