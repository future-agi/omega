// Every way a wired scanner can be told, from inside the tree it scans, to skip a finding, and how the
// kit closes each one, so that scripts/ci/security/baseline.json stays the only way a finding passes.
//
// Fix round 2 of OSS-CI-PUBLIC: round 1 closed this class for gitleaks only (`gitleaks:allow`,
// .gitleaksignore); OSV-Scanner still read a committed osv-scanner.toml, Semgrep a `nosemgrep`
// comment and any .semgrepignore, actionlint a committed .github/actionlint.yaml, ShellCheck a
// `disable=` directive in a run script, and zizmor an inline `# zizmor: ignore[...]`. The design is now
// one table: a tool flag closes every mechanism that has one, and a file the tool would read is
// refused anywhere in the scanned tree. adapters.mjs applies it, the self-test proves each row with
// a seed generated at run time, and docs/maintainers/CI-SECURITY.md lists it.
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

/** Per tool: the mechanism, how the kit closes it, and the file names it refuses (matched by base name). */
export const SUPPRESSIONS = {
  gitleaks: [
    { mechanism: "an inline `gitleaks:allow` comment", closed: "--ignore-gitleaks-allow" },
    { mechanism: "a .gitleaksignore file", closed: "an empty --gitleaks-ignore-path; history scans run from an empty directory; refused anywhere in a tree scan", files: [".gitleaksignore"] },
    { mechanism: "a secret inside an archive (gitleaks opens none by default: --max-archive-depth 0)", closed: "--max-archive-depth 8: a .zip, .tar, .tar.gz or .gz is opened, in a tree and in history (proven by the self-test). Stated limits: gitleaks 8.30.1 does not open a .tgz, and skips a file it classes as binary (one NUL byte)" },
  ],
  "osv-scanner": [
    { mechanism: "an osv-scanner.toml beside a lockfile (IgnoredVulns, PackageOverrides)", closed: "--config with an empty file the kit writes, which replaces the per-directory lookup; refused anywhere in the tree", files: ["osv-scanner.toml"] },
  ],
  semgrep: [
    { mechanism: "a `nosemgrep` / `nosem` comment", closed: "--disable-nosem" },
    { mechanism: "a .semgrepignore in any directory (Semgrep 1.178.0 reads nested ones)", closed: "refused anywhere in the tree", files: [".semgrepignore"] },
    { mechanism: "Semgrep's default skip list (test/, tests/, build/, dist/, vendor/, *.min.js, ...), used when no .semgrepignore exists", closed: "the kit writes its own empty .semgrepignore at the scanned root, and every tracked file of a scanned language must be in Semgrep's scanned list" },
    { mechanism: "the size limit (files over 1 MB are skipped)", closed: "--max-target-bytes 0" },
  ],
  actionlint: [
    { mechanism: "a .github/actionlint.yaml or .yml with paths: ignore:", closed: "-config-file with an empty file the kit writes" },
    { mechanism: "a .shellcheckrc", closed: "actionlint runs ShellCheck with --norc (proven by the self-test)" },
    { mechanism: "a `# shellcheck disable=` directive in a run script", closed: "refused by the workflow policy (scanner-suppression-comment): ShellCheck has no switch that disregards it" },
  ],
  zizmor: [
    { mechanism: "an inline `# zizmor: ignore[...]` comment, or ignore rules in a config", closed: "--no-ignores; the policy also refuses the comment (scanner-suppression-comment)" },
    { mechanism: "a zizmor.yml found by discovery, and .gitignore during collection", closed: "--config scripts/ci/security/zizmor.yml and explicit file inputs (the policy's list), never a directory" },
  ],
};

/** The file names a tool would read as suppressions. Pure. */
export function suppressionFileNames(tool) {
  return (SUPPRESSIONS[tool] ?? []).flatMap((row) => row.files ?? []);
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return entry.name === ".git" ? [] : walk(join(dir, entry.name));
    return [join(dir, entry.name)];
  });
}

/** Every file under `root` a tool would read as a suppression, relative to `root`, sorted. */
export function suppressionFilesIn(root, tool) {
  const names = new Set(suppressionFileNames(tool));
  return walk(root)
    .filter((file) => names.has(file.split(/[\\/]/).pop()))
    .map((file) => relative(root, file))
    .sort();
}

/** Throw when the tree under `root` holds a file the tool would read as a suppression. */
export function refuseSuppressionFiles(root, tool) {
  const found = suppressionFilesIn(root, tool);
  if (found.length > 0) {
    throw new Error(`${found.join(", ")} would make ${tool} skip findings; list a reviewed finding in scripts/ci/security/baseline.json instead (a suppression file is refused)`);
  }
}
