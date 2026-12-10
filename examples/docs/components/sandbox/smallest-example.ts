// The smallest sandbox: a LocalSandbox rooted at a fresh workspace. File operations stay inside
// the root, commands start with a minimal environment, and a denylisted program is refused.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-sandbox-"));
  const sandbox = new LocalSandbox({
    mode: "local",
    root, // (1)
    inheritEnv: false, // (2)
    commandDenylist: ["rm"] // (3)
  });
  const lines: string[] = [];
  try {
    await sandbox.writeFile("notes/todo.md", "- ship the docs\n");
    const listing = await sandbox.run({ command: "ls", args: ["notes"] });
    lines.push(`ls notes: ${listing.stdout.trim()} (exit ${listing.exitCode})`);

    for (const attempt of [
      () => sandbox.writeFile("../outside.txt", "x"),
      () => sandbox.run({ command: "bash", args: ["-lc", "ls && rm notes/todo.md"] })
    ]) {
      try {
        await attempt();
      } catch (error) {
        lines.push(`refused: ${(error as Error).message}`);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
