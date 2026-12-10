import { describe, expect, it } from "vitest";
import { sandboxNetworkFix, type SandboxNetworkFixInput } from "./sandbox-network-fix.js";

// RC fix A (R2): sandboxNetworkFix is now built from sandboxNetworkFixParts, so omega init's README can number the
// options with their risks. Every surface that prints the one line (the refusal, describeConfinement().network,
// --json sandbox.line, .omega/first-run.json, the chat notice) must keep its bytes. Each string below is the line at
// 6d098b68 for one branch, copied from the code and the existing tests; this file imports only sandboxNetworkFix,
// so it passes at 6d098b68 and after the change alike.

const APPARMOR = { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" };
const USERNS_CLONE = { sysctl: "kernel.unprivileged_userns_clone", value: "0", allow: "1" };
const MAX_USERNS = { sysctl: "user.max_user_namespaces", value: "0", allow: "15000" };

const DOCKER = 'use a docker sandbox with network: "none"';
const FULL = 'opt in to full network with network: "full"';
const APPARMOR_SYSCTL = "allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0";
const NO_NETWORK = 'use network: "none" or a docker sandbox with network: "none" for no network';
const HOLDS_EGRESS = 'a local sandbox holds "egress" on macOS, and on Linux where unprivileged user namespaces are allowed';
const REMAP = "this Docker daemon remaps user namespaces, so the container cannot write its owner-only root";
const ROOTLESS = "Omega does not use a rootless Docker daemon for this sandbox, because its user mapping is not yet measured to write the owner-only root";
const INIT_WORDING = {
  dockerSwitch: "re-run omega init (without --sandbox local), which then writes a docker sandbox",
  fullOptIn: 'opt in to full network by setting "network": "full" in omega.agent.json'
} as const;

const NONE_CASES: Array<[string, SandboxNetworkFixInput, string]> = [
  [
    "linux, restricted, Docker answers",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: true },
    `${DOCKER} (Docker answers on this host), or ${APPARMOR_SYSCTL}, or ${FULL}`
  ],
  [
    "linux, restricted, Docker not asked",
    { requested: "none", platform: "linux", restriction: APPARMOR },
    `${DOCKER} (install Docker if it is missing), or ${APPARMOR_SYSCTL}, or ${FULL}`
  ],
  [
    "linux, restricted, Docker not installed",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false },
    `install Docker and ${DOCKER}, or ${APPARMOR_SYSCTL}, or ${FULL}`
  ],
  [
    "linux, restricted, Docker installed but silent",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerInstalled: true },
    `start Docker (docker version did not answer) and ${DOCKER}, or ${APPARMOR_SYSCTL}, or ${FULL}`
  ],
  [
    "linux, restricted, a userns-remap daemon",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerInstalled: true, dockerRemapsUserNamespaces: true },
    `turn off the Docker daemon's userns-remap (${REMAP}) and ${DOCKER}, or ${APPARMOR_SYSCTL}, or ${FULL}`
  ],
  [
    "linux, restricted, a rootless daemon",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerInstalled: true, dockerRootless: true },
    `switch to a rootful Docker daemon (${ROOTLESS}) and ${DOCKER}, or ${APPARMOR_SYSCTL}, or ${FULL}`
  ],
  [
    "linux, restricted, remap and rootless: remap first",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerRemapsUserNamespaces: true, dockerRootless: true },
    `turn off the Docker daemon's userns-remap (${REMAP}) and ${DOCKER}, or ${APPARMOR_SYSCTL}, or ${FULL}`
  ],
  [
    "linux, restricted, Docker answers: the remap flag is ignored",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: true, dockerRemapsUserNamespaces: true },
    `${DOCKER} (Docker answers on this host), or ${APPARMOR_SYSCTL}, or ${FULL}`
  ],
  [
    "linux, restricted and missing unshare: the sysctl wins, unshare is not named",
    { requested: "none", platform: "linux", restriction: APPARMOR, missingUnshare: true, dockerUsable: false },
    `install Docker and ${DOCKER}, or ${APPARMOR_SYSCTL}, or ${FULL}`
  ],
  [
    "linux, kernel.unprivileged_userns_clone",
    { requested: "none", platform: "linux", restriction: USERNS_CLONE, dockerUsable: false },
    `install Docker and ${DOCKER}, or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.unprivileged_userns_clone=1, or ${FULL}`
  ],
  [
    "linux, user.max_user_namespaces",
    { requested: "none", platform: "linux", restriction: MAX_USERNS, dockerUsable: false },
    `install Docker and ${DOCKER}, or allow unprivileged user namespaces host-wide with sudo sysctl -w user.max_user_namespaces=15000, or ${FULL}`
  ],
  [
    "linux, missing unshare, no restriction",
    { requested: "none", platform: "linux", missingUnshare: true, dockerUsable: false },
    `install util-linux, which provides unshare, install Docker and ${DOCKER}, or ${FULL}`
  ],
  [
    "linux, missing unshare, Docker answers",
    { requested: "none", platform: "linux", missingUnshare: true, dockerUsable: true },
    `install util-linux, which provides unshare, ${DOCKER} (Docker answers on this host), or ${FULL}`
  ],
  [
    "linux, no restriction, nothing missing",
    { requested: "none", platform: "linux", dockerUsable: true },
    `${DOCKER} (Docker answers on this host), or ${FULL}`
  ],
  [
    "Windows, Docker not installed",
    { requested: "none", platform: "win32", dockerUsable: false },
    `install Docker and ${DOCKER}, or ${FULL}`
  ],
  [
    "Windows, Docker not asked",
    { requested: "none", platform: "win32" },
    `${DOCKER} (install Docker if it is missing), or ${FULL}`
  ],
  [
    "Windows with a restriction and missing unshare: both ignored off Linux",
    { requested: "none", platform: "win32", restriction: APPARMOR, missingUnshare: true, dockerUsable: false },
    `install Docker and ${DOCKER}, or ${FULL}`
  ],
  [
    "macOS, Docker not asked",
    { requested: "none", platform: "darwin" },
    `${DOCKER} (install Docker if it is missing), or ${FULL}`
  ],
  [
    "a surface's own words",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerSwitch: "re-run the tool", fullOptIn: "pass --full" },
    `install Docker and re-run the tool, or ${APPARMOR_SYSCTL}, or pass --full`
  ],
  [
    "omega init's words on a userns-remap daemon (the RC walk's host)",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerInstalled: true, dockerRemapsUserNamespaces: true, ...INIT_WORDING },
    `turn off the Docker daemon's userns-remap (${REMAP}) and re-run omega init (without --sandbox local), which then writes a docker sandbox, ` +
      `or ${APPARMOR_SYSCTL}, or opt in to full network by setting "network": "full" in omega.agent.json`
  ],
  [
    "omega init's words without Docker",
    { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, ...INIT_WORDING },
    "install Docker and re-run omega init (without --sandbox local), which then writes a docker sandbox, " +
      `or ${APPARMOR_SYSCTL}, or opt in to full network by setting "network": "full" in omega.agent.json`
  ]
];

