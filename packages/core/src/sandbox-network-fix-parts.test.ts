import { describe, expect, it } from "vitest";
import type { SandboxNetworkNamespaceProbe } from "./sandbox-network-confinement.js";
import {
  sandboxNetworkFix,
  sandboxNetworkFixParts,
  type SandboxNetworkFixInput,
  type SandboxNetworkFixParts
} from "./sandbox-network-fix.js";
import { describeSandboxNetworkNoneHost, type SandboxDockerProbe } from "./sandbox-network-host.js";

// RC fix A (R2): an independent grade of the RC new-user walk scored omega init 3.0. Its README's Sandbox section
// carried the one-line fix: about 90 words, three ", or " branches, no numbering and no risk labels. That line cannot
// be split at ", or " (the egress option has `network: "none" or a docker sandbox` inside it), so core now gives the
// options themselves, in order, each with the risk fi-sandbox approved for it, and sandboxNetworkFix joins them.

const DOCKER_RISK = "(changes the Docker daemon for every container on this host)";
/** fi-sandbox: rootless to rootful also gives up rootless isolation, so it carries its own, stronger label. */
const ROOTFUL_RISK = "(changes the Docker daemon for every container and gives up rootless isolation)";
const SYSCTL_RISK = "(lowers a kernel protection for the whole machine)";
const FULL_RISK = "(no network isolation: the agent's shell commands can reach any host)";

