// One adapter per scanner: run the pinned binary (paths from install.mjs's tools.json) and turn its
// report into findings of one shape: { tool, rule, file, line, severity, fingerprint }. `fingerprint`
// identifies a finding across line moves, for the baseline (an entry names the same value): the sha256
// (fingerprint.mjs) of an identity string, for gitleaks rule, file and the sha256 of the secret (the
// secret itself is never kept), for OSV ecosystem, package, version and advisory, for Semgrep rule, file
// and the sha256 of the matched source. Only the digest is kept, so no fingerprint names a rule or path.
//
// Every in-tree way to make a scanner skip a finding is closed here, as suppressions.mjs lists it
// (fix round 2: round 1 had closed gitleaks' only): baseline.json is the only way a finding passes.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fingerprintOf } from "./fingerprint.mjs";
import { refuseSuppressionFiles } from "./suppressions.mjs";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/**
 * A scanner's absolute path, relative to the scanned root. Both sides are resolved first: a scanner may
 * report the real path of a file under a symlinked root (macOS's /var is /private/var), which a plain
 * relative() turns into "../../../private/var/...", a file name no baseline entry or reader can use.
 */
export function within(root, path) {
  // The real path of the nearest existing ancestor, then the rest as written (the file may be gone).
  const real = (p) => {
    let head = resolve(p);
    const rest = [];
    while (!existsSync(head) && dirname(head) !== head) {
      rest.unshift(basename(head));
      head = dirname(head);
    }
    return join(realpathSync(head), ...rest);
  };
  return relative(real(root), real(resolve(root, path)));
}

/** Run a tool; `ok` lists the exit codes that mean "ran" (findings or not). Throws otherwise. */
function run(command, args, { ok = [0, 1], env = {}, cwd } = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, cwd, env: { ...process.env, ...env } });
  if (result.error) throw new Error(`${command} could not start: ${result.error.message}`);
  if (!ok.includes(result.status)) throw new Error(`${command} ${args.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" | ")}`);
  return result;
}

/** Run `body(dir)` with a private temporary directory, removed afterwards. */
function withTemp(prefix, body) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * actionlint with the pinned ShellCheck, never one from PATH, and no pyflakes (none is pinned).
 * `-config-file` names an empty config the kit writes, so a committed .github/actionlint.yaml (whose
 * `paths: ignore:` silences any finding) is never read; ShellCheck gets --norc from actionlint itself.
 */
export function actionlint(tools, files, root) {
  const result = withTemp("omega-actionlint-", (dir) => {
    const config = join(dir, "actionlint.yaml");
    writeFileSync(config, "# The scanner kit's actionlint config: empty, so nothing in the scanned tree configures actionlint.\n");
    return run(tools.actionlint, ["-config-file", config, "-shellcheck", tools.shellcheck, "-pyflakes=", "-format", "{{json .}}", ...files], { cwd: root });
  });
  return JSON.parse(result.stdout || "[]").map((item) => ({
    tool: "actionlint",
    rule: item.kind === "shellcheck" ? `shellcheck:${/SC\d+/.exec(item.message)?.[0] ?? "?"}` : item.kind,
    file: relative(root, join(root, item.filepath)),
    line: item.line,
    severity: "high",
    fingerprint: fingerprintOf(`${item.kind}:${item.filepath}:${item.line}:${item.column}`),
    message: item.message,
  }));
}

/**
 * zizmor offline (no network audits), regular persona, with the kit's hash-pin policy, over explicit
 * files (a directory input would be collected honoring .gitignore). --no-ignores: an inline
 * `# zizmor: ignore[...]` comment hides nothing.
 */
