import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-upgrade-"));
  const sandbox = new LocalSandbox({ mode: "local", root, confineShell: "auto" });
  try {
    const result = await sandbox.run({
      command: "sh",
      args: ["-c", "notes=$(mktemp -p \"$TMPDIR\") && echo draft > \"$notes\" && cat \"$notes\""]
    });
    return result.stdout.trim(); // "draft": the sandbox's own temp directory is writable
  } finally {
    await sandbox.dispose();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(await main());