const EGRESS_CASES: Array<[string, SandboxNetworkFixInput, string]> = [
  [
    "linux, restricted",
    { requested: "egress", platform: "linux", restriction: APPARMOR },
    `use a remote sandbox with an egressAllowlist, or ${APPARMOR_SYSCTL}, or ${NO_NETWORK}, or ${FULL}; ${HOLDS_EGRESS}`
  ],
  [
    "linux, restricted and missing unshare and ip: the sysctl wins",
    { requested: "egress", platform: "linux", restriction: APPARMOR, missingUnshare: true, missingIp: true },
    `use a remote sandbox with an egressAllowlist, or ${APPARMOR_SYSCTL}, or ${NO_NETWORK}, or ${FULL}; ${HOLDS_EGRESS}`
  ],
  [
    "linux, missing unshare (before ip and setpriv)",
    { requested: "egress", platform: "linux", missingUnshare: true, missingIp: true, missingSetpriv: true },
    `install util-linux, which provides unshare, ${NO_NETWORK}, a remote sandbox with an egressAllowlist, or ${FULL}; ${HOLDS_EGRESS}`
  ],
  [
    "linux, missing ip (before setpriv)",
    { requested: "egress", platform: "linux", missingIp: true, missingSetpriv: true },
    `install iproute2, which provides ip, ${NO_NETWORK}, a remote sandbox with an egressAllowlist, or ${FULL}; ${HOLDS_EGRESS}`
  ],
  [
    "linux, missing setpriv",
    { requested: "egress", platform: "linux", missingSetpriv: true },
    `install util-linux, which provides setpriv, ${NO_NETWORK}, a remote sandbox with an egressAllowlist, or ${FULL}; ${HOLDS_EGRESS}`
  ],
  [
    "linux, nothing missing",
    { requested: "egress", platform: "linux" },
    `${NO_NETWORK}, a remote sandbox with an egressAllowlist, or ${FULL}; ${HOLDS_EGRESS}`
  ],
  [
    "linux, Docker's answer does not change egress",
    { requested: "egress", platform: "linux", dockerUsable: false, dockerRemapsUserNamespaces: true, dockerSwitch: "re-run the tool" },
    `${NO_NETWORK}, a remote sandbox with an egressAllowlist, or ${FULL}; ${HOLDS_EGRESS}`
  ],
  [
    "Windows, with a restriction and missing tools: all ignored off Linux",
    { requested: "egress", platform: "win32", restriction: APPARMOR, missingUnshare: true, missingIp: true, missingSetpriv: true },
    `${NO_NETWORK}, a remote sandbox with an egressAllowlist, or ${FULL}; ${HOLDS_EGRESS}`
  ],
  [
    "macOS",
    { requested: "egress", platform: "darwin" },
    `${NO_NETWORK}, a remote sandbox with an egressAllowlist, or ${FULL}; ${HOLDS_EGRESS}`
  ],
  [
    "a surface's own opt-in words, restricted",
    { requested: "egress", platform: "linux", restriction: APPARMOR, fullOptIn: "pass --full" },
    `use a remote sandbox with an egressAllowlist, or ${APPARMOR_SYSCTL}, or ${NO_NETWORK}, or pass --full; ${HOLDS_EGRESS}`
  ],
  [
    "a surface's own opt-in words, nothing missing",
    { requested: "egress", platform: "linux", fullOptIn: "pass --full" },
    `${NO_NETWORK}, a remote sandbox with an egressAllowlist, or pass --full; ${HOLDS_EGRESS}`
  ]
];

describe("sandboxNetworkFix keeps its bytes on every branch", () => {
  it.each(NONE_CASES)("none: %s", (_name, input, line) => {
    expect(sandboxNetworkFix(input)).toBe(line);
  });

  it.each(EGRESS_CASES)("egress: %s", (_name, input, line) => {
    expect(sandboxNetworkFix(input)).toBe(line);
  });

  it("never ends with a period and is one line", () => {
    for (const [, input] of [...NONE_CASES, ...EGRESS_CASES]) {
      const line = sandboxNetworkFix(input);
      expect(line.endsWith(".")).toBe(false);
      expect(line).not.toContain("\n");
    }
  });
});
