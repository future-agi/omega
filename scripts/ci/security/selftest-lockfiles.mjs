// The self-test's lockfile-discovery checks (fix round 3 of OSS-CI-PUBLIC), against the pinned
// OSV-Scanner through scan.mjs's own scanLockfiles, with seeds written at run time into private
// temporary trees (never committed):
//   - the npm and PyPI seeds planted under names the gate used to drop (npm-shrinkwrap.json,
//     dev-requirements.txt, requirements/dev.txt, and a hashed pip lock named *.lock) are each read
//     and each blocks the gate;
//   - a lock in a format the gate cannot read (gradle.lockfile) fails the scan;
//   - a file OSV-Scanner's own discovery reads that the enumeration does not list (a NuGet
//     packages.lock.json) fails the scan.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gate } from "./gate.mjs";
import { scanLockfiles } from "./scan.mjs";
import { EXPECTED, REPO_ROOT, SEED_DIR } from "./seeds.mjs";

const SEEDS = join(REPO_ROOT, SEED_DIR);
const advisoryOf = (suffix) => EXPECTED.tree.find((item) => item.tool === "osv-scanner" && item.seed.endsWith(suffix)).expect[0];

function inTree(files, body) {
  const root = mkdtempSync(join(tmpdir(), "omega-osv-lockfiles-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return body(root, Object.keys(files));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** ["refused"] when `body` throws a message matching `pattern`, else what happened. */
function refusal(pattern, body) {
  try {
    body();
    return ["not refused"];
  } catch (error) {
    return pattern.test(error.message) ? ["refused"] : [`error: ${error.message.slice(0, 300)}`];
  }
}

const check = (seed, expected, reported) => ({ tool: "osv-scanner", seed: `(generated) ${seed}`, expected, reported: [...new Set(reported)].sort(), ok: JSON.stringify([...new Set(reported)].sort()) === JSON.stringify([...expected].sort()) });

export function osvLockfileChecks(tools) {
  const npmLock = readFileSync(join(SEEDS, "sca/npm/package-lock.json"), "utf8");
  const pyyaml = "PyYAML==5.3 \\\n    --hash=sha256:2e9f0b7c5914367b0916c3c104a024bb68f269a486b9d04a2e8ac6f6597b7816\n";
  const npmAdvisory = advisoryOf("package-lock.json");
  const pyAdvisory = advisoryOf("requirements.txt");
  const planted = { "packages/evil4/npm-shrinkwrap.json": npmAdvisory, "packages/evil5/dev-requirements.txt": pyAdvisory, "packages/evil6/requirements/dev.txt": pyAdvisory, "packages/evil8/toolchain.lock": pyAdvisory };
  return [
    inTree({ "packages/evil4/npm-shrinkwrap.json": npmLock, "packages/evil5/dev-requirements.txt": "PyYAML==5.3\n", "packages/evil6/requirements/dev.txt": "PyYAML==5.3\n", "packages/evil8/toolchain.lock": pyyaml }, (root, files) => {
      const { findings } = scanLockfiles(tools, root, files);
      const verdict = gate(findings, { scannedTools: ["osv-scanner"], entries: [] }, new Date().toISOString().slice(0, 10));
      const blocked = Object.entries(planted).filter(([file, advisory]) => verdict.blocking.some((item) => item.file === file && (item.ids ?? [item.rule]).includes(advisory))).map(([file]) => file);
      return check("lockfiles under names the gate used to drop are read, and each blocks", Object.keys(planted), blocked);
    }),
    inTree({ "packages/evil/package-lock.json": npmLock, "android/gradle.lockfile": "com.google.guava:guava:20.0=compileClasspath\nempty=\n" }, (root, files) =>
      check("a lock in a format the gate cannot read fails the scan", ["refused"], refusal(/looks like a lockfile the gate cannot read: android\/gradle\.lockfile/, () => scanLockfiles(tools, root, files)))),
    inTree({ "packages/evil/package-lock.json": npmLock, "dotnet/packages.lock.json": '{"version":1,"dependencies":{"net6.0":{"Newtonsoft.Json":{"type":"Direct","requested":"[12.0.1, )","resolved":"12.0.1","contentHash":"x"}}}}\n' }, (root, files) =>
      check("a file only OSV-Scanner's own discovery reads fails the scan", ["refused"], refusal(/discovery reads dotnet\/packages\.lock\.json, which the enumeration/, () => scanLockfiles(tools, root, files)))),
  ];
}
