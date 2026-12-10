import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { MachineError, type MachineDriver, type MachineHandle, type SandboxProvider, type SandboxWorkspace } from "@omega/core";

import { ComputerFileTransferError } from "./file-transfer.js";
import { createMachineDesktop } from "./machine-desktop.js";
import { ComputerDesktopError, sandboxExecFromProvider } from "./sandbox-provider-exec.js";

/** One row per error a new user can hit through createMachineDesktop and the desktop it returns: a ComputerDesktopError with one stable `reason`. */

const scratch = mkdtempSync(path.join(tmpdir(), "omega-desktop-errors-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function caught(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("the call did not fail");
}

function refusingDriver(error: Error): MachineDriver {
  return {
    kind: "stand-in", isolationClass: "container",
    async provision() { throw error; },
    async probe() { return { running: true, exists: true }; },
    async terminate() {}
  };
}

function readyDriverAndProvider(ready: boolean) {
  const driver: MachineDriver = {
    kind: "stand-in", isolationClass: "container",
    async provision(request) { return { machineId: request.machineId, providerRef: "ref-1", running: true } satisfies MachineHandle; },
    async probe() { return { running: true, exists: true }; },
    async terminate() {}
  };
  const workspace = { workspaceId: "w-1", rootDir: "/workspaces/w-1" } as unknown as SandboxWorkspace;
  const provider = {
    kind: "machine-exec",
    async createWorkspace() { return workspace; },
    async exec() { return { exitCode: ready ? 0 : 1, stdout: "", stderr: "", timedOut: false, truncated: false }; },
    async collectArtifacts() { return []; },
    async destroyWorkspace() {}
  } as unknown as SandboxProvider;
  return { driver, provider };
}

async function fromDriver(error: Error) {
  return caught(() => createMachineDesktop({ image: "i", user: "1000:1000", driver: refusingDriver(error) }));
}

describe("desktop errors: one class, one property", () => {
  it("a provider that cannot host a desktop: provider_cannot_host_desktop", async () => {
    const error = await caught(() => sandboxExecFromProvider({ kind: "container" } as never, {} as never));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("provider_cannot_host_desktop");
  });

  it.each(["root", "0", "0:0", "0:1000", ""])("a root or unset user %j: root_user_refused", async (user) => {
    const error = await caught(() => createMachineDesktop({ image: "i", user }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("root_user_refused");
    expect((error as Error).message).toContain("A desktop runs as a non-root user so the agent cannot change the machine");
  });

  it("a missing image: image_missing, with a fixed message naming the caller's image and the machine error kept as the cause only", async () => {
    const cause = new MachineError("provision_failed", "Machine image i is not available on this host. Build it with: docker build -t i docker/computer-use /var/secret/provider-text", { detail: "image_missing" });
    const error = await fromDriver(cause);
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("image_missing");
    expect((error as Error).message).toBe("Machine image i is not available on this host. Build it with: sh docker/computer-use/build.sh i");
    expect((error as Error).message).not.toContain("provider-text");
    expect((error as Error).cause).toBe(cause);
  });

  it.each([
    "Provisioner '/usr/local/bin/node' refused verb 'provision': spawnSync docker ENOENT",
    "Provisioner '/usr/local/bin/node' refused verb 'provision': Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
  ])("Docker missing or not running: docker_unavailable, with a fixed message and the machine error as the cause (%#)", async (text) => {
    const cause = new MachineError("provision_failed", text, { detail: "driver_error" });
    const error = await fromDriver(cause);
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("docker_unavailable");
    expect((error as Error).message).not.toContain("/usr/local/bin/node");
    expect((error as Error).message).not.toContain("docker.sock");
    expect((error as Error).message).toMatch(/Docker/u);
    expect((error as Error).cause).toBe(cause);
  });

  it("Docker not running, through the real provisioner: docker_unavailable", async () => {
    const bin = mkdtempSync(path.join(scratch, "bin-"));
    writeFileSync(path.join(bin, "docker"), "#!/bin/sh\necho 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' >&2\nexit 1\n");
    chmodSync(path.join(bin, "docker"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = bin;
    try {
      const error = await caught(() => createMachineDesktop({ image: "omega-computer-use:local" }));
      expect(error).toBeInstanceOf(ComputerDesktopError);
      expect((error as ComputerDesktopError).reason).toBe("docker_unavailable");
    } finally {
      process.env.PATH = saved;
    }
  });

  it("any other machine refusal: the machine error's code is the reason, the machine error is the cause", async () => {
    const cause = new MachineError("pool_exhausted", "no machine is free");
    const error = await fromDriver(cause);
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("pool_exhausted");
    expect((error as Error).cause).toBe(cause);
  });

  it("F2P-START-ERRORS-TYPED: an error from the desktop's own start is a ComputerDesktopError, desktop_start_failed, with a fixed message and the error as the cause", async () => {
    const { driver, provider } = readyDriverAndProvider(true);
    const cause = new Error("sandbox exec failed: /var/secret/provider-text");
    const error = await caught(() => createMachineDesktop({
      image: "i", user: "1000:1000", driver, createProvider: () => provider,
      createDesktop: () => ({ async start() { throw cause; }, async stop() {} })
    }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("desktop_start_failed");
    expect((error as Error).message).toBe("the desktop could not be started; the cause holds the detail");
    expect((error as Error).cause).toBe(cause);
  });

  it("F2P-START-ERRORS-TYPED: an error from the provider's own workspace set-up that is not a MachineError is typed too", async () => {
    const { driver, provider } = readyDriverAndProvider(true);
    const cause = new TypeError("the provider blew up");
    (provider as unknown as { createWorkspace(): Promise<never> }).createWorkspace = async () => { throw cause; };
    const error = await caught(() => createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("desktop_start_failed");
    expect((error as Error).cause).toBe(cause);
  });

  it("a display that never becomes ready: display_not_ready", async () => {
    const { driver, provider } = readyDriverAndProvider(false);
    const error = await caught(() => createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, pollMs: 1, readyAttempts: 2 }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("display_not_ready");
    expect((error as Error).message).toBe("the desktop display did not become ready");
  });

  it.each(["not_found", "unconfirmed", "too_large", "invalid_path"] as const)("a file transfer refusal %s is a ComputerDesktopError with that reason", (reason) => {
    const error = new ComputerFileTransferError(reason);
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect(error).toBeInstanceOf(ComputerFileTransferError);
    expect(error.reason).toBe(reason);
    expect(error.name).toBe("ComputerFileTransferError");
  });

  it("a command that times out: exec_timed_out, with the stderr kept off the message", async () => {
    const provider = {
      kind: "machine-exec",
      async exec() { return { exitCode: 124, stdout: "", stderr: "secret-stderr", timedOut: true, truncated: false }; }
    } as unknown as SandboxProvider;
    const exec = sandboxExecFromProvider(provider, {} as SandboxWorkspace);
    const error = await caught(() => exec("xdotool", ["getmouselocation"], { timeoutMs: 10 }));
    expect(error).toBeInstanceOf(ComputerDesktopError);
    expect((error as ComputerDesktopError).reason).toBe("exec_timed_out");
    expect((error as Error).message).toBe("the sandbox exec timed out");
    expect((error as Error).message).not.toContain("secret-stderr");
  });
});
