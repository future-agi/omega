// CapabilityPackActivationEvidence's doctorReport and evalReport: run your checks, record each
// command's exit code, and let the install plan check the report.
import { spawnSync } from "node:child_process";
import {
  createCapabilityPackInstallPlan,
  readCapabilityPackFromDirectory,
  type CapabilityPackCommandReport
} from "@omega/core";

export async function main(root: string) {
  const pack = await readCapabilityPackFromDirectory({ root, sourceVersion: "2026.09.1" });
  const plan = createCapabilityPackInstallPlan(pack, {
    provenanceVerified: true,
    permissionDiffReviewed: true,
    memorySeedDiffReviewed: true,
    doctorReport: runChecks("doctor", [["node", "--version"]], pack.integrity.fingerprint), // (1)
    evalReport: runChecks("eval", [["node", "-e", "process.exit(1)"]], pack.integrity.fingerprint), // (2)
    rollbackRef: "skills@2026.09.0"
  });
  const gate = (name: string) => plan.gates.find((item) => item.name === name)?.passed;
  console.log(`doctor_passed=${gate("doctor_passed")}, eval_passed=${gate("eval_passed")}`);
  console.log(`plan: ${plan.status}`);
  return plan;
}

function runChecks(label: "doctor" | "eval", commands: string[][], fingerprint: string): CapabilityPackCommandReport {
  const results = commands.map(([file, ...args]) => {
    const started = Date.now();
    const run = spawnSync(file!, args, { encoding: "utf8" });
    return {
      label,
      command: [file, ...args].join(" "),
      cwd: process.cwd(),
      exitCode: run.status,
      signal: run.signal,
      durationMs: Date.now() - started,
      stdout: run.stdout,
      stderr: run.stderr,
      outputTruncated: false
    };
  });
  return { label, passed: results.every((result) => result.exitCode === 0), results, fingerprint }; // (3)
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".");
