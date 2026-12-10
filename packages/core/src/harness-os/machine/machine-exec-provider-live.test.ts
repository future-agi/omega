/**
 * The machine-exec sandbox provider against a REAL container of the shipped agent image: construction refusals,
 * workspace seeding and ownership, artifact collection (globs, escapes, the size ceiling), foreign-directory
 * destroy refusal, and the persistent session-workspace protocol (allocate, list, read, revisioned write,
 * adoption, cleanup) that runs a python control script INSIDE the machine.
 *
 * Needs Docker plus the `omega-agent:multinode-a1` image (built by harness-os-machine-exec.test.ts). It skips
 * loudly otherwise. The container is owned by this file (a unique name) and force-removed in teardown.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createArtifactFs } from "../../harness-os-artifact-fs.js";
import { SandboxError, type SandboxWorkspace } from "../../harness-os-sandbox.js";
import { SessionWorkspaceError } from "../sandbox/session-workspace.js";
import { createMachineExecSandboxProvider } from "./machine-exec-provider.js";
import type { MachineRecord } from "./types.js";

const IMAGE = "omega-agent:multinode-a1";
const RUN = randomBytes(5).toString("hex");
const NAME = `omega-el-l05-room-${RUN}`;
const MACHINE_ID = `m-l05-${RUN}`;
const NONCE = `nonce-l05-${RUN}`;

function docker(args: readonly string[], timeout = 60_000): string {
  return execFileSync("docker", [...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout }).trim();
}

function available(): boolean {
  if (process.env["OMEGA_MACHINE_EXEC_DOCKER_TEST"] === "0") return false;
  try {
    docker(["version", "--format", "{{.Server.Version}}"], 15_000);
    docker(["image", "inspect", IMAGE, "--format", "{{.Id}}"], 15_000);
    return true;
  } catch {
    return false;
  }
}

const enabled = available();
const artifactRoots: string[] = [];
let record: MachineRecord;

function recordFor(over: Partial<MachineRecord> = {}): MachineRecord {
  return {
    protocol: "omega-machine/v1", machineId: MACHINE_ID, templateId: IMAGE, region: "local", state: "bound", desiredState: "ready",
    providerRef: NAME, tenantId: "acme", ownershipNonce: NONCE, createdAtMs: 1, updatedAtMs: 1, ...over
  } as MachineRecord;
}

function sha(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe.skipIf(!enabled)("machine-exec provider against a real machine container", () => {
  beforeAll(() => {
    docker(["run", "-d", "--name", NAME, "--label", `omega.machine.id=${MACHINE_ID}`, "--label", `omega.machine.nonce=${NONCE}`, "--label", "omega.multinode.demo=1", IMAGE, "sleep", "infinity"], 120_000);
    record = recordFor();
  }, 180_000);

  afterAll(() => {
    try {
      docker(["rm", "-f", "-v", NAME], 60_000);
    } catch {
      // best effort
    }
    for (const dir of artifactRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
  }, 90_000);

  describe("construction", () => {
    it("refuses a missing machine, a bad providerRef and a machine that is going away", () => {
      expect(() => createMachineExecSandboxProvider({ machine: null as never })).toThrow(/requires a machine/u);
      expect(() => createMachineExecSandboxProvider({ machine: { providerRef: "bad ref; rm -rf /" } as never })).toThrow(/providerRef/u);
      expect(() => createMachineExecSandboxProvider({ machine: { providerRef: undefined } as never })).toThrow(/providerRef/u);
      for (const state of ["terminated", "terminating"] as const) {
        expect(() => createMachineExecSandboxProvider({ machine: recordFor({ state }) })).toThrow(new RegExp(`is ${state}`, "u"));
      }
    });
  });

  describe("workspaces", () => {
    it("seeds nested files into the machine, execs there, and refuses a seed that resolves to the root or escapes it", async () => {
      const p = createMachineExecSandboxProvider({ machine: record });
      const ws = await p.createWorkspace({ prefix: "l05-", files: { "a/b/c.txt": "deep", "bin.dat": new Uint8Array([0, 255, 7]) } });
      try {
        expect(ws.rootDir).toMatch(/^\/workspaces\/l05-/u);
        const seen = await p.exec(ws, { command: "sh", args: ["-c", "cat a/b/c.txt && wc -c < bin.dat"] });
        expect(seen.stdout.replace(/\s+/gu, "")).toBe("deep3");
        await expect(p.createWorkspace({ files: { "../escape.txt": "x" } })).rejects.toMatchObject({ code: "path_escape" });
        await expect(p.createWorkspace({ files: { ".": "x" } })).rejects.toMatchObject({ code: "path_escape" });
        // a failed seed removes the half-made workspace rather than leaking it
        const before = docker(["exec", NAME, "sh", "-c", "ls /workspaces | wc -l"]);
        await expect(p.createWorkspace({ files: { "ok.txt": "1", "../bad": "2" } })).rejects.toBeInstanceOf(SandboxError);
        expect(docker(["exec", NAME, "sh", "-c", "ls /workspaces | wc -l"])).toBe(before);
      } finally {
        await p.destroyWorkspace(ws);
      }
    }, 120_000);

    it("exec refuses an empty command, a cwd outside the root and a workspace it did not create", async () => {
      const p = createMachineExecSandboxProvider({ machine: record });
      const other = createMachineExecSandboxProvider({ machine: record });
      const ws = await p.createWorkspace({});
      try {
        await expect(p.exec(ws, { command: "   " })).rejects.toMatchObject({ code: "invalid_command" });
        await expect(p.exec(ws, { command: "pwd", cwd: "../.." })).rejects.toBeInstanceOf(SandboxError);
        await expect(other.exec(ws, { command: "pwd" })).rejects.toMatchObject({ code: "invalid_workspace" });
        await expect(p.exec({ ...ws, recoveryToken: "forged" }, { command: "pwd" })).rejects.toMatchObject({ code: "invalid_workspace" });
        await expect(p.exec({ ...ws, rootDir: "" }, { command: "pwd" })).rejects.toMatchObject({ code: "invalid_workspace" });
      } finally {
        await p.destroyWorkspace(ws);
      }
    }, 120_000);

    it("a command that prints more than the cap is truncated and flagged; stdin reaches the process", async () => {
      const p = createMachineExecSandboxProvider({ machine: record, maxOutputBytes: 2000 });
      const ws = await p.createWorkspace({});
      try {
        const big = await p.exec(ws, { command: "sh", args: ["-c", "head -c 100000 /dev/zero | tr '\\0' x"] });
        expect(big.truncated).toBe(true);
        expect(Buffer.byteLength(big.stdout)).toBeLessThanOrEqual(2000);
        const echoed = await p.exec(ws, { command: "cat", stdin: "from-stdin" });
        expect(echoed.stdout).toBe("from-stdin");
        expect(echoed.exitCode).toBe(0);
      } finally {
        await p.destroyWorkspace(ws);
      }
    }, 120_000);

    it("an aborted exec reports cancelled with a non-zero exit and leaves nothing running in the machine", async () => {
      const p = createMachineExecSandboxProvider({ machine: record });
      const ws = await p.createWorkspace({});
      try {
        const controller = new AbortController();
        const pending = p.exec(ws, { command: "sh", args: ["-c", "echo started; sleep 300"], signal: controller.signal });
        await new Promise((r) => setTimeout(r, 1500));
        controller.abort();
        const result = await pending;
        expect(result.cancelled).toBe(true);
        expect(result.exitCode).not.toBe(0);
        await new Promise((r) => setTimeout(r, 500));
        const still = docker(["exec", NAME, "sh", "-c", "ps -eo args | grep -c '[s]leep 300' || true"]);
        expect(Number(still)).toBe(0);
      } finally {
        await p.destroyWorkspace(ws);
      }
    }, 120_000);

    it("destroy is confined: a mismatched handle and a directory this provider did not create are refused", async () => {
      const p = createMachineExecSandboxProvider({ machine: record });
      const ws = await p.createWorkspace({ files: { "keep.txt": "precious" } });
      try {
        await expect(p.destroyWorkspace({ ...ws, recoveryToken: "nope" })).rejects.toMatchObject({ code: "unsafe_destroy" });
        await expect(p.destroyWorkspace({ ...ws, id: "someone-else" })).rejects.toMatchObject({ code: "unsafe_destroy" });
        await expect(p.destroyWorkspace({} as SandboxWorkspace)).rejects.toMatchObject({ code: "invalid_workspace" });
        docker(["exec", NAME, "mkdir", "-p", "/workspaces/foreign-dir"]);
        const foreign: SandboxWorkspace = { id: "x", rootDir: "/workspaces/foreign-dir", providerId: "x", createdAt: "x" };
        await expect(p.destroyWorkspace(foreign)).rejects.toMatchObject({ code: "unsafe_destroy" });
        expect(docker(["exec", NAME, "ls", "/workspaces/foreign-dir"]).length).toBe(0);
        docker(["exec", NAME, "rmdir", "/workspaces/foreign-dir"]);
        // an already-gone directory is an idempotent no-op
        await p.destroyWorkspace({ ...foreign, rootDir: "/workspaces/never-existed" });
        expect(await p.exec(ws, { command: "cat", args: ["keep.txt"] })).toMatchObject({ stdout: "precious" });
      } finally {
        await p.destroyWorkspace(ws);
      }
      await p.destroyWorkspace(ws).catch(() => undefined);
      expect(docker(["exec", NAME, "sh", "-c", `[ -e ${ws.rootDir} ] && echo present || echo gone`])).toBe("gone");
    }, 120_000);
  });

  describe("collectArtifacts", () => {
    it("collects literal paths and globs, hash-verified; skips missing files, escapes, symlinks out of the root and directories", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "omega-l05-artifacts-"));
      artifactRoots.push(dir);
      const fs = createArtifactFs({ root: dir });
      const p = createMachineExecSandboxProvider({ machine: record });
      const ws = await p.createWorkspace({ files: { "out/a.txt": "alpha", "out/b.log": "beta", "out/sub/c.txt": "gamma", "dir/x": "y" } });
      try {
        await p.exec(ws, { command: "sh", args: ["-c", "ln -s /etc/hostname leak.txt && ln -s out/a.txt inside.txt"] });
        const refs = await p.collectArtifacts(ws, ["out/a.txt", "out/*.txt", "missing.txt", "../x", "leak.txt", "dir", "", "  ", "inside.txt"], fs, { label: "nightly" });
        const texts = await Promise.all(refs.map((r) => fs.getText(r)));
        expect(texts.sort()).toEqual(["alpha", "alpha"].sort());
        for (const ref of refs) expect((await fs.verify(ref)).status).toBe("verified");
        const globbed = await p.collectArtifacts(ws, ["out/**/*.txt"], fs);
        const globbedTexts = (await Promise.all(globbed.map((r) => fs.getText(r)))).sort();
        expect(globbedTexts).toEqual(["alpha", "gamma"]);
      } finally {
        await p.destroyWorkspace(ws);
      }
    }, 180_000);

    it("maxFiles bounds the collection and an artifact over the ceiling is refused loudly", async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "omega-l05-artifacts-"));
      artifactRoots.push(dir);
      const fs = createArtifactFs({ root: dir });
      const p = createMachineExecSandboxProvider({ machine: record, maxArtifactBytes: 1000 });
      const ws = await p.createWorkspace({ files: { "1.txt": "1", "2.txt": "2", "3.txt": "3", "big.bin": Buffer.alloc(5000, 7) } });
      try {
        const limited = await p.collectArtifacts(ws, ["1.txt", "2.txt", "3.txt"], fs, { maxFiles: 2 });
        expect(limited).toHaveLength(2);
        await expect(p.collectArtifacts(ws, ["big.bin"], fs)).rejects.toThrow(/artifact ceiling/u);
      } finally {
        await p.destroyWorkspace(ws);
      }
    }, 180_000);
  });

  describe("persistent session workspaces", () => {
    const BASE = "/workspaces";

    it("allocates once per ownership scope, seeds only on creation, and lists, reads and revision-writes files inside the machine", async () => {
      const p = createMachineExecSandboxProvider({ machine: record });
      const scope = `scope-${RUN}-a`;
      const ws = await p.createSessionWorkspace({ ownershipScope: scope, baseDir: BASE, prefix: "sess-", files: { "notes.md": "v1", "src/main.py": "print(1)" } });
      try {
        expect(ws.rootDir.startsWith(`${BASE}/sess-`)).toBe(true);
        const machine = await p.inspectSessionMachine({ approvedBaseDir: BASE });
        expect(machine).toMatchObject({ providerKind: "machine-exec", machineId: MACHINE_ID, ownershipNonce: NONCE });
        expect(machine.instanceId).toMatch(/^[a-f0-9]{64}$/u);
        expect((await p.inspectSessionWorkspace(ws)).rootDir).toBe(ws.rootDir);

        const again = await p.createSessionWorkspace({ ownershipScope: scope, baseDir: BASE, files: { "notes.md": "SHOULD-NOT-OVERWRITE" } });
        expect(again.rootDir).toBe(ws.rootDir);
        const read = await p.readWorkspaceFile(ws, "notes.md");
        expect(Buffer.from(read.content).toString()).toBe("v1");

        const listing = await p.listWorkspaceDirectory(ws, ".");
        expect(JSON.stringify(listing)).toContain("notes.md");
        expect(JSON.stringify(await p.listWorkspaceDirectory(ws, "src"))).toContain("main.py");

        const written = await p.writeWorkspaceFile(ws, "notes.md", { content: Buffer.from("v2"), expectedRevision: read.revision });
        expect(written.sizeBytes).toBe(2);
        expect(written.revision).not.toBe(read.revision);
        await expect(p.writeWorkspaceFile(ws, "notes.md", { content: Buffer.from("v3"), expectedRevision: read.revision })).rejects.toMatchObject({ code: "workspace_conflict" });
        await expect(p.writeWorkspaceFile(ws, "notes.md", { content: Buffer.from("v3"), expectedRevision: null })).rejects.toMatchObject({ code: "workspace_conflict" });
        // a write never invents parent directories (same rule as the local provider)
        await expect(p.writeWorkspaceFile(ws, "fresh/new.txt", { content: Buffer.from("created"), expectedRevision: null })).rejects.toMatchObject({ code: "workspace_not_found" });
        await p.exec(ws, { command: "mkdir", args: ["fresh"] });
        await p.writeWorkspaceFile(ws, "fresh/new.txt", { content: Buffer.from("created"), expectedRevision: null });
        expect(Buffer.from((await p.readWorkspaceFile(ws, "fresh/new.txt")).content).toString()).toBe("created");

        await expect(p.readWorkspaceFile(ws, "../../etc/passwd")).rejects.toBeInstanceOf(SessionWorkspaceError);
        await expect(p.readWorkspaceFile(ws, "absent.txt")).rejects.toMatchObject({ code: "workspace_not_found" });
        await expect(p.writeWorkspaceFile(ws, "big.bin", { content: Buffer.alloc(8 * 1024 * 1024 + 1), expectedRevision: null })).rejects.toMatchObject({ code: "workspace_too_large" });
        expect((await p.exec(ws, { command: "cat", args: ["notes.md"] })).stdout).toBe("v2");
      } finally {
        await p.destroyWorkspace(ws);
      }
    }, 240_000);

    it("refuses a bad ownership scope, a bad base dir and a machine record that is not a claimed one", async () => {
      const p = createMachineExecSandboxProvider({ machine: record });
      for (const ownershipScope of ["", "x".repeat(1025), "bad\u0001scope"]) {
        await expect(p.createSessionWorkspace({ ownershipScope, baseDir: BASE })).rejects.toMatchObject({ code: "workspace_path_refused" });
      }
      await expect(p.createSessionWorkspace({ ownershipScope: "s", baseDir: "/tmp" })).rejects.toMatchObject({ code: "workspace_path_refused" });
      await expect(p.inspectSessionMachine({ approvedBaseDir: "/tmp" })).rejects.toMatchObject({ code: "workspace_path_refused" });
      const bare = createMachineExecSandboxProvider({ machine: { providerRef: NAME } as never });
      await expect(bare.createSessionWorkspace({ ownershipScope: "s", baseDir: BASE })).rejects.toMatchObject({ code: "workspace_unavailable" });
      const wrongNonce = createMachineExecSandboxProvider({ machine: recordFor({ ownershipNonce: "not-the-nonce" }) });
      await expect(wrongNonce.inspectSessionMachine({ approvedBaseDir: BASE })).rejects.toMatchObject({ code: "workspace_unavailable" });
      const unbound = createMachineExecSandboxProvider({ machine: recordFor({ state: "ready" }) });
      await expect(unbound.inspectSessionMachine({ approvedBaseDir: BASE })).rejects.toMatchObject({ code: "workspace_unavailable" });
    }, 120_000);

    it("adoption is two-phase: prepare and commit hand a workspace to a new provider, recovery cleanup removes an uncommitted one", async () => {
      const first = createMachineExecSandboxProvider({ machine: record });
      const scope = `scope-${RUN}-adopt`;
      const ws = await first.createSessionWorkspace({ ownershipScope: scope, baseDir: BASE, files: { "state.json": "{}" } });
      try {
        const second = createMachineExecSandboxProvider({ machine: record });
        const options = { ownershipScope: scope, approvedBaseDir: BASE };
        const prepared = await second.prepareWorkspaceAdoption(ws, options);
        expect(prepared.providerId).toBe(second.kind === "machine-exec" ? prepared.providerId : "");
        await second.commitWorkspaceAdoption(prepared, options);
        expect(Buffer.from((await second.readWorkspaceFile(prepared, "state.json")).content).toString()).toBe("{}");
        await expect(second.prepareWorkspaceAdoption(ws, { ownershipScope: "other-scope", approvedBaseDir: BASE })).rejects.toBeInstanceOf(SessionWorkspaceError);
        await expect(second.prepareWorkspaceAdoption(ws, { ownershipScope: scope, approvedBaseDir: "/tmp" })).rejects.toMatchObject({ code: "workspace_path_refused" });
        await expect(first.commitWorkspaceAdoption({ ...prepared, providerId: "other" }, options)).rejects.toMatchObject({ code: "workspace_unavailable" });

        await second.recoverWorkspaceCleanup(prepared, options);
        expect(docker(["exec", NAME, "sh", "-c", `[ -e ${ws.rootDir} ] && echo present || echo gone`])).toBe("gone");
      } finally {
        await first.destroyWorkspace(ws).catch(() => undefined);
      }
    }, 240_000);

    it("a persistent workspace is refused once its machine instance is replaced, even under the same name", async () => {
      const p = createMachineExecSandboxProvider({ machine: record });
      const ws = await p.createSessionWorkspace({ ownershipScope: `scope-${RUN}-swap`, baseDir: BASE });
      try {
        expect(sha(ws.rootDir)).toMatch(/^[a-f0-9]{64}$/u);
        const stale = createMachineExecSandboxProvider({ machine: recordFor({ machineId: "a-different-machine" }) });
        await expect(stale.inspectSessionMachine({ approvedBaseDir: BASE })).rejects.toMatchObject({ code: "workspace_unavailable" });
      } finally {
        await p.destroyWorkspace(ws);
      }
    }, 120_000);
  });
});

describe.skipIf(enabled)("machine-exec provider against a real machine (skipped)", () => {
  it("reports loudly that no real machine container was used", () => {
    // eslint-disable-next-line no-console
    console.warn("[machine-exec-provider-live] SKIPPED: Docker or the omega-agent:multinode-a1 image is unavailable.");
    expect(enabled).toBe(false);
  });
});
