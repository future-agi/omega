// SandboxPolicy.maxOutputBytes: a command's result keeps at most this many bytes of each stream, the
// first and the last half, and says how much the command wrote.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-output-"));
  const sandbox = new LocalSandbox({ mode: "local", root, maxOutputBytes: 40 }); // (1)
  try {
    const result = await sandbox.run({ command: "seq", args: ["1", "1000"] }); // 3,893 bytes
    const lines = [
      `truncated: ${result.truncated}, stdout total: ${result.stdoutTotalBytes} bytes`, // (2)
      ...result.stdout.split("\n").filter((line) => line !== "")
    ];
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
