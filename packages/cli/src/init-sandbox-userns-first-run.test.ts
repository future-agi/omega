import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  resetSandboxDockerProbeForTests,
  type AgentBuilderFirstRunProof,
  type SandboxDockerProbe,
  type SandboxNetworkNoneHostInput,
  type SandboxPolicy
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { initCommand } from "./init-command.js";

// Lead ruling 201 (b) and (d), R1-core-sandbox-c.
// (b) At 11b81048a `omega init` took any daemon that answered `docker version` as usable, so on a userns-remap
// daemon (the omega-exec cloud image runs one) it wrote a docker sandbox whose container cannot write its own
// owner-only root. Now the probe reads `docker info`'s SecurityOptions, and `name=userns` keeps the local sandbox
// with the reason and the fix. The daemon here is a fake `docker` first on PATH, asked by the real probe.
// (d) At 11b81048a `.omega/first-run.json`'s sandbox-posture item said "ready" for a local sandbox with network
// "none" on a host that refuses its every shell command, and "First-run checks: n of m ready" counted it ready.

const RESTRICTED_PROBE = () => ({
  ok: false as const,
  reason: "an unprivileged network namespace could not be created (`/usr/bin/unshare --user --map-current-user --net true`: unshare: write failed /proc/self/uid_map: Operation not permitted); this host sets kernel.apparmor_restrict_unprivileged_userns=1, which restricts unprivileged user namespaces",
  restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
});
const DOCKER_PRESENT: SandboxDockerProbe = { usable: true, serverVersion: "29.2.1" };
const DOCKER_ABSENT: SandboxDockerProbe = { usable: false, reason: "no docker executable on PATH" };
const ubuntu = (docker: SandboxDockerProbe): SandboxNetworkNoneHostInput => ({ platform: "linux", probeNamespace: RESTRICTED_PROBE, probeDocker: () => docker });
const REMAP_REASON = "this Docker daemon remaps user namespaces, so the container cannot write its owner-only root";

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

async function init(args: readonly string[], host: SandboxNetworkNoneHostInput): Promise<{ code: number; stdout: string }> {
  let stdout = "";
  const code = await initCommand(args, {
    stdout: { write: (chunk: string) => void (stdout += chunk) },
    stderr: { write: () => undefined },
    sandboxNetworkHost: host,
    // These tests do not pin the pnpm install note; a fixed matching version keeps them off this machine's pnpm.
    pnpmVersion: () => "10.12.1"
  } as Parameters<typeof initCommand>[1]);
  return { code, stdout };
}

async function scaffold(target: string): Promise<{ sandbox: SandboxPolicy; firstRun: AgentBuilderFirstRunProof }> {
  const spec = JSON.parse(await readFile(path.join(target, "omega.agent.json"), "utf8")) as { sandbox: SandboxPolicy };
  const firstRun = JSON.parse(await readFile(path.join(target, ".omega/first-run.json"), "utf8")) as AgentBuilderFirstRunProof;
  return { sandbox: spec.sandbox, firstRun };
}

const posture = (firstRun: AgentBuilderFirstRunProof) => firstRun.items.find((item) => item.id === "sandbox-posture")!;
const lineOf = (stdout: string, prefix: string) => stdout.split("\n").filter((line) => line.startsWith(prefix));
// Repair 2 wording: line 1 names the cause, line 2 why Docker can't run the commands instead, line 3 the --sandbox none
// re-run (no sudo or sysctl in stdout; that fix is the README's last resort), then the deploy-framed Checks line.
const LINE_A = "Sandbox: the agent's shell commands can't run here: this host blocks the user namespaces the local sandbox needs.";
const dockerWhy = (why: string): string => `  Docker can't run them instead (${why}), so init kept local. Studio and omega run work.`;
const noneRerun = (target: string): string =>
  `  omega init '${target.replace(/'/g, "'\\''")}' --sandbox none --force    runs the agent without shell commands; other fixes in README.md`;
const CHECKS_3_OF_5 = "Checks: 3 of 5 deploy checks ready (needed only before you deploy, not to try the agent). Details: omega first-run status";

