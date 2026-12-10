import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  SANDBOX_NETWORK_NONE_DOCKER_IMAGE,
  createSandbox,
  describeSandboxNetworkNoneHost,
  measureUserNamespaceRestriction,
  probeSandboxDocker,
  resetSandboxDockerProbeForTests,
  resolveSandboxNetworkConfinement,
  sandboxNetworkFix,
  sandboxPolicyForNetworkNoneHost,
  validateAgentSpec,
  type DockerSandboxPolicy,
  type LocalSandboxPolicy,
  type SandboxDockerProbe,
  type SandboxNetworkNamespaceProbe,
  type SandboxPolicy
} from "./index.js";

// Lead ruling 149 (R1-core-sandbox-b): the first run on a host with no mechanism for a local network "none"
// (Ubuntu 24.04's default restricted user namespaces, Windows). At 841c5bb42 a local
// sandbox there refused every command with no fix beyond "an administrator can allow them", nothing measured
// which kernel setting was the cause, and no surface could ask up front whether Docker could hold "none"
// instead. The host is simulated through the confinement probe's seams (platform, probeNamespace) and a Docker
// seam; the real Ubuntu kernel and live Docker run on a cloud VM.

const APPARMOR = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
const USERNS_CLONE = "/proc/sys/kernel/unprivileged_userns_clone";
const MAX_USERNS = "/proc/sys/user/max_user_namespaces";

const UBUNTU_DEFAULT: SandboxNetworkNamespaceProbe = {
  ok: false,
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
};
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const ubuntu = (docker: SandboxDockerProbe) => ({ platform: "linux" as const, probeNamespace: () => UBUNTU_DEFAULT, probeDocker: () => docker });

