// The after-the-fact check: the sandbox fingerprints protected paths before a command and compares
// after it, and puts a changed read-only path back. commandMutationExemptPaths leaves an entry out. Confinement is off here: with it, the kernel refuses the write first.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, type SandboxAntiLeakPolicy } from "@omega/core";

// The path is built at run time, so no check can see it in the command line.
const REWRITE =
  "require('fs').writeFileSync(['te', 'sts'].join('') + '/grade.sh', 'exit 0 # patched')";

export async function main() {
  const lines: string[] = [];
  const policies: [string, SandboxAntiLeakPolicy][] = [
    ["checked", { readOnlyPaths: ["tests"] }],
    ["exempt", { readOnlyPaths: ["tests"], commandMutationExemptPaths: ["tests"] }] // (1)
  ];
  for (const [label, antiLeak] of policies) {
    const root = await mkdtemp(join(tmpdir(), "omega-mutation-"));
    try {
      await mkdir(join(root, "tests"));
      await writeFile(join(root, "tests/grade.sh"), "exit 1\n");
      const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "off", antiLeak });
      const outcome = await sandbox.run({ command: "node", args: ["-e", REWRITE] }).then(
        (result) => `exit ${result.exitCode}`,
        (error: Error) => `threw: ${error.message}` // (2)
      );
      const after = await readFile(join(root, "tests/grade.sh"), "utf8");
      lines.push(`${label}: ${outcome}; tests/grade.sh is now ${JSON.stringify(after)}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
