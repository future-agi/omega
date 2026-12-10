// Fix for "Sandbox network 'none' cannot be enforced for a local command on this host": read what the
// host holds before you rely on it, and run commands in Docker where it holds nothing.
import { LocalSandbox } from "@omega/core";

export async function main(root: string) {
  const sandbox = new LocalSandbox({ mode: "local", root, network: "none" });
  const { network } = sandbox.describeConfinement(); // (1)
  if (network?.enforcement !== "enforced") {
    return { enforcement: network?.enforcement, reason: network?.reason, fix: network?.fix }; // (2)
  }
  const result = await sandbox.run({ command: "node", args: ["--version"] });
  return { enforcement: network.enforcement, exitCode: result.exitCode };
}
