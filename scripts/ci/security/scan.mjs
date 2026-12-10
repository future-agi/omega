#!/usr/bin/env node
// A real scan of this repository with one pinned scanner; findings go to the gate (gate.mjs).
//
//   node scripts/ci/security/scan.mjs --tools <dir> --tool gitleaks --mode tree|range|history [--base <sha>] [--head <sha>] --out <scan.json>
//   node scripts/ci/security/scan.mjs --tools <dir> --tool osv-scanner --out <scan.json>
//   node scripts/ci/security/scan.mjs --tools <dir> --tool semgrep --out <scan.json> [--jobs N]   (N workers, 4 GB each at most; default: Semgrep's own)
//
// Tree scans read the commit's tracked blobs, written byte for byte from the object store (exportTree;
// never the working tree or anything a job wrote beside it). gitleaks `range` reads the commits
// base..head (a pull request or a push), `history` every commit. OSV-Scanner reads every dependency
// lockfile lockfiles.mjs enumerates among the commit's blobs (by name per ecosystem, by content for a
// pip lock under any name, the seeds' included), and the scan fails when a tracked file looks like a
// lockfile the gate cannot read, when OSV-Scanner's own discovery over the same tree finds a file the
// enumeration did not list, or when a listed lockfile comes back with no package (fix round 3).
// Semgrep must report every tracked JavaScript, TypeScript and Python file as scanned. Findings on
// recorded, byte-identical seed files are dropped (seeds.mjs); everything else goes to --out.
// Exit 0 scanned (whatever was found; the gate decides); 1 the scan itself failed; 2 usage.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gitleaks, osvDiscover, osvScanner, SEMGREP_TARGET, semgrep } from "./adapters.mjs";
import { applyScope, lockfilesOf, osvArguments, scopeExclusions, unlisted } from "./lockfiles.mjs";
import { dropSeedFindings, REPO_ROOT } from "./seeds.mjs";

const SHA = /^[0-9a-f]{40}$/;
const CONFIG = join(REPO_ROOT, "scripts/ci/security/gitleaks.toml");
const SCOPE = join(REPO_ROOT, "scripts/ci/security/scan-scope.json");
const BASELINE = join(REPO_ROOT, "scripts/ci/security/baseline.json");

/** The reviewed scan-scope exclusions that apply to `tool` today; throws when one is malformed or expired. */
export function loadScope(tool, today = new Date().toISOString().slice(0, 10), { scopeFile = SCOPE, baselineFile = BASELINE } = {}) {
  const owners = JSON.parse(readFileSync(baselineFile, "utf8")).owners;
  return scopeExclusions(JSON.parse(readFileSync(scopeFile, "utf8")), { tool, today, owners });
}

/** A file's text, or null when it is not valid UTF-8 text (a binary blob is never a lockfile). */
function textOf(file) {
  const bytes = readFileSync(file);
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The OSV-Scanner half: enumerate the lockfiles of an exported tree, require OSV-Scanner's own
 * discovery to find nothing more, then scan them (the adapter fails a lockfile read as empty).
 * `scanner` and `discover` are the adapters; tests pass stand-ins.
 */
export function scanLockfiles(tools, tree, files, { scanner = osvScanner, discover = osvDiscover, exclusions = [] } = {}) {
  const { lockfiles: listed, refused } = lockfilesOf(files, (file) => textOf(join(tree, file)));
  if (refused.length > 0) throw new Error(`a tracked file looks like a lockfile the gate cannot read: ${refused.map((item) => `${item.path} (${item.reason})`).join("; ")}`);
  if (listed.length === 0) throw new Error("no lockfile is tracked");
  // A reviewed scope exclusion leaves a lockfile out of the scan; OSV-Scanner's discovery may still read it.
  const { lockfiles, excluded } = applyScope(listed, exclusions);
  if (lockfiles.length === 0) throw new Error("every tracked lockfile is excluded by the scan scope");
  const discovered = discover(tools, tree);
  const missed = unlisted(discovered, listed);
  if (missed.length > 0) throw new Error(`OSV-Scanner's own discovery reads ${missed.join(", ")}, which the enumeration (lockfiles.mjs) did not list; teach it the name`);
  const args = osvArguments(lockfiles);
  return { findings: scanner(tools, args, tree), lockfiles, excluded, discovered, args };
}

const git = (args, cwd = REPO_ROOT) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

/**
 * Write every blob of `commit` under `into`, byte for byte from the object store, and return the paths
 * written. Not `git archive`: it applies the archived tree's own .gitattributes, so a committed
 * `export-ignore` drops files from every tree scan and `export-subst` rewrites them (fix round 2: the
 * same class as an in-tree scanner suppression). A symlink is written as a plain file holding its
 * target, so no scanner follows it out of the tree; a submodule has no content here.
 */
export function exportTree(commit, into, cwd = REPO_ROOT) {
  const listing = execFileSync("git", ["ls-tree", "-r", "-z", "--full-tree", commit], { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const blobs = listing.split("\0").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t");
    const [mode, type, sha] = line.slice(0, tab).split(" ");
    return { mode, type, sha, path: line.slice(tab + 1) };
  }).filter((entry) => entry.type === "blob");
  mkdirSync(into, { recursive: true });
  if (blobs.length === 0) return [];
  const batch = execFileSync("git", ["cat-file", "--batch"], { cwd, input: `${blobs.map((entry) => entry.sha).join("\n")}\n`, maxBuffer: 2 * 1024 * 1024 * 1024 });
  let offset = 0;
  for (const entry of blobs) {
    const eol = batch.indexOf(10, offset);
    const [sha, type, size] = batch.toString("utf8", offset, eol).split(" ");
    if (sha !== entry.sha || type !== "blob") throw new Error(`git cat-file returned ${sha} ${type} for ${entry.path} (${entry.sha})`);
    const start = eol + 1;
    const end = start + Number(size);
    const rel = normalize(entry.path);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`${entry.path} is outside the tree`);
    const target = join(into, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, batch.subarray(start, end), { mode: entry.mode === "100755" ? 0o755 : 0o644 });
    offset = end + 1;
  }
  return blobs.map((entry) => entry.path);
}

