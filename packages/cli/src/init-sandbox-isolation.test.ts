import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SandboxDockerProbe, SandboxNetworkNoneHostInput, SandboxNetworkNoneHostReport } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { initCommand } from "./init-command.js";
import { initSandboxReadmeFixes } from "./init-wording.js";

// The README's "## Sandbox" section on a Linux host that blocks unprivileged user namespaces
// (kernel.apparmor_restrict_unprivileged_userns=1). Linux has no shell confinement mechanism (macOS seatbelt is the
// only one), so a local sandbox with "network": "full" runs the agent's shell commands as ordinary processes of this
// user: they can read and change the user's files and reach any host. The "local, full network" bullet must say that
// plainly (files as well as network), and, since it offers no isolation at all on this host, it ranks below the docker
// bullet in every Docker state, so the list stays safest first.

const RESTRICTION = { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" };
const RESTRICTED_REASON =
  "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: write failed " +
  "/proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces";
const RESTRICTED_PROBE = () => ({ ok: false as const, reason: RESTRICTED_REASON, restriction: RESTRICTION });

const DOCKER_USABLE: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_STOPPED: SandboxDockerProbe = {
  usable: false,
  reason: "docker version did not answer: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
};
const DOCKER_MISSING: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const DOCKER_DENIED: SandboxDockerProbe = {
  usable: false,
  reason: "docker version did not answer: permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: connect: permission denied"
};
const DOCKER_REMAP: SandboxDockerProbe = {
  usable: false,
  reason: "this Docker daemon remaps user namespaces, so the container cannot write its owner-only root",
  serverVersion: "29.2.1",
  userNamespaceRemap: true
};
const DOCKER_ROOTLESS: SandboxDockerProbe = {
  usable: false,
  reason: "Omega does not use a rootless Docker daemon for this sandbox, because its user mapping is not yet measured to write the owner-only root",
  serverVersion: "29.2.1",
  rootless: true
};
const DOCKER_UNKNOWN: SandboxDockerProbe = { usable: false, reason: "docker version did not answer: spawnSync docker ETIMEDOUT" };

/** Every Docker probe state: [name, probe, whether Docker works here (usable, or only needs starting)]. */
const DOCKER_STATES: readonly (readonly [string, SandboxDockerProbe, boolean])[] = [
  ["usable", DOCKER_USABLE, true],
  ["stopped", DOCKER_STOPPED, true],
  ["missing", DOCKER_MISSING, false],
  ["denied", DOCKER_DENIED, false],
  ["remap", DOCKER_REMAP, false],
  ["rootless", DOCKER_ROOTLESS, false],
  ["unknown", DOCKER_UNKNOWN, false]
];

/** A synthetic host report for the Linux userns-blocked path, like init-wording.test.ts builds them. */
function restrictedHost(docker: SandboxDockerProbe): SandboxNetworkNoneHostReport {
  return {
    enforceable: false,
    mechanism: "none",
    backend: "refused",
    summary: "synthetic",
    reason: RESTRICTED_REASON,
    shortReason: "kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces",
    restriction: RESTRICTION,
    docker
  } as unknown as SandboxNetworkNoneHostReport;
}

const bulletLines = (text: string): string[] => text.split("\n").filter((line) => line.startsWith("- **"));
const bulletName = (line: string): string => /^- \*\*[^*]+\*\*/u.exec(line)![0];
const SAFEST_FIRST = ["- **none**", "- **remote**", "- **docker**", "- **local, full network**", "- **local**"];

function fullNetworkBullet(text: string): string {
  const found = bulletLines(text).filter((line) => line.startsWith("- **local, full network**"));
  expect(found).toHaveLength(1);
  return found[0]!;
}

/** What the "local, full network" bullet must say on this host: no isolation, files as well as network. */
function expectNamesFilesAndNetwork(bullet: string): void {
  expect(bullet).toContain("no isolation on this host");
  expect(bullet).toMatch(/\brun as you\b/u);
  expect(bullet).toMatch(/can read and change your files/u);
  expect(bullet).toMatch(/reach any host/u);
  // The risk is not only the network: the network-only wording is gone from this bullet.
  expect(bullet).not.toContain("no network isolation");
  // The fix itself stays the same.
  expect(bullet).toContain('`"network": "full"`');
}

/** Bullets in order: none, remote, docker, local with full network, then the local sysctl bullet last. */
function expectSafestFirst(text: string): void {
  const lines = bulletLines(text);
  expect(lines.map(bulletName)).toEqual(SAFEST_FIRST);
  const names = lines.map(bulletName);
  expect(names.indexOf("- **local, full network**")).toBeGreaterThan(names.indexOf("- **docker**"));
  expect(lines.at(-1)).toMatch(/^- \*\*local\*\* \(what `omega init` wrote\): `kernel\.apparmor_restrict_unprivileged_userns=1` .*sudo sysctl -w kernel\.apparmor_restrict_unprivileged_userns=0/u);
}

describe("initSandboxReadmeFixes on Linux with unprivileged user namespaces blocked", () => {
  it.each(DOCKER_STATES)("Docker %s: the local, full network bullet says no isolation on this host, naming your files and any host", (_state, docker) => {
    expectNamesFilesAndNetwork(fullNetworkBullet(initSandboxReadmeFixes(restrictedHost(docker), " --model echo", " --sandbox auto")));
  });

  it.each(DOCKER_STATES)("Docker %s: the local, full network bullet comes after the docker bullet; none first, remote second, the sysctl last", (_state, docker) => {
    expectSafestFirst(initSandboxReadmeFixes(restrictedHost(docker), " --model echo", " --sandbox auto"));
  });
});

const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function project(): Promise<string> {
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-isolation-"));
  created.push(tmp);
  return path.join(tmp, "my-agent");
}

const ubuntu = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "linux", probeNamespace: RESTRICTED_PROBE, probeDocker: () => docker });

