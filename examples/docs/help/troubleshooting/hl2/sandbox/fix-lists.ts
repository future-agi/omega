// Fix for a command-list refusal: keep specific programs out with commandDenylist. An allowlist
// matches the program a tool spawns, and the shell tools spawn bash, so it refuses every shell line.
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    commandDenylist: ["rm", "curl", "ssh"] // (1)
  });
  const result = await sandbox.run({ command: "bash", args: ["-lc", "node --version"] }); // (2)
  return { exitCode: result.exitCode, stdout: result.stdout.trim() };
}
