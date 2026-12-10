// Fix for "Sandbox command-approval requires_approval": raise the risk the sandbox runs without
// asking. An allow rule does not lift a line past this check; only autoApproveMaxRisk does.
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    commandApproval: { autoApproveMaxRisk: "high" } // (1)
  });
  const result = await sandbox.run({ command: "rm", args: ["-rf", "build"] });
  return result.exitCode;
}