async function initReadmeSandboxSection(args: readonly string[], host: SandboxNetworkNoneHostInput): Promise<string> {
  const code = await initCommand(args, {
    stdout: { write: () => undefined },
    stderr: { write: () => undefined },
    sandboxNetworkHost: host,
    // These tests do not pin the pnpm install note; a pinned matching version keeps them off this machine's pnpm.
    pnpmVersion: () => "10.12.1"
  } as Parameters<typeof initCommand>[1]);
  expect(code).toBe(0);
  const target = args[0]!;
  const readme = await readFile(path.join(target, "README.md"), "utf8");
  const start = readme.indexOf("\n## Sandbox\n");
  expect(start).toBeGreaterThan(0);
  return readme.substring(start, readme.indexOf("\n## Lifecycle Workplan\n"));
}

// Docker usable needs an explicit --sandbox local (else init writes a docker sandbox and no Sandbox section).
const END_TO_END: readonly (readonly [string, readonly string[], SandboxDockerProbe])[] = [
  ["usable, with an explicit --sandbox local", ["--sandbox", "local"], DOCKER_USABLE],
  ["stopped", [], DOCKER_STOPPED],
  ["missing", [], DOCKER_MISSING],
  ["denied", [], DOCKER_DENIED]
];

describe("omega init's README Sandbox section on Linux with unprivileged user namespaces blocked", () => {
  it.each(END_TO_END)("Docker %s: the local, full network bullet names your files, and comes after the docker bullet", async (_state, extra, docker) => {
    const target = await project();
    const section = await initReadmeSandboxSection([target, ...extra], ubuntu(docker));
    expectSafestFirst(section);
    expectNamesFilesAndNetwork(fullNetworkBullet(section));
  }, 60_000);
});

// The local sandbox that omega init writes sets no `commandApproval`, and core's approval gate is opt-in
// (packages/core/src/sandbox.ts), so nothing asks before a shell command runs. The "local, full network" bullet must
// not claim that approval applies; it says the sandbox asks no approval, names the `commandAllowlist` it does check,
// and says an interpreter on that list can run any code you can.

/** What the "local, full network" bullet must say about approval and the allowlist. */
function expectNoApprovalClaim(bullet: string): void {
  expect(bullet).not.toContain("command approval still applies");
  expect(bullet).not.toMatch(/approval still applies/iu);
  expect(bullet).toMatch(/asks no approval before a command runs/u);
  expect(bullet).toMatch(/commandAllowlist/u);
  expect(bullet).toMatch(/can run any code you can/u);
}

describe("initSandboxReadmeFixes: the local, full network bullet does not promise command approval", () => {
  it.each(DOCKER_STATES)("Docker %s: says the sandbox asks no approval and names commandAllowlist and interpreters on it", (_state, docker) => {
    expectNoApprovalClaim(fullNetworkBullet(initSandboxReadmeFixes(restrictedHost(docker), " --model echo", " --sandbox auto")));
  });

  it("omega init, Docker missing: the README's local, full network bullet says the sandbox asks no approval", async () => {
    const target = await project();
    const section = await initReadmeSandboxSection([target], ubuntu(DOCKER_MISSING));
    expectNoApprovalClaim(fullNetworkBullet(section));
  }, 60_000);
});
