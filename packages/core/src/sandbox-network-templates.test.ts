import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  SANDBOX_NETWORK_NONE_DOCKER_IMAGE,
  compileAgentBlueprint,
  createAgentBuilderFirstRunProof,
  createAgentBuilderPlanFromBrief,
  createAgentSpecFromBuilderTemplate,
  createAgentWorkflowFromSpec,
  createPersonalAgentKit,
  createSandbox,
  describeDesktopControlHost,
  describeSandboxNetworkNoneHost,
  getAgentBuilderTemplate,
  resetSandboxDockerProbeForTests,
  type AgentSpec,
  type DockerSandboxPolicy,
  type SandboxDockerProbe,
  type SandboxNetworkNamespaceProbe,
  type SandboxNetworkNoneHostReport,
  type SandboxPolicy
} from "./index.js";

// Lead ruling 201 (a) and (d), R1-core-sandbox-c. At 11b81048a the library templates, createPersonalAgentKit()
// and createAgentSpecFromBuilderTemplate("personal-operator"), returned a local sandbox with network "none" on
// every host, so on a host that cannot hold it (Ubuntu 24.04's default, Windows) every shell command was
// refused even where Docker could hold "none"; and the first-run proof's sandbox-posture item said "ready" for
// that sandbox. Now the templates reuse omega init's host check (describeSandboxNetworkNoneHost /
// sandboxPolicyForNetworkNoneHost), and the posture says the sandbox is refused, with the reason and the fix.
// Hosts are simulated through the probe seams (platform, probeNamespace, probeDocker), or, for the default path
// that asks this host, by reporting win32 (no local mechanism) with a fake docker first on PATH.

const UBUNTU_DEFAULT: SandboxNetworkNamespaceProbe = {
  ok: false,
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
};
const HOLDS: SandboxNetworkNamespaceProbe = { ok: true, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] };
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const noDockerCall = (): SandboxDockerProbe => {
  throw new Error("Docker was asked on a host that holds none");
};

const refusingWithDocker = (): SandboxNetworkNoneHostReport =>
  describeSandboxNetworkNoneHost({ platform: "linux", probeNamespace: () => UBUNTU_DEFAULT, probeDocker: () => DOCKER_PRESENT });
const refusingWithoutDocker = (): SandboxNetworkNoneHostReport =>
  describeSandboxNetworkNoneHost({ platform: "linux", probeNamespace: () => UBUNTU_DEFAULT, probeDocker: () => DOCKER_ABSENT });
const holding = (): SandboxNetworkNoneHostReport =>
  describeSandboxNetworkNoneHost({ platform: "linux", probeNamespace: () => HOLDS, probeDocker: noDockerCall });

const TEMPLATE_LOCAL: SandboxPolicy = {
  mode: "local",
  root: ".omega/workspaces/personal-operator",
  network: "none",
  timeoutMs: 60000,
  inheritEnv: false,
  commandAllowlist: ["node", "python3", "git", "rg"]
};
const KIT_LOCAL: SandboxPolicy = { mode: "local", root: ".omega/workspaces/personal_operator", network: "none", timeoutMs: 60000 };

const created: string[] = [];
afterEach(async () => {
  resetSandboxDockerProbeForTests();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function scratch(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  created.push(directory);
  return directory;
}

async function fakeDocker(info: string): Promise<string> {
  const bin = await scratch("omega-201-docker-");
  await writeFile(
    path.join(bin, "docker"),
    `#!/bin/sh\ncase "$1" in\n  version) echo 29.2.1 ;;\n  info) echo '${info}' ;;\n  *) exit 3 ;;\nesac\n`
  );
  await chmod(path.join(bin, "docker"), 0o755);
  return bin;
}

/**
 * Runs `run` while this process reports win32, where a local sandbox has no mechanism for "none", with `bin` as the
 * whole PATH (a fake docker, or an empty directory for none): the default path of a template asks this host.
 */
async function onSimulatedWindows<T>(bin: string, run: () => T): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const previousPath = process.env["PATH"];
  resetSandboxDockerProbeForTests();
  process.env["PATH"] = bin;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", platform);
    process.env["PATH"] = previousPath;
    resetSandboxDockerProbeForTests();
  }
}

/** A LocalSandbox built while the process reports win32, so it resolves the refused plan a Windows host gets. */
async function localSandboxOnWindows(policy: SandboxPolicy): Promise<LocalSandbox> {
  const root = await scratch("omega-201-root-");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    return new LocalSandbox({ ...policy, mode: "local", root });
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
}

