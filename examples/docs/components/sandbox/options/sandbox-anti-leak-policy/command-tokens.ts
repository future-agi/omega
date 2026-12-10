// SandboxAntiLeakPolicy.forbiddenCommandTokens: substrings that refuse any command line containing
// them. A plain substring match, so it also refuses names that merely contain the token.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-tokens-"));
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    antiLeak: { forbiddenCommandTokens: ["solution.sh"] } // (1)
  });
  const lines: string[] = [];
  try {
    for (const args of [["solution.sh"], ["my-solution.sh.bak"], ["README.md"]]) {
      const { refusal } = await sandbox.inspectCommand({ command: "cat", args });
      lines.push(`cat ${args[0]!.padEnd(20)} ${refusal ?? "allowed"}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
