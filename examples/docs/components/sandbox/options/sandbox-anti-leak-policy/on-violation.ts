// SandboxAntiLeakPolicy.onViolation: a callback for every violation, before the operation throws.
// createSandboxAntiLeakViolationCollector gives an array and the handler that fills it.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, createSandboxAntiLeakViolationCollector } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-violations-"));
  const collector = createSandboxAntiLeakViolationCollector();
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: {
      forbiddenPaths: ["answers"],
      readOnlyPaths: ["tests"],
      onViolation: collector.onViolation // (1)
    }
  });
  try {
    await sandbox.readFile("answers/q1.txt").catch(() => {});
    await sandbox.writeFile("tests/grade.sh", "exit 0").catch(() => {});
    await sandbox.inspectCommand({ command: "cat", args: ["answers/q1.txt"] }); // (2)
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  const lines = collector.violations.map(
    (v) => `${v.operation} ${v.rule} ${v.requested} -> ${v.matched}`
  );
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