describe.runIf(process.platform !== "win32")("omega init on a userns-remap Docker daemon", () => {
  it("keeps the local sandbox, says why Docker cannot hold it, and pulls no image", async () => {
    const bin = await scratch("omega-201-docker-");
    await writeFile(
      path.join(bin, "docker"),
      "#!/bin/sh\ncase \"$1\" in\n  version) echo 29.2.1 ;;\n  info) echo '[\"name=apparmor\",\"name=seccomp,profile=builtin\",\"name=userns\",\"name=cgroupns\"]' ;;\n  *) exit 3 ;;\nesac\n"
    );
    await chmod(path.join(bin, "docker"), 0o755);
    const target = path.join(await scratch("omega-init-201-"), "desk");
    const previous = process.env["PATH"];
    process.env["PATH"] = `${bin}${path.delimiter}${previous ?? ""}`;
    resetSandboxDockerProbeForTests();
    let run: { code: number; stdout: string };
    try {
      // No probeDocker seam: the real probe asks the fake docker on PATH.
      run = await init([target], { platform: "linux", probeNamespace: RESTRICTED_PROBE });
    } finally {
      process.env["PATH"] = previous;
    }
    expect(run.code).toBe(0);
    // init prints one short line here (init-sandbox-note.test.ts); the full line with its fix is the README's.
    expect(lineOf(await readFile(path.join(target, "README.md"), "utf8"), "Sandbox:")).toEqual([
      "Sandbox: local, network none cannot be enforced on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged " +
        `user namespaces), so its shell commands will be refused. Fix: turn off the Docker daemon's userns-remap (${REMAP_REASON}) and re-run omega init ` +
        "(without --sandbox local), which then writes a docker sandbox, " +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
        'or opt in to full network by setting "network": "full" in omega.agent.json'
    ]);
    const { sandbox, firstRun } = await scaffold(target);
    expect(sandbox).toMatchObject({ mode: "local", root: ".omega/workspace", network: "none" });
    expect(run.stdout).not.toContain("docker pull");
    // init prints the cause, why Docker can't take over (remap), and the --sandbox none re-run; the README's docker
    // bullet names the remap switch.
    expect(run.stdout).toContain(`\n${LINE_A}\n${dockerWhy("its userns-remap is on")}\n${noneRerun(target)}\n${CHECKS_3_OF_5}\n`);
    expect(run.stdout).not.toMatch(/sudo|sysctl -w/u);
    expect(await readFile(path.join(target, "README.md"), "utf8")).toContain(
      "- **docker**: this Docker daemon remaps user namespaces (`userns-remap`), so the container can't write its files. " +
        "Fix: turn off `userns-remap` in the Docker daemon (changes it for every container on this host), then re-run `omega init --force`.\n"
    );
    expect(posture(firstRun).status).toBe("blocked");
  });
});

describe(".omega/first-run.json's sandbox-posture on a refusing host", () => {
  it("without Docker: refused with the reason and the fix, never ready; First-run checks counts it not ready", async () => {
    const target = path.join(await scratch("omega-init-201-"), "desk");
    const run = await init([target], ubuntu(DOCKER_ABSENT));
    const { firstRun } = await scaffold(target);
    expect(posture(firstRun)).toMatchObject({
      status: "blocked",
      detail: 'local workspace; network "none" refused on this host (kernel.apparmor_restrict_unprivileged_userns=1 restricts unprivileged user namespaces): its shell commands will be refused; 60000ms cap',
      next: "Fix: install Docker and re-run omega init (without --sandbox local), which then writes a docker sandbox, " +
        "or allow unprivileged user namespaces host-wide with sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, " +
        'or opt in to full network by setting "network": "full" in omega.agent.json.'
    });
    expect(posture(firstRun).evidence).toContain("kernel.apparmor_restrict_unprivileged_userns=1");
    expect(run.stdout).toContain(`\n${LINE_A}\n${dockerWhy("not installed")}\n${noneRerun(target)}\n${CHECKS_3_OF_5}\n`);
    expect(run.stdout).not.toMatch(/sudo|sysctl -w/u);
    // Walk 2 S2: init's Checks line counts it not ready; what is blocked is named by omega first-run status.
    expect(lineOf(run.stdout, "Checks:")).toEqual([CHECKS_3_OF_5]);
  });

  it("an explicit --sandbox local where Docker answers: refused too, since the local sandbox's commands are", async () => {
    const target = path.join(await scratch("omega-init-201-"), "desk");
    const run = await init([target, "--sandbox", "local"], ubuntu(DOCKER_PRESENT));
    expect(posture((await scaffold(target)).firstRun).status).toBe("blocked");
    expect(lineOf(run.stdout, "Checks:")).toEqual([CHECKS_3_OF_5]);
    // Docker answers, so line 2 says init kept local as asked and line 3 is the re-run that switches it to Docker (no
    // --sandbox local in it).
    const lines = run.stdout.split("\n");
    expect(lines.indexOf(LINE_A)).toBeGreaterThan(-1);
    expect(lines[lines.indexOf(LINE_A) + 1]).toBe("  init kept local as you asked. Studio and omega run work.");
    expect(lines[lines.indexOf(LINE_A) + 2]).toBe(`  omega init '${target.replace(/'/g, "'\\''")}' --force    switches it to Docker (replaces the generated files)`);
  });

  it("the docker scaffold, or a host that holds none: ready, as before", async () => {
    const viaDocker = path.join(await scratch("omega-init-201-"), "desk");
    const dockerRun = await init([viaDocker], ubuntu(DOCKER_PRESENT));
    expect(posture((await scaffold(viaDocker)).firstRun)).toMatchObject({ status: "ready", evidence: "node:22-bookworm" });
    expect(lineOf(dockerRun.stdout, "Checks:")).toEqual(["Checks: 4 of 5 deploy checks ready (needed only before you deploy, not to try the agent). Details: omega first-run status"]);
    const held = path.join(await scratch("omega-init-201-"), "desk");
    await init([held], {
      platform: "linux",
      probeNamespace: () => ({ ok: true, executable: "/usr/bin/unshare", args: ["--user", "--map-current-user", "--net", "--"] }),
      probeDocker: () => {
        throw new Error("Docker was asked on a host that holds none");
      }
    });
    expect(posture((await scaffold(held)).firstRun)).toMatchObject({ status: "ready", detail: "local workspace; none network; 60000ms cap" });
  });
});