export function zizmor(tools, paths, root, config) {
  const result = run(tools.zizmor, ["--offline", "--no-progress", "--no-ignores", "--config", config, "--format", "json", ...paths], { ok: [0, 10, 11, 12, 13, 14], cwd: root });
  return JSON.parse(result.stdout || "[]").map((item) => {
    const local = item.locations?.[0]?.symbolic?.key?.Local ?? {};
    const location = local.verbatim_path ?? local.given_path ?? "";
    const line = (item.locations?.[0]?.concrete?.location?.start_point?.row ?? 0) + 1;
    return { tool: "zizmor", rule: item.ident, file: location, line, severity: String(item.determinations?.severity ?? "unknown").toLowerCase(), fingerprint: fingerprintOf(`${item.ident}:${location}:${line}`), message: item.desc };
  });
}

/**
 * gitleaks over a directory (`dir` mode) or a commit range or full history (`git` mode).
 *
 * baseline.json is the only way a finding passes, so gitleaks' own two allow paths are closed here:
 * - an inline `gitleaks:allow` comment suppresses nothing (`--ignore-gitleaks-allow`);
 * - no `.gitleaksignore` is read. gitleaks reads one from `--gitleaks-ignore-path` (pointed at an empty
 *   directory) and from the root of what it scans: a `git` scan therefore runs from an empty directory
 *   with GIT_DIR naming the repository, and a `dir` scan of a tree that holds one anywhere is refused.
 */
/**
 * How deep gitleaks opens nested archives. Its default, 0, opens none, so a key inside a committed
 * .zip, .tar, .tar.gz or .gz went unread (verify 3 of OSS-CI-PUBLIC). gitleaks 8.30.1 picks an archive
 * by its extension and does not open a .tgz; it skips a file it classes as binary (one NUL byte is
 * enough). Both limits are stated in docs/maintainers/CI-SECURITY.md.
 */
export const GITLEAKS_ARCHIVE_DEPTH = 8;

