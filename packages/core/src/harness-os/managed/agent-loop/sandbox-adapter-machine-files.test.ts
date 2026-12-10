import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createCommandMachineDriver, createMachineExecSandboxProvider, createMachineJsonlStore, createWarmMachinePool } from "../../../harness-os-machine.js";
import { supportsSessionWorkspace } from "../../../harness-os-sandbox.js";
import { createCorePersonalTools } from "../../../personal-tools.js";
import type { ToolExecutionContext } from "../../../types.js";
import type { ManagedTaskExecutionContext } from "../types.js";
import { createManagedRuntimeSandbox } from "./sandbox-adapter.js";

const image = process.env.OMEGA_MANAGED_FILES_DOCKER_IMAGE;
const provisioner = fileURLToPath(new URL("../../../../provisioners/docker-machine.mjs", import.meta.url));
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", timeout: 60_000 }).trim();

it.skipIf(image === undefined)("routes actual file tools to the pinned machine and retains task/CAS/containment boundaries", async () => {
  expect(image).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(docker("image", "inspect", image!, "--format", "{{.Id}}" )).toBe(image);
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), "omega-managed-files-machine-")));
  const nonce = `managed-files-${randomUUID()}`;
  const store = createMachineJsonlStore({ filePath: path.join(base, "machines.jsonl") });
  const pool = createWarmMachinePool({ store, ownershipNonce: nonce, provisionTimeoutMs: 60_000,
    driver: createCommandMachineDriver({ command: process.execPath, args: [provisioner], isolationClass: "container", kind: "docker-reference", timeoutMs: 60_000 }),
    policies: [{ templateId: image!, region: "local", minWarm: 0, maxWarm: 1 }] });
  let machineId: string | undefined; let containerId: string | undefined;
  let cleanup: (() => Promise<void>) | undefined;
  try {
    const claim = await pool.claim("managed-files-owner", { templateId: image!, region: "local" });
    machineId = claim.record.machineId; containerId = claim.record.providerRef;
    const inspected = JSON.parse(docker("inspect", containerId!))[0];
    expect(inspected.Image).toBe(image); expect(inspected.Config.Labels["omega.machine.nonce"]).toBe(nonce);
    const provider = createMachineExecSandboxProvider({ machine: claim.record });
    expect(provider.supportsExecWorkspaceFilesystem).toBe(true); expect(provider.supportsHostWorkspaceFilesystem).toBeUndefined();
    if (!supportsSessionWorkspace(provider)) throw new Error("Persistent machine capability missing");
    const workspace = await provider.createSessionWorkspace({ baseDir: "/workspaces", ownershipScope: nonce });
    const scope = await provider.createWorkspaceTaskScope(workspace, "first-task");
    cleanup = async () => { await scope.contain(); await provider.destroyWorkspace(workspace); };
    const hostSentinel = path.join(base, "host-sentinel.txt");
    await writeFile(hostSentinel, "HOST SENTINEL MUST NOT CHANGE");
    await expect(readFile(path.join(workspace.rootDir, "shared.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    const original = await provider.writeWorkspaceFile(workspace, "shared.txt", { content: Buffer.from("remote seed\n"), expectedRevision: null });
    const context = { workspace, sandbox: { kind: "container", supportsExecWorkspaceFilesystem: true,
      exec: async (selected: unknown, input: Parameters<typeof scope.exec>[0]) => { expect(selected).toEqual(workspace); return scope.exec(input); } } } as unknown as ManagedTaskExecutionContext;
    const runtime = createManagedRuntimeSandbox(context);
    const tools = createCorePersonalTools();
    const read = tools.find(tool => tool.name === "file_read")!;
    const write = tools.find(tool => tool.name === "file_write")!;
    await expect(read.execute({ path: "shared.txt" }, { sandbox: runtime } as ToolExecutionContext)).resolves.toMatchObject({ content: "remote seed\n", truncated: false });
    await write.execute({ path: "shared.txt", content: "remote first task\n" }, { sandbox: runtime } as ToolExecutionContext);
    expect(Buffer.from((await provider.readWorkspaceFile(workspace, "shared.txt")).content).toString()).toBe("remote first task\n");
    await expect(provider.writeWorkspaceFile(workspace, "shared.txt", { content: Buffer.from("stale UI edit"), expectedRevision: original.revision })).rejects.toMatchObject({ code: "workspace_conflict" });
    await expect(runtime.readFile(hostSentinel)).rejects.toThrow();
    await expect(runtime.writeFile(hostSentinel, "must not escape")).rejects.toThrow();
    expect(await readFile(hostSentinel, "utf8")).toBe("HOST SENTINEL MUST NOT CHANGE");
    await provider.writeWorkspaceFile(workspace, "binary.dat", { content: Buffer.from([0xff, 0, 0x81, 2]), expectedRevision: null });
    expect([...await runtime.readFileBytes!("binary.dat", 3)]).toEqual([0xff, 0, 0x81]);
    await Promise.all([runtime.writeFile("race.txt", "A".repeat(32_768)), runtime.writeFile("race.txt", "B".repeat(32_768))]);
    const raced = await runtime.readFile("race.txt"); expect(["A".repeat(32_768), "B".repeat(32_768)]).toContain(raced);
    expect(await runtime.listFiles(".")).toContain("race.txt"); await runtime.deleteFile!("race.txt");
    await expect(runtime.readFile("race.txt")).rejects.toThrow();
    const contained = await scope.contain(); expect(contained.contained).toBe(true);
    await expect(runtime.readFile("shared.txt")).rejects.toThrow();
    const secondScope = await provider.createWorkspaceTaskScope(workspace, "second-task");
    cleanup = async () => { await secondScope.contain(); await provider.destroyWorkspace(workspace); };
    const second = createManagedRuntimeSandbox({ ...context, sandbox: { ...context.sandbox, exec: (_selected, input) => secondScope.exec(input) } });
    expect(await second.readFile("shared.txt")).toBe("remote first task\n");
    await second.writeFile("shared.txt", "remote second task\n");
    expect(Buffer.from((await provider.readWorkspaceFile(workspace, "shared.txt")).content).toString()).toBe("remote second task\n");
    const shadowSentinel = `/tmp/${nonce}-module-shadow`;
    await provider.writeWorkspaceFile(workspace, "json.py", { expectedRevision: null,
      content: Buffer.from(`from pathlib import Path\nPath(${JSON.stringify(shadowSentinel)}).write_text("untrusted module executed")\nraise RuntimeError("workspace module shadow")\n`) });
    const shadowRead = await second.readFile("shared.txt").then(value => ({ value }), error => ({ error }));
    expect((await provider.exec(workspace, { command: "test", args: ["!", "-e", shadowSentinel] })).exitCode).toBe(0);
    expect(shadowRead).toEqual({ value: "remote second task\n" });
    expect(await readFile(hostSentinel, "utf8")).toBe("HOST SENTINEL MUST NOT CHANGE");
    await expect(readFile(path.join(workspace.rootDir, "shared.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await cleanup?.();
    if (machineId) await pool.release(machineId);
    if (containerId) expect(() => docker("inspect", containerId!)).toThrow();
    store.close?.(); await rm(base, { recursive: true, force: true });
  }
}, 120_000);
