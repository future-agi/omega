// Lead ruling 149 (1), R1-core-sandbox-b: the docker sandbox `omega init` writes where a local sandbox cannot hold
// network "none" must run its first command. At 841c5bb42 `docker create` was a 5-second resource command: on a real
// Ubuntu 24.04 VM the first command of a fresh project timed out, both when the image still had to be pulled (it
// was pulling node:22-bookworm when the CLI was killed) and right after `docker pull` (the first container of a
// freshly pulled image). `docker create` now has the rest of the command's start budget: its timeout, 60 seconds at
// most. No Docker daemon is needed: the Docker CLI is a stand-in file and LocalSandbox.run plays the daemon.
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DockerSandbox, LocalSandbox, type SandboxCommandResult, type SandboxRunCommand } from "./index.js";

const originalLocalSandboxRun = LocalSandbox.prototype.run;
const scratch: string[] = [];

afterEach(async () => {
  LocalSandbox.prototype.run = originalLocalSandboxRun;
  for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture(): Promise<{ root: string; docker: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-docker-create-budget-"));
  scratch.push(dir);
  const root = path.join(dir, "root");
  await mkdir(root);
  await mkdir(path.join(dir, "bin"));
  const docker = path.join(dir, "bin", "docker");
  await writeFile(docker, "#!/bin/sh\nexit 99\n", "utf8");
  await chmod(docker, 0o755);
  return { root, docker: await realpath(docker) };
}

/** Plays a daemon whose `docker create` fails at once, and records the timeout each Docker call was given. */
function recordDockerCalls(docker: string): { verb: string; timeoutMs: number | undefined }[] {
  const calls: { verb: string; timeoutMs: number | undefined }[] = [];
  LocalSandbox.prototype.run = async function (this: LocalSandbox, command: SandboxRunCommand): Promise<SandboxCommandResult> {
    if (command.command !== docker) return originalLocalSandboxRun.call(this, command);
    const args = command.args ?? [];
    calls.push({ verb: args[0] === "container" ? `container ${args[1]}` : args[0]!, timeoutMs: command.timeoutMs });
    if (args[0] === "create") {
      return { exitCode: 1, stdout: "", stderr: "fixture: the daemon refused the create", timedOut: false, timeoutMs: command.timeoutMs ?? 0 };
    }
    if (args[0] === "container" && args[1] === "inspect") {
      return { exitCode: 1, stdout: "", stderr: "Error: No such container: fixture", timedOut: false, timeoutMs: command.timeoutMs ?? 0 };
    }
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false, timeoutMs: command.timeoutMs ?? 0 };
  };
  return calls;
}

describe.skipIf(process.platform === "win32")("DockerSandbox gives docker create the command's start budget", () => {
  it("the omega init scaffold's 60-second command: docker create gets close to 60 s, not 5 s", async () => {
    const { root, docker } = await fixture();
    const calls = recordDockerCalls(docker);
    const sandbox = new DockerSandbox({ mode: "docker", image: "node:22-bookworm", root, network: "none", timeoutMs: 60_000, dockerExecutable: docker });
    const result = await sandbox.run({ command: "node", args: ["-e", "1"] });
    expect(result).toMatchObject({ exitCode: 1, stderr: "fixture: the daemon refused the create" });
    const create = calls.find((call) => call.verb === "create");
    expect(create?.timeoutMs).toBeGreaterThan(50_000);
    expect(create?.timeoutMs).toBeLessThanOrEqual(60_000);
    // Inspecting and removing stay 5-second resource commands.
    for (const call of calls.filter((entry) => entry.verb !== "create")) expect(call.timeoutMs).toBeLessThanOrEqual(5_000);
  });

  it("a shorter command timeout bounds docker create, and a longer one stops at 60 s", async () => {
    const { root, docker } = await fixture();
    const calls = recordDockerCalls(docker);
    const sandbox = new DockerSandbox({ mode: "docker", image: "node:22-bookworm", root, network: "none", dockerExecutable: docker });
    await sandbox.run({ command: "node", args: ["-e", "1"], timeoutMs: 20_000 });
    await sandbox.run({ command: "node", args: ["-e", "1"], timeoutMs: 300_000 });
    const creates = calls.filter((call) => call.verb === "create").map((call) => call.timeoutMs!);
    expect(creates).toHaveLength(2);
    expect(creates[0]).toBeGreaterThan(15_000);
    expect(creates[0]).toBeLessThanOrEqual(20_000);
    expect(creates[1]).toBeGreaterThan(50_000);
    expect(creates[1]).toBeLessThanOrEqual(60_000);
  });
});
