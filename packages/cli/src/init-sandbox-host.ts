/**
 * The sandbox `omega init` writes on a host where a local sandbox cannot hold `network: "none"`, and
 * the full `Sandbox:` line about it (`--json`'s `sandbox.line`; init's human output may print a short one instead).
 *
 * The default project (`--sandbox local`, the default) and the personal-agent template (`--sandbox auto`
 * with a personal brief) ask for a local sandbox with `network: "none"`. Ubuntu 24.04 restricts the
 * unprivileged user namespaces that needs by default, and Windows has no mechanism, so there every
 * shell command of that sandbox is refused. Before writing, `omega init` asks the host
 * (`describeSandboxNetworkNoneHost`):
 *
 * - enforceable: the local sandbox is written, as everywhere else.
 * - not enforceable, Docker answers without remapping user namespaces and is not rootless, and `--sandbox local` was not
 *   given: a docker sandbox with `network: "none"` is written instead (same root, mounted at
 *   `/workspace`), and the line says why. A `userns-remap` daemon is not usable: its container's user
 *   cannot write the owner-only root. Nor is a rootless one, as a precaution until it is measured.
 * - otherwise: the local sandbox is written, and the line says its shell commands will be refused and
 *   names the fix: the measured sysctl, Docker (install it, start it, turn off its `userns-remap`, or switch from a rootless daemon to a rootful one),
 *   or the explicit opt-in to `"network": "full"`. Init prints a short `Sandbox:` line in its place and writes this one to the
 *   README's Sandbox section. `.omega/first-run.json` then says the sandbox is refused (`createAgentBuilderFirstRunProof`, same answer).
 *
 * The network is never turned on by `omega init`.
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  describeSandboxNetworkNoneHost,
  sandboxPolicyForNetworkNoneHost,
  type SandboxNetworkNoneHostInput,
  type SandboxNetworkNoneHostReport,
  type SandboxPolicy
} from "@omega/core";

/** What `omega init` writes and prints for the scaffold's sandbox. */
export interface InitSandboxHostChoice {
  /** The sandbox the spec gets. */
  readonly sandbox: SandboxPolicy | undefined;
  /** The full `Sandbox:` line, without a newline (`--json`'s `sandbox.line`). Where the host refuses a kept local sandbox, init prints a short one and puts this one in the README. */
  readonly line: string;
  /** The host's answer, present when the scaffold asked for a local sandbox with `network: "none"`. */
  readonly host?: SandboxNetworkNoneHostReport;
}

/** The `fix` wording of a refused line: how to get a docker sandbox, and the explicit opt-in to full network. */
const INIT_FIX_WORDING = {
  dockerSwitch: "re-run omega init (without --sandbox local), which then writes a docker sandbox",
  fullOptIn: 'opt in to full network by setting "network": "full" in omega.agent.json'
} as const;

function plainLine(sandbox: SandboxPolicy | undefined): string {
  return `Sandbox: ${sandbox?.mode ?? "none"}${sandbox?.mode === "local" ? " (host-local; use --sandbox auto or --sandbox docker for containerized tool work)" : ""}`;
}

/**
 * Decide the scaffold's sandbox for this host. `explicitLocal` is true when the operator passed
 * `--sandbox local`, which is kept as asked. `host` holds test seams for the confinement probe and Docker.
 */
export function chooseInitSandboxForHost(
  sandbox: SandboxPolicy | undefined,
  options: { readonly explicitLocal: boolean; readonly host?: SandboxNetworkNoneHostInput }
): InitSandboxHostChoice {
  if (sandbox === undefined || sandbox.mode !== "local" || sandbox.network !== "none") {
    return { sandbox, line: plainLine(sandbox) };
  }
  const host = describeSandboxNetworkNoneHost({ ...options.host, ...INIT_FIX_WORDING });
  if (host.enforceable) return { sandbox, line: plainLine(sandbox), host };
  if (host.docker?.usable === true && !options.explicitLocal) {
    const docker = sandboxPolicyForNetworkNoneHost(sandbox, host);
    return {
      sandbox: docker,
      line:
        `Sandbox: docker (${docker.image ?? "no image"}), network none: a local sandbox cannot enforce network "none" on this host ` +
        `(${host.shortReason ?? "no mechanism"}), and Docker ${host.docker.serverVersion} can enforce it`,
      host
    };
  }
  return {
    sandbox,
    line:
      `Sandbox: local, network none cannot be enforced on this host (${host.shortReason ?? "no mechanism"}), ` +
      `so its shell commands will be refused. Fix: ${host.fix ?? "use a docker sandbox"}`,
    host
  };
}

/**
 * Creates a docker scaffold's relative root inside `targetDir`, owner-only: Docker would otherwise
 * create the bind-mount source itself, owned by root, where the container's user cannot write.
 */
export async function createInitDockerRoot(targetDir: string, sandbox: SandboxPolicy | undefined): Promise<void> {
  if (sandbox?.mode !== "docker" || sandbox.root === undefined || path.isAbsolute(sandbox.root)) return;
  const root = path.resolve(targetDir, sandbox.root);
  if (!root.startsWith(`${path.resolve(targetDir)}${path.sep}`)) return;
  await mkdir(root, { recursive: true, mode: 0o700 });
}