describe('createAgentSpecFromBuilderTemplate("personal-operator") reuses omega init\'s host check', () => {
  it("a refusing host with Docker: a docker sandbox with network none, the same root, environment and commands", () => {
    const spec = createAgentSpecFromBuilderTemplate("personal-operator", { networkNoneHost: refusingWithDocker() });
    expect(spec.sandbox).toEqual({
      mode: "docker",
      image: SANDBOX_NETWORK_NONE_DOCKER_IMAGE,
      root: ".omega/workspaces/personal-operator",
      network: "none",
      timeoutMs: 60000,
      inheritEnv: false,
      commandAllowlist: ["node", "python3", "git", "rg"]
    });
    // The simulated host report does not install a CLI; leave the asserted template policy untouched.
    const runtimePolicy: DockerSandboxPolicy = { ...(spec.sandbox as DockerSandboxPolicy), dockerExecutable: process.execPath };
    expect(createSandbox(runtimePolicy).mode).toBe("docker");
    // The declaration itself is unchanged: getAgentBuilderTemplate returns what the template declares.
    expect(getAgentBuilderTemplate("personal-operator")?.agent.sandbox).toEqual(TEMPLATE_LOCAL);
  });

  it("a refusing host without Docker: the local sandbox, whose command is refused with the one-line fix, never full network", async () => {
    const spec = createAgentSpecFromBuilderTemplate("personal-operator", { networkNoneHost: refusingWithoutDocker() });
    expect(spec.sandbox).toEqual(TEMPLATE_LOCAL);
    const sandbox = await localSandboxOnWindows(spec.sandbox!);
    await expect(sandbox.run({ command: process.execPath, args: ["-e", "process.stdout.write('ran')"] })).rejects.toThrow(
      'Fix: use a docker sandbox with network: "none" (install Docker if it is missing), or opt in to full network with network: "full".'
    );
    expect(sandbox.describeConfinement().network).toMatchObject({ requested: "none", enforcement: "refused" });
    await sandbox.dispose();
  });

  it("a host that holds none: unchanged, and Docker is never asked", () => {
    expect(createAgentSpecFromBuilderTemplate("personal-operator", { networkNoneHost: holding() }).sandbox).toEqual(TEMPLATE_LOCAL);
  });

  it("a template whose sandbox is not a local none is never adapted, whatever the host", () => {
    const engineer = createAgentSpecFromBuilderTemplate("sandboxed-engineer", { networkNoneHost: refusingWithDocker() });
    expect(engineer.sandbox).toEqual(getAgentBuilderTemplate("sandboxed-engineer")?.agent.sandbox);
  });
});

describe("createPersonalAgentKit reuses omega init's host check", () => {
  it("a refusing host with Docker: the agent, its blueprint and workflow get a docker sandbox with network none at the workspace", () => {
    const kit = createPersonalAgentKit({ networkNoneHost: refusingWithDocker() });
    expect(kit.agent.sandbox).toEqual({ mode: "docker", image: SANDBOX_NETWORK_NONE_DOCKER_IMAGE, root: kit.workspace.root, network: "none", timeoutMs: 60000 });
    expect(kit.workspace.root).toBe(".omega/workspaces/personal_operator");
    expect(compileAgentBlueprint(kit.blueprint).agent?.sandbox).toMatchObject({ mode: "docker", image: SANDBOX_NETWORK_NONE_DOCKER_IMAGE, network: "none" });
  });

  it("a refusing host without Docker: the local sandbox, refused with the fix; never full network", () => {
    const kit = createPersonalAgentKit({ networkNoneHost: refusingWithoutDocker() });
    expect(kit.agent.sandbox).toEqual(KIT_LOCAL);
  });

  it("a host that holds none: unchanged", () => {
    // A holding host report carries no Docker answer, so the kit's Desktop Control status asks this host's Docker.
    // Supply that status from the probe seam; the asserted sandbox comes only from the network host report.
    const desktopControlHost = describeDesktopControlHost({ probeDocker: () => DOCKER_ABSENT });
    expect(createPersonalAgentKit({ networkNoneHost: holding(), desktopControlHost }).agent.sandbox).toEqual(KIT_LOCAL);
  });
});