const created: string[] = [];
const sandboxes: LocalSandbox[] = [];
afterEach(async () => {
  resetSandboxDockerProbeForTests();
  for (const sandbox of sandboxes.splice(0)) await sandbox.dispose?.();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function scratch(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  created.push(directory);
  return directory;
}

/** A sandbox built while the process reports `platform`, which keeps the plan it resolved then. */
async function builtOn(platform: NodeJS.Platform, policy: Partial<LocalSandboxPolicy>): Promise<LocalSandbox> {
  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  const root = await scratch("omega-149-root-");
  Object.defineProperty(process, "platform", { ...real, value: platform });
  try {
    const sandbox = new LocalSandbox({ mode: "local", root, ...policy });
    sandboxes.push(sandbox);
    return sandbox;
  } finally {
    Object.defineProperty(process, "platform", real);
  }
}

describe("measureUserNamespaceRestriction names the kernel setting that refuses a namespace", () => {
  const read = (values: Record<string, string>) => (file: string) => values[file];

  it("reads AppArmor's switch first, then Debian's patch, then the namespace limit", () => {
    expect(measureUserNamespaceRestriction(read({ [APPARMOR]: "1\n", [USERNS_CLONE]: "0", [MAX_USERNS]: "0" })))
      .toEqual({ sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" });
    expect(measureUserNamespaceRestriction(read({ [APPARMOR]: "0", [USERNS_CLONE]: "0\n" })))
      .toEqual({ sysctl: "kernel.unprivileged_userns_clone", value: "0", allow: "1" });
    expect(measureUserNamespaceRestriction(read({ [MAX_USERNS]: "0" })))
      .toEqual({ sysctl: "user.max_user_namespaces", value: "0", allow: "15000" });
  });

  it("names nothing where every setting allows namespaces, or none can be read (macOS, Windows)", () => {
    expect(measureUserNamespaceRestriction(read({ [APPARMOR]: "0", [USERNS_CLONE]: "1", [MAX_USERNS]: "63370" }))).toBeUndefined();
    expect(measureUserNamespaceRestriction(read({}))).toBeUndefined();
  });
});

describe("a refused local network plan carries a one-line fix", () => {
  it("names the measured sysctl, Docker and the explicit opt-in to full network on Ubuntu's default", () => {
    const plan = resolveSandboxNetworkConfinement({ network: "none", platform: "linux", probeNamespace: () => UBUNTU_DEFAULT });
    expect(plan).toMatchObject({ enforcement: "refused", restriction: UBUNTU_DEFAULT.restriction });
    expect(plan.fix).toBe(
      'use a docker sandbox with network: "none" (install Docker if it is missing), ' +
        'or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, ' +
        'or opt in to full network with network: "full"'
    );
    expect(plan.fix).not.toContain("\n");
  });

  it("asks for unshare where it is missing, and names no sysctl on Windows", () => {
    const missing = resolveSandboxNetworkConfinement({
      network: "none", platform: "linux",
      probeNamespace: () => ({ ok: false, reason: "no unshare executable at /usr/bin/unshare or /bin/unshare (util-linux)", missingUnshare: true })
    });
    expect(missing.fix).toMatch(/^install util-linux, which provides unshare, use a docker sandbox/u);
    const windows = resolveSandboxNetworkConfinement({ network: "none", platform: "win32" });
    expect(windows.fix).toBe('use a docker sandbox with network: "none" (install Docker if it is missing), or opt in to full network with network: "full"');
  });

  it("keeps egress fail-closed on Linux where the namespace cannot be made, and says where a local sandbox holds it", () => {
    const plan = resolveSandboxNetworkConfinement({ network: "egress", egressAllowlist: ["api.example.com"], platform: "linux", probeEgressNamespace: () => ({ ok: false, reason: "uid map denied" }) });
    expect(plan.enforcement).toBe("refused");
    expect(plan.fix).toMatch(/a remote sandbox with an egressAllowlist, or opt in to full network with network: "full"; a local sandbox holds "egress" on macOS, and on Linux where unprivileged user namespaces are allowed$/u);
  });

  it("has no fix where the setting holds or is unrestricted", () => {
    expect(resolveSandboxNetworkConfinement({ network: "none", platform: "darwin", hasExecutable: () => true }).fix).toBeUndefined();
    expect(resolveSandboxNetworkConfinement({ network: "full", platform: "win32" }).fix).toBeUndefined();
  });

  it("puts the fix in the refusal and in describeConfinement().network, and the command never runs", async () => {
    const sandbox = await builtOn("win32", { network: "none" });
    const error = await sandbox.run({ command: process.execPath, args: ["-e", "require('fs').writeFileSync('ran', '')"] }).then(() => undefined, (caught: Error) => caught);
    expect(error?.message).toBe(
      "Sandbox network 'none' cannot be enforced for a local command on this host, so the command was refused: no network confinement mechanism " +
        'on platform "win32" (macOS seatbelt and Linux network namespaces only). Fix: use a docker sandbox with network: "none" (install Docker if it ' +
        'is missing), or opt in to full network with network: "full".'
    );
    expect(sandbox.describeConfinement().network).toMatchObject({ enforcement: "refused", fix: expect.stringContaining("install Docker") });
    await expect(sandbox.readFile("ran")).rejects.toThrow();
  });
});

describe("on Linux with restricted user namespaces, the fix names the docker or remote route first and the sysctl as the host-wide alternative", () => {
  const restriction = { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" };

  it("none: the docker route, then the host-wide sysctl, then the opt-in", () => {
    expect(sandboxNetworkFix({ requested: "none", platform: "linux", restriction, dockerUsable: true })).toBe(
      'use a docker sandbox with network: "none" (Docker answers on this host), ' +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
        'or opt in to full network with network: "full"'
    );
    const plan = resolveSandboxNetworkConfinement({ network: "none", platform: "linux", probeNamespace: () => UBUNTU_DEFAULT });
    expect(plan.fix).toMatch(/^use a docker sandbox with network: "none" \(install Docker if it is missing\), or allow unprivileged user namespaces host-wide with sudo sysctl -w /u);
  });

  it("egress: the remote route, then the host-wide sysctl, then no network, then the opt-in, and where a local sandbox holds egress", () => {
    const fix =
      "use a remote sandbox with an egressAllowlist, " +
      "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
      'or use network: "none" or a docker sandbox with network: "none" for no network, ' +
      'or opt in to full network with network: "full"; a local sandbox holds "egress" on macOS, and on Linux where unprivileged user namespaces are allowed';
    expect(sandboxNetworkFix({ requested: "egress", platform: "linux", restriction })).toBe(fix);
    const plan = resolveSandboxNetworkConfinement({
      network: "egress", egressAllowlist: ["api.example.com"], platform: "linux",
      probeEgressNamespace: () => ({ ok: false, reason: "uid map denied", restriction })
    } as never);
    expect(plan.fix).toBe(fix);
  });
});

describe("describeSandboxNetworkNoneHost answers before the first command", () => {
  it("docker present: a local sandbox cannot hold none here, Docker can", () => {
    const report = describeSandboxNetworkNoneHost(ubuntu(DOCKER_PRESENT));
    expect(report).toMatchObject({
      protocol: "omega-sandbox-network-none-host/v1",
      enforceable: false,
      mechanism: "none",
      backend: "docker",
      shortReason: "kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces",
      docker: DOCKER_PRESENT
    });
    expect(report.summary).toBe(
      'network "none": a local sandbox cannot enforce it on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user ' +
        'namespaces) and refuses every shell command; Docker 29.2.1 answers here, and a docker sandbox with network "none" enforces it'
    );
    expect(report.fix).toContain('use a docker sandbox with network: "none" (Docker answers on this host)');
  });

  it("docker absent: shell commands will be refused, and the fix says what to change", () => {
    const report = describeSandboxNetworkNoneHost(ubuntu(DOCKER_ABSENT));
    expect(report).toMatchObject({ enforceable: false, backend: "refused", docker: DOCKER_ABSENT });
    expect(report.fix).toBe(
      'install Docker and use a docker sandbox with network: "none", ' +
        'or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, ' +
        'or opt in to full network with network: "full"'
    );
    expect(report.summary).toBe(
      'network "none": a local sandbox cannot enforce it on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user ' +
        `namespaces), so its shell commands will be refused. Fix: ${report.fix}`
    );
    expect(report.summary).not.toContain("\n");
  });

  it("docker installed but its daemon silent: the fix says to start Docker, not to install it", () => {
    const report = describeSandboxNetworkNoneHost(ubuntu({ usable: false, reason: "docker version did not answer: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" }));
    expect(report.backend).toBe("refused");
    expect(report.fix).toBe(
      'start Docker (docker version did not answer) and use a docker sandbox with network: "none", ' +
        'or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, ' +
        'or opt in to full network with network: "full"'
    );
  });

  it("takes a surface's own words for the Docker switch and the opt-in", () => {
    const report = describeSandboxNetworkNoneHost({ ...ubuntu(DOCKER_ABSENT), dockerSwitch: "re-run the tool", fullOptIn: "pass --full" });
    expect(report.fix).toBe("install Docker and re-run the tool, or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, or pass --full");
  });

  it("enforceable: says so, and never asks Docker", () => {
    const noDockerCall = () => {
      throw new Error("Docker was asked on a host that holds none");
    };
    expect(describeSandboxNetworkNoneHost({ platform: "darwin", hasExecutable: () => true, probeDocker: noDockerCall })).toEqual({
      protocol: "omega-sandbox-network-none-host/v1",
      enforceable: true,
      mechanism: "macos-seatbelt",
      backend: "local",
      summary: 'network "none": a local sandbox enforces it on this host (macos-seatbelt)'
    });
    const linux = describeSandboxNetworkNoneHost({
      platform: "linux",
      probeNamespace: () => ({ ok: true, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] }),
      probeDocker: noDockerCall
    });
    expect(linux).toMatchObject({ enforceable: true, mechanism: "linux-network-namespace", backend: "local" });
  });

  it("Windows with Docker: docker; without: refused, with no sysctl in the fix", () => {
    expect(describeSandboxNetworkNoneHost({ platform: "win32", probeDocker: () => DOCKER_PRESENT })).toMatchObject({ backend: "docker", shortReason: "no network confinement mechanism on Windows" });
    const refused = describeSandboxNetworkNoneHost({ platform: "win32", probeDocker: () => DOCKER_ABSENT });
    expect(refused.backend).toBe("refused");
    expect(refused.fix).toBe('install Docker and use a docker sandbox with network: "none", or opt in to full network with network: "full"');
  });
});

describe("sandboxPolicyForNetworkNoneHost moves a local none to Docker, and nothing else", () => {
  const scaffold: SandboxPolicy = {
    mode: "local", root: ".omega/workspace", network: "none", timeoutMs: 60000, inheritEnv: false,
    secretEnv: ["TOOL_TOKEN"], commandAllowlist: ["node", "python3"]
  };

  it("docker present: the same root, timeout, environment and commands, Docker's network none", () => {
    const docker = sandboxPolicyForNetworkNoneHost(scaffold, describeSandboxNetworkNoneHost(ubuntu(DOCKER_PRESENT)));
    expect(docker).toEqual({
      mode: "docker", image: SANDBOX_NETWORK_NONE_DOCKER_IMAGE, root: ".omega/workspace", network: "none", timeoutMs: 60000,
      inheritEnv: false, secretEnv: ["TOOL_TOKEN"], commandAllowlist: ["node", "python3"]
    });
    expect(SANDBOX_NETWORK_NONE_DOCKER_IMAGE).toBe("node:22-bookworm");
    expect(validateAgentSpec({ id: "a", name: "a", instructions: "x", model: "echo", sandbox: docker }).ok).toBe(true);
    // Supply the executable only to the constructor fixture, not the asserted host-adapted policy.
    const runtimePolicy: DockerSandboxPolicy = { ...(docker as DockerSandboxPolicy), dockerExecutable: process.execPath };
    expect(createSandbox(runtimePolicy).mode).toBe("docker");
  });

  it("a local none without a root: the docker policy mounts the current directory, as the local one ran there", () => {
    const { root: _root, ...rootless } = scaffold;
    const docker = sandboxPolicyForNetworkNoneHost(rootless, describeSandboxNetworkNoneHost(ubuntu(DOCKER_PRESENT)));
    expect(docker).toMatchObject({ mode: "docker", root: ".", network: "none" });
    // Supply the executable only to the constructor fixture, not the asserted host-adapted policy.
    const runtimePolicy: DockerSandboxPolicy = { ...(docker as DockerSandboxPolicy), dockerExecutable: process.execPath };
    expect(createSandbox(runtimePolicy).mode).toBe("docker");
  });

  it("docker absent, an enforceable host, or a policy that is not a local none: unchanged, never full network", () => {
    expect(sandboxPolicyForNetworkNoneHost(scaffold, describeSandboxNetworkNoneHost(ubuntu(DOCKER_ABSENT)))).toBe(scaffold);
    expect(sandboxPolicyForNetworkNoneHost(scaffold, describeSandboxNetworkNoneHost({ platform: "darwin", hasExecutable: () => true }))).toBe(scaffold);
    const present = describeSandboxNetworkNoneHost(ubuntu(DOCKER_PRESENT));
    const optedIn: SandboxPolicy = { ...scaffold, network: "full" };
    expect(sandboxPolicyForNetworkNoneHost(optedIn, present)).toBe(optedIn);
    const egress: SandboxPolicy = { mode: "local", network: "egress", egressAllowlist: ["api.example.com"] };
    expect(sandboxPolicyForNetworkNoneHost(egress, present)).toBe(egress);
  });
});

describe("the explicit opt-in to full network", () => {
  it("runs commands on a host with no mechanism, and says the network is not restricted", async () => {
    const sandbox = await builtOn("win32", { network: "full" });
    const result = await sandbox.run({ command: process.execPath, args: ["-e", "process.stdout.write('ran')"] });
    expect(result).toMatchObject({ exitCode: 0, stdout: "ran" });
    expect(sandbox.describeConfinement().network).toMatchObject({ requested: "full", enforcement: "unrestricted", summary: "network: full (not restricted)" });
    expect(sandbox.describeConfinement().network?.fix).toBeUndefined();
  });
});

describe.runIf(process.platform !== "win32")("probeSandboxDocker asks the docker on PATH once", () => {
  async function fakeDocker(script: string): Promise<string> {
    const bin = await scratch("omega-149-docker-");
    await writeFile(path.join(bin, "docker"), `#!/bin/sh\n${script}\n`);
    await chmod(path.join(bin, "docker"), 0o755);
    return bin;
  }

  async function withPath<T>(value: string, run: () => T): Promise<T> {
    const previous = process.env["PATH"];
    process.env["PATH"] = value;
    try {
      resetSandboxDockerProbeForTests();
      return run();
    } finally {
      process.env["PATH"] = previous;
    }
  }

  it("usable with the server's version; unusable with what docker said; absent without one", async () => {
    const answering = await fakeDocker('[ "$1 $2 $3" = "version --format {{.Server.Version}}" ] && echo 29.2.1 && exit 0; exit 3');
    expect(await withPath(answering, () => probeSandboxDocker())).toEqual({ usable: true, serverVersion: "29.2.1" });
    const daemonDown = await fakeDocker("echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' >&2; exit 1");
    expect(await withPath(daemonDown, () => probeSandboxDocker())).toEqual({
      usable: false,
      reason: "docker version did not answer: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
    });
    expect(await withPath(await scratch("omega-149-empty-"), () => probeSandboxDocker())).toEqual({ usable: false, reason: "no docker executable on PATH" });
  });

  it("remembers the answer for the process until reset", async () => {
    const answering = await fakeDocker("echo 1.0.0");
    const first = await withPath(answering, () => probeSandboxDocker());
    const previous = process.env["PATH"];
    process.env["PATH"] = await scratch("omega-149-empty-");
    try {
      expect(probeSandboxDocker()).toBe(first);
    } finally {
      process.env["PATH"] = previous;
    }
  });
});