export function gitleaks(tools, { mode, target, logOpts, config }) {
  const work = mkdtempSync(join(tmpdir(), "omega-gitleaks-"));
  try {
    const report = join(work, "report.json");
    const noIgnoreFile = join(work, "no-ignore-file");
    mkdirSync(noIgnoreFile);
    const env = { HOME: work };
    let args;
    if (mode === "dir") {
      refuseSuppressionFiles(target, "gitleaks");
      args = ["dir", target];
    } else {
      const source = join(work, "empty-source");
      mkdirSync(source);
      env.GIT_DIR = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: target, encoding: "utf8" }).trim();
      args = ["git", source, ...(logOpts ? ["--log-opts", logOpts] : [])];
    }
    args.push("--no-banner", "--ignore-gitleaks-allow", "--gitleaks-ignore-path", noIgnoreFile, "--max-archive-depth", String(GITLEAKS_ARCHIVE_DEPTH), "--config", config, "--report-format", "json", "--report-path", report, "--exit-code", "3");
    run(tools.gitleaks, args, { ok: [0, 3], env, cwd: work });
    return JSON.parse(readFileSync(report, "utf8") || "[]").map((item) => {
      const file = mode === "dir" ? within(target, item.File) : item.File;
      return { tool: "gitleaks", rule: item.RuleID, file, line: item.StartLine, commit: item.Commit || undefined, severity: "high", fingerprint: fingerprintOf(`${item.RuleID}:${file}:${sha256(item.Secret)}`) };
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A CVSS score string to a level; no score (a malicious-package advisory has none) counts as high. */
export function osvLevel(score) {
  const value = Number.parseFloat(score);
  if (!Number.isFinite(value)) return "high";
  if (value >= 9) return "critical";
  if (value >= 7) return "high";
  if (value >= 4) return "medium";
  return "low";
}

/** A `-L` argument's path: `kind:path` (requirements.txt:bench/x.txt) or a plain path. Pure. */
export const lockfilePath = (arg) => (/^[\w.-]+\.(?:txt|lock|json|yaml|toml):/.test(arg) ? arg.slice(arg.indexOf(":") + 1) : arg);

/**
 * OSV-Scanner over explicit lockfiles, with no osv-scanner.toml read: `--config` names an empty file the
 * kit writes, which replaces OSV-Scanner's per-directory lookup. The floor: every lockfile must come
 * back with at least one package (`--all-packages` lists them all), so a lockfile it read as empty, or
 * did not read, fails the scan instead of passing with nothing found. The self-test calls this directly
 * to prove the `--config` override on its own; real scans call osvScanner, which also refuses the file.
 */
export function osvScan(tools, lockfiles, root) {
  const result = withTemp("omega-osv-", (dir) => {
    const config = join(dir, "osv-scanner.toml");
    writeFileSync(config, "# The scanner kit's OSV-Scanner config: empty, so no ignore or override in the scanned tree applies.\n");
    const args = ["scan", "source", "--format", "json", "--all-packages", "--config", config, ...lockfiles.flatMap((file) => ["-L", file])];
    return run(tools["osv-scanner"], args, { ok: [0, 1], cwd: root });
  });
  const report = JSON.parse(result.stdout || "{}");
  const packages = new Map();
  const out = [];
  for (const source of report.results ?? []) {
    const file = within(root, source.source.path);
    packages.set(file, (packages.get(file) ?? 0) + (source.packages ?? []).length);
    for (const pkg of source.packages ?? []) {
      const name = `${pkg.package.ecosystem}:${pkg.package.name}@${pkg.package.version}`;
      for (const group of pkg.groups ?? []) {
        const ids = [...new Set([...(group.ids ?? []), ...(group.aliases ?? [])])].sort();
        out.push({ tool: "osv-scanner", rule: group.ids[0], ids, package: name, file, line: 0, score: group.max_severity || null, severity: osvLevel(group.max_severity), fingerprint: fingerprintOf(`${name}:${group.ids[0]}`) });
      }
    }
  }
  const unread = lockfiles.map(lockfilePath).filter((file) => !(packages.get(within(root, join(root, file))) > 0));
  if (unread.length > 0) throw new Error(`OSV-Scanner read no package from ${unread.join(", ")}; a lockfile that reads as empty is not a clean result`);
  return out;
}

/**
 * OSV-Scanner's own discovery: the files its default extractors read when it walks `root` itself
 * (recursive, .gitignore not honoured), offline, with no resolution, call analysis or vulnerability
 * matching, so it only lists. scan.mjs requires every one to be in its -L list (fix round 3: the
 * floor under lockfiles.mjs). Returns paths relative to `root`, of every source type.
 */
export function osvDiscover(tools, root) {
  const result = withTemp("omega-osv-discover-", (dir) => {
    const config = join(dir, "osv-scanner.toml");
    writeFileSync(config, "# The scanner kit's OSV-Scanner config: empty.\n");
    // 128: no package source anywhere in the tree.
    return run(tools["osv-scanner"], ["scan", "source", "-r", "--no-ignore", "--offline", "--no-resolve", "--no-call-analysis=all", "--all-packages", "--experimental-disable-plugins", "vulnmatch/osvlocal", "--format", "json", "--config", config, root], { ok: [0, 128], cwd: dir });
  });
  const report = JSON.parse(result.stdout || "{}");
  return [...new Set((report.results ?? []).map((source) => within(root, source.source.path)))].sort();
}

/** OSV-Scanner over explicit lockfiles (`kind:path` or a path it recognizes), against osv.dev. */
export function osvScanner(tools, lockfiles, root) {
  refuseSuppressionFiles(root, "osv-scanner");
  return osvScan(tools, lockfiles, root);
}

/**
 * Semgrep names a rule from a local config file by the dotted path of that file's directory, then the
 * rule id ("tmp.tools.javascript.express....", "home.x.scripts.ci.security.semgrep.omega.js...."). The
 * directory prefix (absolute, or relative to the scan's working directory) is removed, so the id is the
 * same on every runner and checkout. Pure.
 */
export function semgrepRuleId(checkId, configs, root) {
  const prefixes = configs.flatMap((config) => {
    const dir = dirname(resolve(root, config));
    return [dir, relative(root, dir)].filter(Boolean).map((path) => `${path.replace(/^\/+/, "").split(/[\\/]/).join(".")}.`);
  });
  const prefix = prefixes.find((item) => checkId.startsWith(item));
  return prefix ? checkId.slice(prefix.length) : checkId;
}

/** The tracked files Semgrep must read: the languages the selected rules target (`.d.mts` is not one). Pure. */
export const SEMGREP_TARGET = /\.(?:js|jsx|mjs|cjs|ts|tsx|py)$/;

/**
 * Semgrep OSS with the selected registry rules and the kit's own; no metrics, no login, no network
 * rules. `root` must be a disposable tree (scan.mjs's export of a commit, or the self-test's copy of the
 * seeds): a .semgrepignore anywhere in it is refused, and the kit writes its own empty one at its root
 * for the run, so Semgrep's default skip list (test/, tests/, build/, dist/, vendor/, *.min.js, ...)
 * never applies. `nosemgrep` comments hide nothing (--disable-nosem) and no file is too large
 * (--max-target-bytes 0). The floor: each path in `expected` (relative to `root`) must be in Semgrep's
 * own list of scanned files, or the scan fails naming what it did not read.
 */
export function semgrep(tools, targets, root, { jobs, expected = [] } = {}) {
  refuseSuppressionFiles(root, "semgrep");
  const ignore = join(root, ".semgrepignore");
  writeFileSync(ignore, "# Written by scripts/ci/security/adapters.mjs for this scan only: no pattern, so Semgrep's default skip list does not apply.\n");
  let result;
  try {
    const args = ["scan", "--metrics", "off", "--disable-version-check", "--json", "--quiet", "--no-git-ignore", "--disable-nosem", "--max-target-bytes", "0", ...(jobs ? ["--jobs", String(jobs), "--max-memory", "4000"] : []), "--config", tools.semgrepRules, "--config", tools.semgrepOwnRules, ...targets];
    result = run(tools.semgrep, args, { ok: [0, 1], cwd: root, env: { SEMGREP_SEND_METRICS: "off", SEMGREP_ENABLE_VERSION_CHECK: "0" } });
  } finally {
    rmSync(ignore, { force: true });
  }
  const report = JSON.parse(result.stdout || "{}");
  if ((report.errors ?? []).some((error) => error.level === "error")) {
    throw new Error(`semgrep reported errors: ${report.errors.filter((error) => error.level === "error").map((error) => error.message ?? error.type).join("; ").slice(0, 400)}`);
  }
  const scanned = new Set((report.paths?.scanned ?? []).map((path) => relative(root, join(root, path))));
  const unread = expected.filter((path) => !scanned.has(path));
  if (unread.length > 0) throw new Error(`Semgrep did not read ${unread.length} tracked file(s) it must: ${unread.slice(0, 20).join(", ")}${unread.length > 20 ? ", ..." : ""}`);
  const ruleId = (checkId) => semgrepRuleId(checkId, [tools.semgrepRules, tools.semgrepOwnRules], root);
  return (report.results ?? []).map((item) => {
    const level = item.extra?.metadata?.impact === "HIGH" || item.extra?.severity === "ERROR" ? "high" : item.extra?.severity === "WARNING" ? "medium" : "low";
    // Semgrep OSS answers "requires login" in extra.lines, so the matched source is read here.
    const source = readFileSync(join(root, item.path), "utf8").split("\n").slice((item.start?.line ?? 1) - 1, item.end?.line ?? item.start?.line ?? 1);
    const lines = source.join(" ").replace(/\s+/g, " ").trim();
    return { tool: "semgrep", rule: ruleId(item.check_id), file: relative(root, join(root, item.path)), line: item.start?.line ?? 0, severity: level, fingerprint: fingerprintOf(`${ruleId(item.check_id)}:${item.path}:${sha256(lines)}`) };
  });
}