describe.runIf(process.platform !== "win32")("unset, the templates ask this host (simulated: win32 with a fake docker on PATH)", () => {
  it("docker answers: both templates get the docker sandbox", async () => {
    const bin = await fakeDocker('["name=apparmor","name=seccomp,profile=builtin","name=cgroupns"]');
    const [kit, spec] = await onSimulatedWindows(bin, () => [createPersonalAgentKit(), createAgentSpecFromBuilderTemplate("personal-operator")] as const);
    expect(kit.agent.sandbox).toMatchObject({ mode: "docker", image: SANDBOX_NETWORK_NONE_DOCKER_IMAGE, network: "none" });
    expect(spec.sandbox).toMatchObject({ mode: "docker", image: SANDBOX_NETWORK_NONE_DOCKER_IMAGE, network: "none" });
  });

  it("no docker on PATH: both keep the local sandbox", async () => {
    const empty = await scratch("omega-201-empty-");
    const [kit, spec] = await onSimulatedWindows(empty, () => [createPersonalAgentKit(), createAgentSpecFromBuilderTemplate("personal-operator")] as const);
    expect(kit.agent.sandbox).toEqual(KIT_LOCAL);
    expect(spec.sandbox).toEqual(TEMPLATE_LOCAL);
  });

  it("a userns-remap daemon: both keep the local sandbox", async () => {
    const bin = await fakeDocker('["name=apparmor","name=seccomp,profile=builtin","name=userns","name=cgroupns"]');
    const [kit, spec] = await onSimulatedWindows(bin, () => [createPersonalAgentKit(), createAgentSpecFromBuilderTemplate("personal-operator")] as const);
    expect(kit.agent.sandbox).toEqual(KIT_LOCAL);
    expect(spec.sandbox).toEqual(TEMPLATE_LOCAL);
  });
});

describe("the first-run proof's sandbox-posture says refused on a refusing host, never ready", () => {
  const localAgent: AgentSpec = { id: "desk", name: "Desk", instructions: "x", model: "echo", tools: ["file_read"], sandbox: { mode: "local", root: ".omega/workspace", network: "none", timeoutMs: 60000 } };
  const posture = (proof: ReturnType<typeof createAgentBuilderFirstRunProof>) => proof.items.find((item) => item.id === "sandbox-posture")!;
  const connect = (proof: ReturnType<typeof createAgentBuilderFirstRunProof>) => proof.lifecycle?.find((stage) => stage.id === "connect");

  it("without Docker: blocked, the detail says refused with the reason, next is the fix", () => {
    const host = refusingWithoutDocker();
    const proof = createAgentBuilderFirstRunProof(localAgent, createAgentWorkflowFromSpec(localAgent), { networkNoneHost: host });
    expect(posture(proof)).toMatchObject({
      status: "blocked",
      detail: 'local workspace; network "none" refused on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces): its shell commands will be refused; 60000ms cap',
      evidence: host.reason,
      next: `Fix: ${host.fix}.`
    });
    expect(connect(proof)?.status).not.toBe("ready");
  });

  it("with Docker but the sandbox kept local: still refused, and the fix names Docker", () => {
    const host = refusingWithDocker();
    const proof = createAgentBuilderFirstRunProof(localAgent, createAgentWorkflowFromSpec(localAgent), { networkNoneHost: host });
    expect(posture(proof).status).toBe("blocked");
    expect(posture(proof).next).toContain("(Docker answers on this host)");
  });

  it("a host that holds none, or the docker sandbox: ready, as before", () => {
    const held = createAgentBuilderFirstRunProof(localAgent, createAgentWorkflowFromSpec(localAgent), { networkNoneHost: holding() });
    expect(posture(held)).toMatchObject({ status: "ready", detail: "local workspace; none network; 60000ms cap" });
    const docker = { ...localAgent, sandbox: { mode: "docker" as const, image: SANDBOX_NETWORK_NONE_DOCKER_IMAGE, root: ".omega/workspace", network: "none" as const } };
    const viaDocker = createAgentBuilderFirstRunProof(docker, createAgentWorkflowFromSpec(docker), { networkNoneHost: refusingWithDocker() });
    expect(posture(viaDocker)).toMatchObject({ status: "ready", evidence: SANDBOX_NETWORK_NONE_DOCKER_IMAGE });
  });

  it.runIf(process.platform !== "win32")("unset, a personal brief's plan asks this host: refused on a simulated Windows host without Docker", async () => {
    const empty = await scratch("omega-201-empty-");
    const plan = await onSimulatedWindows(empty, () => createAgentBuilderPlanFromBrief("A personal assistant for my calendar, email and reminders"));
    expect(plan.agent.sandbox).toMatchObject({ mode: "local", network: "none" });
    expect(posture(plan.firstRun)).toMatchObject({ status: "blocked" });
    expect(posture(plan.firstRun).detail).toContain('network "none" refused on this host (no network confinement mechanism on Windows)');
    expect(posture(plan.firstRun).next).toBe('Fix: install Docker and use a docker sandbox with network: "none", or opt in to full network with network: "full".');
  });
});
