import { describe, expect, it } from "vitest";
import type { MachineDriver, MachineHandle, SandboxProvider, SandboxWorkspace } from "@omega/core";

import { createMachineDesktop } from "./machine-desktop.js";

/** Desktop UX round 9: close() says what it removed, step by step. */
function standIns(options: { stopFails?: boolean; workspaceFails?: boolean; terminateFails?: boolean } = {}) {
  const driver: MachineDriver = {
    kind: "stand-in", isolationClass: "container",
    async provision(request) { return { machineId: request.machineId, providerRef: "ref-1", running: true } satisfies MachineHandle; },
    async probe() { return { running: true, exists: true }; },
    async terminate() { if (options.terminateFails) throw new Error("docker rm timed out"); }
  };
  const workspace = { workspaceId: "w-1", rootDir: "/workspaces/w-1" } as unknown as SandboxWorkspace;
  const provider = {
    kind: "machine-exec",
    async createWorkspace() { return workspace; },
    async exec() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false, truncated: false }; },
    async collectArtifacts() { return []; },
    async destroyWorkspace() { if (options.workspaceFails) throw new Error("workspace busy"); }
  } as unknown as SandboxProvider;
  const desktop = {
    async start() { /* started */ },
    async stop() { if (options.stopFails) throw new Error("stop failed"); }
  };
  return { driver, provider, desktop };
}

const make = (options: Parameters<typeof standIns>[0] = {}) => {
  const { driver, provider, desktop } = standIns(options);
  return createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1 });
};

describe("desktop UX round 9 item 2: close() says what it removed", () => {
  it("reports every step removed, and the same again on a second call", async () => {
    const made = await make();
    const expected = { closed: true, removed: { desktop: true, workspace: true, machine: true } };
    expect(await made.close()).toEqual(expected);
    expect(await made.close()).toEqual(expected);
  });

  it("names no machine when the caller's own driver started it", async () => {
    const made = await make();
    expect(await made.close()).not.toHaveProperty("machine");
  });

  it("reports closed false and the failed workspace step when the workspace could not be removed", async () => {
    const made = await make({ workspaceFails: true });
    expect(await made.close()).toEqual({ closed: false, removed: { desktop: true, workspace: false, machine: true } });
  });

  it("reports closed false and the failed desktop step when the desktop would not stop", async () => {
    const made = await make({ stopFails: true });
    expect(await made.close()).toEqual({ closed: false, removed: { desktop: false, workspace: true, machine: true } });
  });

  it("still rejects with machine_not_released when the machine is kept", async () => {
    const made = await make({ terminateFails: true });
    await expect(made.close()).rejects.toMatchObject({ reason: "machine_not_released", nonce: made.nonce });
  });

  it("makes the machine's id the nonce, so the default container is named from it", async () => {
    let seenId: string | undefined;
    const { driver, provider, desktop } = standIns();
    const spy: MachineDriver = { ...driver, async provision(request) { seenId = request.machineId; return driver.provision(request); } };
    const made = await createMachineDesktop({ image: "i", user: "1000:1000", driver: spy, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1 });
    expect(seenId).toBe(made.nonce);
    await made.close();
  });
});
