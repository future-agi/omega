import { beforeEach, describe, expect, it, vi } from "vitest";
import { SandboxError } from "../sandbox/errors.js";
import { spawnCapped, type SpawnCappedResult } from "../sandbox/exec.js";
import { createMachineExecSandboxProvider } from "./machine-exec-provider.js";

vi.mock("../sandbox/exec.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../sandbox/exec.js")>(),
  spawnCapped: vi.fn()
}));

const hint = 'For workspace or mount permissions, set env: { OMEGA_MACHINE_DOCKER_USER: "UID:GID" } on createCommandMachineDriver to a user with write access, then provision a new machine. 0:0 runs as ROOT and is not recommended.';
const spawn = vi.mocked(spawnCapped);

function outcome(stderr: string, exitCode = 1): SpawnCappedResult {
  return Object.freeze({
    exitCode, stdout: "", stderr, timedOut: false, truncated: false,
    stdoutBytes: 0, stderrBytes: Buffer.byteLength(stderr)
  });
}

beforeEach(() => { spawn.mockReset(); });

describe("machine first-workspace permission diagnostic", () => {
  it.each(["Permission denied", "EACCES", "EPERM"])("names the provisioner override for %s without changing the failure code or command", async (denial) => {
    const detail = `mkdir: cannot create directory '/workspaces/fixture': ${denial}\n`;
    const raw = outcome(detail);
    spawn.mockResolvedValueOnce(raw);
    const provider = createMachineExecSandboxProvider({ machine: { providerRef: "permission-machine" } });
    const error = await provider.createWorkspace().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(SandboxError);
    expect(error).toMatchObject({ code: "spawn_failed" });
    const call = spawn.mock.calls[0]![0];
    const root = call.args![call.args!.length - 1]!;
    expect((error as Error).message).toBe(
      `machine-exec could not create workspace ${root} in container permission-machine: ${detail.trim()} ${hint}`
    );
    expect((error as Error).message.split("OMEGA_MACHINE_DOCKER_USER")).toHaveLength(2);
    expect(call.command).toBe("docker");
    expect(call.args).toEqual([
      "exec", "-i", "permission-machine", "sh", "-c",
      'set -u\nmkdir -p /workspaces /tmp/.omega-machine-exec && mkdir "$1"\n', "sh", root
    ]);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(raw).toEqual(outcome(detail));
  });

  it.each(["No space left on device", "Read-only file system", "No such container", "NOT_EACCES"])("preserves the exact message for %s", async (detail) => {
    spawn.mockResolvedValueOnce(outcome(` ${detail}\n`));
    const provider = createMachineExecSandboxProvider({ machine: { providerRef: "permission-machine" } });
    const error = await provider.createWorkspace().catch((failure: unknown) => failure);
    const args = spawn.mock.calls[0]![0].args!;
    expect(error).toBeInstanceOf(SandboxError);
    expect(error).toMatchObject({ code: "spawn_failed" });
    expect((error as Error).message).toBe(
      `machine-exec could not create workspace ${args[args.length - 1]} in container permission-machine: ${detail}`
    );
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("keeps a successful workspace creation successful, even with a permission word in stderr", async () => {
    spawn.mockResolvedValueOnce(outcome("Permission denied in an earlier attempt", 0));
    const provider = createMachineExecSandboxProvider({ machine: { providerRef: "permission-machine" } });
    const workspace = await provider.createWorkspace();
    expect(workspace.rootDir).toMatch(/^\/workspaces\/omega-sbx-/u);
    expect(spawn).toHaveBeenCalledTimes(1);
  });
});
