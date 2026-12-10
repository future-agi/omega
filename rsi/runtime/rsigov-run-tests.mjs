// Prepared no-provider GCP runlist. Execute only after the native R38 snapshot gate.
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
if (process.platform !== "linux") throw new Error("RSIGOV test suites are off-host Linux/GCP only");
const out = resolve(".omega/rsigov-t0");
mkdirSync(out, { recursive: true });
const env = {
  PATH: process.env.PATH,
  HOME: resolve(out, "fixture-home"),
  TMPDIR: resolve(out, "fixture-tmp"),
  GIT_NO_LAZY_FETCH: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  OMEGA_CTX: resolve(out, "fixture-ctx"),
  OMEGA_BRAIN_DIR: resolve(out, "fixture-brain"),
  NO_COLOR: "1",
};
mkdirSync(env.HOME, { recursive: true });
mkdirSync(env.TMPDIR, { recursive: true });
const groups = [
  { name: "new", files: [
    "rsi/components/rsigov-evaluator-regression.test.mjs",
    "rsi/components/rsigov-paths-regression.test.mjs",
    "rsi/components/rsigov-lineage-regression.test.mjs",
    "rsi/runtime/rsigov-manifest-regression.test.mjs",
    "rsi/runtime/rsigov-boundaries-regression.test.mjs",
  ] },
  { name: "neighbors", files: [
    "scripts/check-rsi-firewall.test.mjs",
    "scripts/check-rsi-firewall-stages.test.mjs",
    "scripts/check-rsi-governance.test.mjs",
    "scripts/check-rsi-grading-isolation.test.mjs",
    "scripts/check-rsi-harness-grading.test.mjs",
    "rsi/runtime/harden-process.test.mjs",
  ] },
];
const results = [];
for (const { name, files } of groups) {
  const tap = resolve(out, `${name}.tap`);
  const junit = resolve(out, `${name}.junit.xml`);
  const log = resolve(out, `${name}.runner.log`);
  const args = ["--test", "--test-concurrency=1", "--test-reporter=tap", `--test-reporter-destination=${tap}`, "--test-reporter=junit", `--test-reporter-destination=${junit}`, ...files];
  const fd = openSync(log, "wx");
  const result = spawnSync(process.execPath, args, { env, stdio: ["ignore", fd, fd], timeout: 1800000 });
  closeSync(fd);
  results.push({ name, files, args, exit: result.status, signal: result.signal, error: result.error?.message ?? null, tap, junit, log });
  // A failing assertion is a result; always continue to the neighboring suites.
  console.log(JSON.stringify({ name, exit: result.status, signal: result.signal }));
}
for (const name of ["source-path-firewall", "source-touched-paths", "source-nonvacuity", "society-mutation-evaluator", "society-mutation-actuator", "matrix-evolution", "source-regression-fallback"]) {
  const log = resolve(out, `${name}.log`);
  const fd = openSync(log, "wx");
  const result = spawnSync(process.execPath, [`rsi/components/${name}.mjs`, "--selftest"], { env, stdio: ["ignore", fd, fd], timeout: 180000 });
  closeSync(fd);
  const counts = /(?:\]|selftest\])\s+(\d+) pass \/ (\d+) fail/.exec(readFileSync(log, "utf8"));
  results.push({ name, exit: result.status, signal: result.signal, error: result.error?.message ?? null, passed: counts ? Number(counts[1]) : null, failed: counts ? Number(counts[2]) : null, log });
  console.log(JSON.stringify({ name, exit: result.status, signal: result.signal }));
}
writeFileSync(resolve(out, "run-results.json"), JSON.stringify({ node: process.version, platform: process.platform, modelCalls: 0, groups: results }, null, 2) + "\n", { flag: "wx" });
process.exitCode = results.every((r) => r.exit === 0) ? 0 : 1;
