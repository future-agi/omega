// The seed directory: one exact path (scripts/ci/security/selftest/fixtures) that holds every
// planted finding the self-test needs, recorded file by file with its sha256 in
// selftest/expected.json. The real scans drop a finding there only when the file's bytes are the
// recorded ones, so a changed seed, or a real secret dropped beside the seeds, is never hidden.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const EXPECTED = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/ci/security/selftest/expected.json"), "utf8"));
export const SEED_DIR = EXPECTED.seedDir;

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]));
}

/** Differences between the seed directory under `root` and the recorded seed files. */
export function seedDrift(root = REPO_ROOT) {
  const dir = join(root, SEED_DIR);
  const present = Object.fromEntries(walk(dir).map((file) => [relative(dir, file), sha256(readFileSync(file))]));
  const problems = [];
  for (const [file, digest] of Object.entries(present)) {
    if (!(file in EXPECTED.seedFiles)) problems.push(`${file} is in the seed directory but not recorded in expected.json`);
    else if (EXPECTED.seedFiles[file] !== digest) problems.push(`${file} has sha256 ${digest}; expected.json records ${EXPECTED.seedFiles[file]}`);
  }
  for (const file of Object.keys(EXPECTED.seedFiles)) if (!(file in present)) problems.push(`${file} is recorded in expected.json but missing`);
  return problems;
}

/**
 * Split a real scan's findings into those to gate and those on recorded seeds. `bytesOf(finding)`
 * returns the file's bytes as scanned (for a history finding, the blob at its commit).
 */
export function dropSeedFindings(findings, bytesOf) {
  const kept = [];
  const seeds = [];
  for (const finding of findings) {
    const file = finding.file.split("\\").join("/");
    if (!file.startsWith(`${SEED_DIR}/`)) {
      kept.push(finding);
      continue;
    }
    const recorded = EXPECTED.seedFiles[file.slice(SEED_DIR.length + 1)];
    const bytes = recorded ? bytesOf(finding) : null;
    if (recorded && bytes && sha256(bytes) === recorded) seeds.push(finding);
    else kept.push({ ...finding, note: "in the seed directory but not a recorded seed file" });
  }
  return { kept, seeds };
}
