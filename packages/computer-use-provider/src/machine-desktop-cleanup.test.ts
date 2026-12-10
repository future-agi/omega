import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MachineDriver, MachineHandle, SandboxProvider, SandboxWorkspace } from "@omega/core";

import { createMachineDesktop } from "./machine-desktop.js";

/** Stand-ins whose machine driver cannot terminate: the machine stays running and must stay findable. */
function standIns(options: { terminateFails?: boolean; startFails?: boolean } = {}) {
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
    async destroyWorkspace() { /* removed */ }
  } as unknown as SandboxProvider;
  const desktop = {
    async start() { if (options.startFails) throw new Error("display did not start"); },
    async stop() { /* stopped */ }
  };
  return { driver, provider, desktop };
}

// A private temp root, so the directories this file counts are only its own (other files run beside it).
const originalTmp = process.env["TMPDIR"];
let privateTmp = "";
beforeAll(() => { privateTmp = mkdtempSync(join(tmpdir(), "omega-desktop-cleanup-")); process.env["TMPDIR"] = privateTmp; });
afterAll(() => {
  if (originalTmp === undefined) delete process.env["TMPDIR"]; else process.env["TMPDIR"] = originalTmp;
  rmSync(privateTmp, { recursive: true, force: true });
});

const desktopDirs = (): string[] => readdirSync(tmpdir()).filter((name) => name.startsWith("omega-desktop-")).sort();

it("calls injected desktop and provider methods with their options as receiver", async () => {
  class Options {
    readonly fixtures = standIns();
    readonly driver = this.fixtures.driver;
    createProvider() { return this.fixtures.provider; }
    createDesktop() { return this.fixtures.desktop; }
  }
  const options = new Options();
  const made = await createMachineDesktop(options);
  try { expect(made.desktop).toBe(options.fixtures.desktop); }
  finally { await made.close(); }
});

describe("a machine that cannot be terminated", () => {
  it("makes close() reject with machine_not_released and the nonce, and keeps the machine store so a later reap can find it", async () => {
    const before = new Set(desktopDirs());
    const { driver, provider, desktop } = standIns({ terminateFails: true });
    const made = await createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1 });
    const error = await made.close().then(() => undefined, (cause: unknown) => cause as Error & { reason?: string; nonce?: string });
    expect(error?.reason).toBe("machine_not_released");
    expect(error?.nonce).toBe(made.nonce);
    expect(error?.message).not.toContain(tmpdir());
    const kept = desktopDirs().filter((name) => !before.has(name));
    expect(kept).toHaveLength(1);
    expect(existsSync(join(tmpdir(), kept[0]!, "machines.jsonl"))).toBe(true);
    // The same answer on a second call, and no second terminate attempt.
    await expect(made.close()).rejects.toMatchObject({ reason: "machine_not_released", nonce: made.nonce });
  });

  it("attaches the cleanup errors and the nonce to the typed start error, which keeps the original as its cause", async () => {
    const { driver, provider, desktop } = standIns({ terminateFails: true, startFails: true });
    const error = await createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1 })
      .then(() => undefined, (cause: unknown) => cause as Error & { reason?: string; cleanupErrors?: unknown[]; nonce?: string });
    expect(error?.reason).toBe("desktop_start_failed");
    expect(String((error?.cause as Error | undefined)?.message)).toContain("display did not start");
    expect(error?.cleanupErrors).toHaveLength(1);
    expect(String((error?.cleanupErrors?.[0] as Error).message)).toContain("docker rm timed out");
    expect(error?.nonce).toMatch(/^desktop-[0-9a-f]{32}$/u);
  });

  it("removes the store when everything was released", async () => {
    const before = new Set(desktopDirs());
    const { driver, provider, desktop } = standIns();
    const made = await createMachineDesktop({ image: "i", user: "1000:1000", driver, createProvider: () => provider, createDesktop: () => desktop as never, pollMs: 1 });
    expect(await made.close()).toEqual({ closed: true, removed: { desktop: true, workspace: true, machine: true } });
    expect(desktopDirs().filter((name) => !before.has(name))).toEqual([]);
  });
});

describe("a machine driver that refuses a root user", () => {
  it("reaches the caller of createMachineDesktop as the reason root_user_refused, through Core's command driver, with no host path", async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { createCommandMachineDriver } = await import("@omega/core");
    const dir = mkdtempSync(join(tmpdir(), "omega-root-refused-"));
    try {
      const script = join(dir, "refuse.mjs");
      writeFileSync(script, `process.stdin.resume();process.stdin.on("end",()=>{process.stdout.write(JSON.stringify({protocol:"omega-machine-provisioner/v1",ok:false,error:{code:"root_user_refused",message:"a non-root user is required"}})+"\\n");process.exit(1)});`);
      const driver = createCommandMachineDriver({ command: process.execPath, args: [script], isolationClass: "container" });
      const error = await createMachineDesktop({ image: "i", user: "1000:1000", driver, pollMs: 1 }).then(() => undefined, (cause: unknown) => cause as Error & { reason?: string });
      expect(error?.reason).toBe("root_user_refused");
      expect(error?.message).not.toContain(dir);
      expect(error?.message).not.toContain(process.execPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
