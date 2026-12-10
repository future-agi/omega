// Whether a local sandbox holds network "none" on this host, asked before the first command, and the
// docker policy that holds it where a local one cannot (Ubuntu 24.04's default, Windows).
import {
  describeSandboxNetworkNoneHost,
  sandboxPolicyForNetworkNoneHost,
  type SandboxNetworkNoneHostInput,
  type SandboxPolicy
} from "@omega/core";

export function main(host: SandboxNetworkNoneHostInput = {}) {
  const local: SandboxPolicy = { mode: "local", root: ".omega/workspace", network: "none", commandAllowlist: ["node", "python3"] };
  const report = describeSandboxNetworkNoneHost(host); // (1)
  const policy = sandboxPolicyForNetworkNoneHost(local, report); // (2)
  console.log(report.summary); // (3)
  return { backend: report.backend, mode: policy.mode, image: policy.image, network: policy.network, fix: report.fix };
}
