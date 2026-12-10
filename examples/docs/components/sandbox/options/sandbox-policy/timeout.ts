// SandboxPolicy.timeoutMs: the default limit for a command. A command's own timeoutMs is used when
// it is shorter, and a command's timeoutMs of 0 turns the limit off.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

const SLEEP = (ms: number) => ({ command: "node", args: ["-e", `setTimeout(() => {}, ${ms})`] });

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-timeout-"));
  const sandbox = new LocalSandbox({ mode: "local", root, timeoutMs: 1_000 }); // (1)
  const lines: string[] = [];
  try {
    const runs = [
      ["policy 1000 ms, sleeps 5 s", await sandbox.run(SLEEP(5_000))],
      ["own 300 ms, sleeps 5 s", await sandbox.run({ ...SLEEP(5_000), timeoutMs: 300 })], // (2)
      ["own 0, sleeps 1.5 s", await sandbox.run({ ...SLEEP(1_500), timeoutMs: 0 })] // (3)
    ] as const;
    for (const [label, result] of runs) {
      lines.push(`${label.padEnd(27)} timedOut=${result.timedOut} limit=${result.timeoutMs}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
