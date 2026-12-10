// Fix for a command that comes back with timedOut: true. The sandbox's timeoutMs is the limit for a
// command that sets none; when both set one, the shorter wins, so raise the policy's limit first.
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({ mode: "local", root, timeoutMs: 10 * 60_000 }); // (1)
  const result = await sandbox.run({
    command: "node",
    args: ["-e", "setTimeout(() => {}, 500)"],
    timeoutMs: 5 * 60_000 // (2)
  });
  return `timedOut=${result.timedOut} limit=${result.timeoutMs}`;
}
