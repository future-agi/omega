import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  LocalSandbox,
  createSandbox,
  validateAgentSpec,
  type SandboxDockerProbe,
  type SandboxNetworkNoneHostInput,
  type SandboxPolicy
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initCommand, type InitCommandResult } from "./init-command.js";

// Lead ruling 149 (R1-core-sandbox-b), first run on a host with no mechanism for a local network "none": at
// 841c5bb42 `omega init` wrote the default project's local sandbox with network "none" on every host, so on
// Ubuntu 24.04's default and Windows its every shell command was refused, and
// `omega init` said "Sandbox: local (host-local; ...)" as if it would work. Now it asks the host first: Docker
// holds "none" where it answers, and otherwise the one Sandbox: line says the commands will be refused and
// names the fix. The host is simulated through the confinement probe's seam and a Docker seam (io.sandboxNetworkHost).

const RESTRICTED_PROBE = () => ({
  ok: false as const,
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const ubuntu = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "linux", probeNamespace: RESTRICTED_PROBE, probeDocker: () => docker });

const created: string[] = [];
afterEach(async () => {
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function project(): Promise<string> {
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-init-149-"));
  created.push(tmp);
  return path.join(tmp, "desk");
}

async function init(args: readonly string[], host: SandboxNetworkNoneHostInput): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await initCommand(args, {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: (chunk: string) => void (stderr += chunk) },
    sandboxNetworkHost: host,
    pnpmVersion: () => "10.12.1"
  });
  return { code, stdout, stderr };
}

async function specSandbox(target: string): Promise<{ sandbox: SandboxPolicy; spec: Record<string, unknown> }> {
  const spec = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8")) as Record<string, unknown> & { sandbox: SandboxPolicy };
  return { sandbox: spec.sandbox, spec };
}

const sandboxLines = (stdout: string) => stdout.split("\n").filter((line) => line.startsWith("Sandbox:"));
// Where the host refuses the local sandbox's commands, init prints one short line (init-sandbox-note.test.ts); the full
// line with its reason and fix is in the generated README's Sandbox section (and in --json's sandbox.line).
const readmeOf = (target: string): Promise<string> => readFile(path.join(target, "README.md"), "utf8");