const APPARMOR = { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" };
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

/** The join the parts document: each option after the first behind its separator (", or " unless it says ", "), then "; " and the trailer. */
function joined(parts: SandboxNetworkFixParts): string {
  const line = parts.options.map((option, index) => (index === 0 ? option.text : `${option.separator ?? ", or "}${option.text}`)).join("");
  return parts.trailer === undefined ? line : `${line}; ${parts.trailer}`;
}

describe("sandboxNetworkFixParts: the ordered options, each with its risk", () => {
  it("a userns-remap daemon with omega init's words: the remap switch, the sysctl, the opt-in, each labelled", () => {
    const input: SandboxNetworkFixInput = {
      requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerInstalled: true, dockerRemapsUserNamespaces: true, ...INIT_WORDING
    };
    expect(sandboxNetworkFixParts(input)).toEqual({
      options: [
        { text: `turn off the Docker daemon's userns-remap (${REMAP}) and re-run omega init (without --sandbox local), which then writes a docker sandbox`, risk: DOCKER_RISK },
        { text: APPARMOR_SYSCTL, risk: SYSCTL_RISK },
        { text: 'opt in to full network by setting "network": "full" in omega.agent.json', risk: FULL_RISK }
      ]
    });
  });

  it("the Docker option is labelled only where it is the userns-remap switch", () => {
    const docker = (input: Partial<SandboxNetworkFixInput>) =>
      sandboxNetworkFixParts({ requested: "none", platform: "linux", restriction: APPARMOR, ...input }).options.find((option) => option.text.includes(DOCKER));
    expect(docker({ dockerUsable: false, dockerRemapsUserNamespaces: true })).toEqual({ text: `turn off the Docker daemon's userns-remap (${REMAP}) and ${DOCKER}`, risk: DOCKER_RISK });
    expect(docker({ dockerUsable: false, dockerRemapsUserNamespaces: true, dockerRootless: true })?.risk).toBe(DOCKER_RISK);
    // The rootless-to-rootful switch: its own label (fi-sandbox). Start, install, Docker answering, Docker not asked: no label.
    expect(docker({ dockerUsable: false, dockerRootless: true })).toEqual({ text: `switch to a rootful Docker daemon (${ROOTLESS}) and ${DOCKER}`, risk: ROOTFUL_RISK });
    expect(docker({ dockerUsable: false, dockerInstalled: true })).toEqual({ text: `start Docker (docker version did not answer) and ${DOCKER}` });
    expect(docker({ dockerUsable: false })).toEqual({ text: `install Docker and ${DOCKER}` });
    expect(docker({ dockerUsable: true })).toEqual({ text: `${DOCKER} (Docker answers on this host)` });
    expect(docker({ dockerUsable: true, dockerRemapsUserNamespaces: true })).toEqual({ text: `${DOCKER} (Docker answers on this host)` });
    expect(docker({})).toEqual({ text: `${DOCKER} (install Docker if it is missing)` });
  });

  it("missing unshare with no restriction: installing util-linux comes first, joined by a comma as the line always was", () => {
    expect(sandboxNetworkFixParts({ requested: "none", platform: "linux", missingUnshare: true, dockerUsable: false })).toEqual({
      options: [
        { text: "install util-linux, which provides unshare" },
        { text: `install Docker and ${DOCKER}`, separator: ", " },
        { text: FULL, risk: FULL_RISK }
      ]
    });
  });

  it("off Linux: no sysctl and no util-linux", () => {
    expect(sandboxNetworkFixParts({ requested: "none", platform: "win32", restriction: APPARMOR, missingUnshare: true, dockerUsable: false })).toEqual({
      options: [{ text: `install Docker and ${DOCKER}` }, { text: FULL, risk: FULL_RISK }]
    });
  });

  it("egress, restricted: the remote allowlist, the sysctl, no network, the opt-in, then where a local sandbox holds egress", () => {
    expect(sandboxNetworkFixParts({ requested: "egress", platform: "linux", restriction: APPARMOR })).toEqual({
      options: [
        { text: "use a remote sandbox with an egressAllowlist" },
        { text: APPARMOR_SYSCTL, risk: SYSCTL_RISK },
        { text: NO_NETWORK },
        { text: FULL, risk: FULL_RISK }
      ],
      trailer: HOLDS_EGRESS
    });
  });

  it("egress, missing ip: install iproute2, no network, the remote allowlist, the opt-in", () => {
    expect(sandboxNetworkFixParts({ requested: "egress", platform: "linux", missingIp: true })).toEqual({
      options: [
        { text: "install iproute2, which provides ip" },
        { text: NO_NETWORK, separator: ", " },
        { text: "a remote sandbox with an egressAllowlist", separator: ", " },
        { text: FULL, risk: FULL_RISK }
      ],
      trailer: HOLDS_EGRESS
    });
  });

  it("egress, nothing missing: the no-network option keeps its inner \"or\" in one option", () => {
    const parts = sandboxNetworkFixParts({ requested: "egress", platform: "darwin" });
    expect(parts).toEqual({
      options: [
        { text: NO_NETWORK },
        { text: "a remote sandbox with an egressAllowlist", separator: ", " },
        { text: FULL, risk: FULL_RISK }
      ],
      trailer: HOLDS_EGRESS
    });
    expect(parts.options.filter((option) => option.text.includes('network: "none" or a docker sandbox'))).toHaveLength(1);
  });

  it("every option reads lower-case first, without a trailing period, and every risk is one of the four labels", () => {
    for (const input of INPUTS) {
      for (const option of sandboxNetworkFixParts(input).options) {
        expect(option.text.charAt(0)).toBe(option.text.charAt(0).toLowerCase());
        expect(option.text.endsWith(".")).toBe(false);
        if (option.risk !== undefined) expect([DOCKER_RISK, ROOTFUL_RISK, SYSCTL_RISK, FULL_RISK]).toContain(option.risk);
      }
    }
  });
});

const INPUTS: readonly SandboxNetworkFixInput[] = [
  { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: true },
  { requested: "none", platform: "linux", restriction: APPARMOR },
  { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false },
  { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerInstalled: true },
  { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerRemapsUserNamespaces: true },
  { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerRootless: true },
  { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerRemapsUserNamespaces: true, dockerRootless: true, ...INIT_WORDING },
  { requested: "none", platform: "linux", restriction: APPARMOR, missingUnshare: true, dockerUsable: false },
  { requested: "none", platform: "linux", missingUnshare: true, dockerUsable: false },
  { requested: "none", platform: "linux", missingUnshare: true, dockerUsable: true, ...INIT_WORDING },
  { requested: "none", platform: "linux", dockerUsable: true },
  { requested: "none", platform: "win32", dockerUsable: false },
  { requested: "none", platform: "win32" },
  { requested: "none", platform: "darwin", restriction: APPARMOR, missingUnshare: true },
  { requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerSwitch: "re-run the tool", fullOptIn: "pass --full" },
  { requested: "egress", platform: "linux", restriction: APPARMOR },
  { requested: "egress", platform: "linux", restriction: APPARMOR, missingUnshare: true, missingIp: true },
  { requested: "egress", platform: "linux", missingUnshare: true, missingIp: true, missingSetpriv: true },
  { requested: "egress", platform: "linux", missingIp: true, missingSetpriv: true },
  { requested: "egress", platform: "linux", missingSetpriv: true },
  { requested: "egress", platform: "linux" },
  { requested: "egress", platform: "win32", restriction: APPARMOR, missingUnshare: true },
  { requested: "egress", platform: "darwin", fullOptIn: "pass --full" }
];

describe("sandboxNetworkFix is the parts joined", () => {
  it.each(INPUTS.map((input): [string, SandboxNetworkFixInput] => [JSON.stringify(input), input]))("%s", (_name, input) => {
    expect(sandboxNetworkFix(input)).toBe(joined(sandboxNetworkFixParts(input)));
  });
});

const UBUNTU_DEFAULT: SandboxNetworkNamespaceProbe = {
  ok: false,
  reason: "an unprivileged network namespace could not be created; this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: APPARMOR
};
const REMAP_PROBE: SandboxDockerProbe = { usable: false, reason: REMAP, serverVersion: "29.2.1", userNamespaceRemap: true };

describe("describeSandboxNetworkNoneHost carries the parts next to fix", () => {
  it("refused: fixParts are the same options fix joins", () => {
    const report = describeSandboxNetworkNoneHost({ platform: "linux", probeNamespace: () => UBUNTU_DEFAULT, probeDocker: () => REMAP_PROBE, ...INIT_WORDING });
    expect(report.backend).toBe("refused");
    expect(report.fixParts).toEqual(sandboxNetworkFixParts({
      requested: "none", platform: "linux", restriction: APPARMOR, dockerUsable: false, dockerInstalled: true, dockerRemapsUserNamespaces: true, ...INIT_WORDING
    }));
    expect(report.fixParts?.options.map((option) => option.risk)).toEqual([DOCKER_RISK, SYSCTL_RISK, FULL_RISK]);
    expect(report.fix).toBe(joined(report.fixParts ?? { options: [] }));
    expect(report.summary.endsWith(`Fix: ${report.fix ?? ""}`)).toBe(true);
  });

  it("Docker holds it: fixParts sit next to fix, unlabelled for Docker", () => {
    const report = describeSandboxNetworkNoneHost({ platform: "linux", probeNamespace: () => UBUNTU_DEFAULT, probeDocker: () => ({ usable: true, serverVersion: "29.2.1" }) });
    expect(report.backend).toBe("docker");
    expect(report.fix).toBe(joined(report.fixParts ?? { options: [] }));
    expect(report.fixParts?.options[0]).toEqual({ text: `${DOCKER} (Docker answers on this host)` });
  });

  it("enforceable: no fix and no fixParts", () => {
    const report = describeSandboxNetworkNoneHost({ platform: "darwin", hasExecutable: () => true, probeDocker: () => { throw new Error("Docker must not be asked"); } });
    expect(report.enforceable).toBe(true);
    expect(report.fix).toBeUndefined();
    expect(report.fixParts).toBeUndefined();
  });
});
