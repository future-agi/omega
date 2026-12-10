// describeConfinement(): what this sandbox enforces, per surface, computed from the same object
// that enforces it. With confineShell off, only the file tools are confined.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-report-"));
  try {
    const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off" });
    const report = sandbox.describeConfinement(); // (1)
    const lines = [
      `protocol:                 ${report.protocol}`,
      `file tools:               ${report.fileTools.pathConfinement}`,
      `shell writes:             ${report.shell.writeConfinement}`,
      `shell reads:              ${report.shell.readConfinement}`,
      `protected paths, denylist: ${report.shell.policyEnforcement}`,
      `warnings:                 ${report.shell.warnings.length}`
    ];
    for (const line of lines) console.log(line);
    return report;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