describe("omega init on a host where a local sandbox cannot hold network none", () => {
  it("docker present: writes a docker sandbox with network none, its root, and says so in one line", async () => {
    const target = await project();
    const run = await init([target], ubuntu(DOCKER_PRESENT));
    expect(run.code).toBe(0);
    expect(sandboxLines(run.stdout)).toEqual([
      'Sandbox: docker (node:22-bookworm), network none: a local sandbox cannot enforce network "none" on this host ' +
        "(kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces), and Docker 29.2.1 can enforce it"
    ]);
    expect(run.stdout).toContain(`Next:\n  cd '${target.replace(/'/g, "'\\''")}'\n  docker pull node:22-bookworm\n`);
    const { sandbox, spec } = await specSandbox(target);
    expect(sandbox).toMatchObject({ mode: "docker", image: "node:22-bookworm", root: ".omega/workspace", network: "none", inheritEnv: false, commandAllowlist: ["node", "python3"] });
    expect(validateAgentSpec(spec).ok).toBe(true);
    expect((spec.metadata as { omegaInit: { sandboxMode: string; sandboxNote?: string } }).omegaInit).toMatchObject({
      sandboxMode: "local",
      sandboxNote: sandboxLines(run.stdout)[0]
    });
    // Docker would create a missing bind-mount source owned by root; the scaffold's is the caller's, owner-only.
    const root = await stat(path.join(target, ".omega/workspace"));
    expect(root.isDirectory()).toBe(true);
    expect(root.mode & 0o777).toBe(0o700);
    expect(createSandbox(sandbox).mode).toBe("docker");
  });

  it("docker present, --json: the receipt carries the sandbox, its line and the host's answer", async () => {
    const target = await project();
    const run = await init([target, "--json"], ubuntu(DOCKER_PRESENT));
    const result = JSON.parse(run.stdout) as InitCommandResult;
    expect(result.sandbox).toMatchObject({ mode: "docker", network: "none", networkNoneHost: { enforceable: false, backend: "docker", docker: DOCKER_PRESENT } });
    expect(result.sandbox.line).toMatch(/^Sandbox: docker \(node:22-bookworm\), network none: /u);
    // After cd, pull before the package scripts so the first sandbox command does not spend its start budget pulling.
    expect(result.commands.slice(0, 2)).toEqual([`cd '${target.replace(/'/g, "'\\''")}'`, "docker pull node:22-bookworm"]);
    expect(await readFile(path.join(target, "README.md"), "utf8")).toContain("```bash\ndocker pull node:22-bookworm\n");
  });

  it("the personal-agent template (--sandbox auto, a personal brief) moves to Docker the same way", async () => {
    const target = await project();
    const run = await init([target, "--sandbox", "auto", "--brief", "A personal assistant for my calendar, email and reminders"], ubuntu(DOCKER_PRESENT));
    expect(run.code).toBe(0);
    const { sandbox } = await specSandbox(target);
    expect(sandbox).toMatchObject({ mode: "docker", image: "node:22-bookworm", root: ".omega/workspaces/personal", network: "none" });
    expect(sandboxLines(run.stdout)).toHaveLength(1);
    expect((await stat(path.join(target, ".omega/workspaces/personal"))).mode & 0o777).toBe(0o700);
  });

  it("docker absent: keeps the local none sandbox, never full network, and the README keeps the one-line fix", async () => {
    const target = await project();
    const run = await init([target], ubuntu(DOCKER_ABSENT));
    expect(run.code).toBe(0);
    expect(sandboxLines(await readmeOf(target))).toEqual([
      "Sandbox: local, network none cannot be enforced on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged " +
        "user namespaces), so its shell commands will be refused. Fix: install Docker and re-run omega init (without --sandbox local), " +
        "which then writes a docker sandbox, " +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
        'or opt in to full network by setting "network": "full" in omega.agent.json'
    ]);
    const { sandbox, spec } = await specSandbox(target);
    expect(sandbox).toMatchObject({ mode: "local", root: ".omega/workspace", network: "none" });
    expect((spec.metadata as { omegaInit: Record<string, unknown> }).omegaInit.sandboxNote).toBeUndefined();
    expect(run.stdout).not.toContain("docker pull");
  });

  it("docker installed but not answering: keeps the local sandbox, and the fix says to start Docker", async () => {
    const target = await project();
    await init([target], ubuntu({ usable: false, reason: "docker version did not answer: failed to connect to the docker API at unix:///var/run/docker.sock" }));
    expect(sandboxLines(await readmeOf(target))).toEqual([
      expect.stringContaining("Fix: start Docker (docker version did not answer) and re-run omega init (without --sandbox local), which then writes a docker sandbox, " +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, or opt in")
    ]);
    expect((await specSandbox(target)).sandbox).toMatchObject({ mode: "local", network: "none" });
  });

  it("Windows without Docker: the fix names Docker and the opt-in, no sysctl", async () => {
    const target = await project();
    await init([target], { platform: "win32", probeDocker: () => DOCKER_ABSENT });
    expect(sandboxLines(await readmeOf(target))).toEqual([
      "Sandbox: local, network none cannot be enforced on this host (no network confinement mechanism on Windows), so its shell commands " +
        "will be refused. Fix: install Docker and re-run omega init (without --sandbox local), which then writes a docker sandbox, or opt in " +
        'to full network by setting "network": "full" in omega.agent.json'
    ]);
  });

  it("an explicit --sandbox local is kept where Docker answers, and the line says how to get Docker", async () => {
    const target = await project();
    await init([target, "--sandbox", "local"], ubuntu(DOCKER_PRESENT));
    const { sandbox } = await specSandbox(target);
    expect(sandbox).toMatchObject({ mode: "local", network: "none" });
    expect(sandboxLines(await readmeOf(target))).toEqual([
      expect.stringContaining("so its shell commands will be refused. Fix: re-run omega init (without --sandbox local), which then writes a docker sandbox (Docker answers on this host), " +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, or opt in")
    ]);
  });

  it("the explicit opt-in: the spec's network set to full runs commands where none was refused", async () => {
    const target = await project();
    await init([target], ubuntu(DOCKER_ABSENT));
    const { sandbox, spec } = await specSandbox(target);
    const root = path.join(target, sandbox.root ?? ".");
    await mkdir(root, { recursive: true }); // the local scaffold's root is created by its first user here (L05-F02 is lane R1-cli-B's)
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    // The local plan is resolved when the sandbox is built, so these are built while the process reports a host with no mechanism.
    Object.defineProperty(process, "platform", { ...real, value: "win32" });
    let refused: LocalSandbox;
    let optedIn: LocalSandbox;
    try {
      refused = new LocalSandbox({ ...sandbox, mode: "local", root });
      optedIn = new LocalSandbox({ ...sandbox, mode: "local", root, network: "full" });
    } finally {
      Object.defineProperty(process, "platform", real);
    }
    const command = { command: process.execPath, args: ["-e", "process.stdout.write('ran')"] };
    // The scaffold allowlists "node", and an absolute program passes the allowlist only from a directory on the
    // host PATH. This case is about the network, so it states that precondition instead of assuming the host's
    // PATH names Node's own directory (a PATH that reaches node through a symlinked directory does not).
    vi.stubEnv("PATH", [path.dirname(process.execPath), process.env["PATH"] ?? ""].join(path.delimiter));
    try {
      await expect(refused.run(command)).rejects.toThrow(/so the command was refused: .*\. Fix: /u);
      await expect(optedIn.run(command)).resolves.toMatchObject({ exitCode: 0, stdout: "ran" });
    } finally {
      vi.unstubAllEnvs();
    }
    await Promise.all([refused.dispose(), optedIn.dispose()]);
    await writeFile(path.join(target, "omega.agent.json"), JSON.stringify({ ...spec, sandbox: { ...sandbox, network: "full" } }));
    expect(validateAgentSpec(JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8"))).ok).toBe(true);
  });
});

describe("omega init where a local sandbox holds network none", () => {
  it("writes the local sandbox and the line it always printed, and never asks Docker", async () => {
    const target = await project();
    const run = await init([target], {
      platform: "linux",
      probeNamespace: () => ({ ok: true, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] }),
      probeDocker: () => {
        throw new Error("Docker was asked on a host that holds none");
      }
    });
    expect(run.code).toBe(0);
    expect(sandboxLines(run.stdout)).toEqual(["Sandbox: local (host-local; use --sandbox auto or --sandbox docker for containerized tool work)"]);
    expect((await specSandbox(target)).sandbox).toMatchObject({ mode: "local", network: "none" });
  });

  it("asks nothing for a sandbox that is not a local none", async () => {
    const target = await project();
    const never = () => {
      throw new Error("the host was asked for a docker scaffold");
    };
    const run = await init([target, "--sandbox", "docker"], { platform: "linux", probeNamespace: never, probeDocker: never });
    expect(run.code).toBe(0);
    expect(sandboxLines(run.stdout)).toEqual(["Sandbox: docker"]);
  });
});