export function scan({ tools, tool, mode, base, head, jobs }) {
  const commit = head ?? git(["rev-parse", "HEAD"]).trim();
  if (!SHA.test(commit)) throw new Error(`--head ${commit} is not a full commit`);
  const work = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), "omega-scan-")));
  try {
    let findings;
    let bytesOf;
    let scope;
    let extra = {};
    if (tool === "gitleaks" && mode === "tree") {
      const tree = join(work, "tree");
      exportTree(commit, tree);
      findings = gitleaks(tools, { mode: "dir", target: tree, config: CONFIG });
      bytesOf = (finding) => readFileSync(join(tree, finding.file));
      scope = `tree of ${commit}`;
    } else if (tool === "gitleaks" && (mode === "range" || mode === "history")) {
      if (mode === "range" && !(base && SHA.test(base))) throw new Error("--mode range needs --base <full commit>");
      const logOpts = mode === "range" ? `${base}..${commit}` : commit;
      findings = gitleaks(tools, { mode: "git", target: REPO_ROOT, logOpts, config: CONFIG });
      bytesOf = (finding) => execFileSync("git", ["show", `${finding.commit}:${finding.file}`], { cwd: REPO_ROOT, maxBuffer: 256 * 1024 * 1024 });
      scope = mode === "range" ? `commits ${base}..${commit}` : `every commit reachable from ${commit}`;
    } else if (tool === "osv-scanner") {
      const tree = join(work, "tree");
      const exclusions = loadScope(tool);
      const result = scanLockfiles(tools, tree, exportTree(commit, tree), { exclusions });
      findings = result.findings;
      extra = { lockfiles: result.lockfiles, scopeExclusions: exclusions, excludedLockfiles: result.excluded, discovered: result.discovered };
      bytesOf = (finding) => readFileSync(join(tree, finding.file));
      scope = `${result.args.length} lockfile(s) of ${commit}${result.excluded.length ? ` (${result.excluded.length} more excluded by scan-scope.json)` : ""}: ${result.args.join(", ")}`;
    } else if (tool === "semgrep") {
      const tree = join(work, "tree");
      // The floor: Semgrep must list every tracked file of a language its rules read as scanned.
      const expected = exportTree(commit, tree).filter((file) => SEMGREP_TARGET.test(file));
      findings = semgrep(tools, ["."], tree, { jobs, expected });
      bytesOf = (finding) => readFileSync(join(tree, finding.file));
      scope = `tree of ${commit}`;
    } else {
      throw new Error(`unknown --tool ${tool}${tool === "gitleaks" ? ` / --mode ${mode}` : ""}`);
    }
    const { kept, seeds } = dropSeedFindings(findings, bytesOf);
    // A range scan sees only the change, so the gate must not call baseline entries outside it stale.
    const complete = !(tool === "gitleaks" && mode === "range");
    return { tool, mode: mode ?? "tree", commit, scope, complete, tools: [tool], ...extra, seedFindingsDropped: seeds.length, findings: kept };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function main() {
  const argv = process.argv.slice(2);
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = /^--(tools|tool|mode|base|head|out|jobs)$/.exec(argv[i])?.[1];
    if (!name || argv[i + 1] === undefined) {
      console.error(`scan: unknown or incomplete argument ${argv[i]}`);
      process.exit(2);
    }
    flags[name] = argv[i + 1];
  }
  if (!flags.tools || !flags.tool || !flags.out) {
    console.error("scan: --tools, --tool and --out are required");
    process.exit(2);
  }
  try {
    const tools = JSON.parse(readFileSync(join(resolve(flags.tools), "tools.json"), "utf8")).paths;
    const result = scan({ tools, tool: flags.tool, mode: flags.mode, base: flags.base, head: flags.head, jobs: flags.jobs ? Number(flags.jobs) : undefined });
    mkdirSync(dirname(resolve(flags.out)), { recursive: true });
    writeFileSync(resolve(flags.out), `${JSON.stringify(result, null, 2)}\n`);
    console.log(`scan: ${flags.tool} over ${result.scope}: ${result.findings.length} finding(s), ${result.seedFindingsDropped} on recorded seeds dropped`);
  } catch (error) {
    console.error(`scan: ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
