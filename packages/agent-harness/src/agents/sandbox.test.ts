import { link, lstat, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { hostedSandboxBackend, type HostedSandboxBackendLike } from "./sandbox-hosted.js";
import type { OmegaAgentSandboxBackend, OmegaAgentSandboxRunRequest, OmegaAgentSandboxRunResult } from "./types.js";
import { call, cleanup, SECRET, toolText, within, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const ok = (stdout = ""): OmegaAgentSandboxRunResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, cancelled: false, truncated: false });
function fakeBackend(run: (request: OmegaAgentSandboxRunRequest) => Promise<OmegaAgentSandboxRunResult>): OmegaAgentSandboxBackend & { calls: OmegaAgentSandboxRunRequest[] } {
  const calls: OmegaAgentSandboxRunRequest[] = [];
  return { kind: "fake", networkDisabled: true, description: "In-process fake for staging tests.", calls, run: (request) => { calls.push(request); return run(request); } };
}
async function tree(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await readdir(path.join(root, rel))).sort()) {
    const child = rel ? `${rel}/${name}` : name; const info = await lstat(path.join(root, child));
    out.push(info.isDirectory() ? `${child}/` : child);
    if (info.isDirectory() && !info.isSymbolicLink()) out.push(...await tree(root, child));
  }
  return out;
}

describe("Omega Agents Phase 3 sandboxed shell (staging and backends)", () => {
  it("refuses backends and output directories that would weaken isolation", async () => {
    const root = await workspace(dirs);
    const provider = functionModel({ respond: () => "never" });
    const backend = fakeBackend(async () => ok());
    const make = (sandbox: Parameters<typeof createOmegaAgent>[0]["sandbox"]) => createOmegaAgent({ provider, workspaceRoot: root, ...(sandbox ? { sandbox } : {}) });
    await expect(make({ backend: { ...backend, networkDisabled: false as unknown as true }, outputDir: "out" })).rejects.toThrow(/disable the network/);
    for (const outputDir of [".omega", "../out", "/tmp/out", "a/../b", "secrets", ".hidden", ""]) await expect(make({ backend, outputDir })).rejects.toThrow(/outputDir/);
    await expect(make({ backend, outputDir: "out", timeoutMs: 999 })).rejects.toThrow(/timeoutMs/);
    const handle = await make({ backend, outputDir: "out" });
    expect(handle.capabilities.find((c) => c.name === "sandboxed shell")?.status).toBe("configured");
    expect(handle.capabilities.find((c) => c.name === "shell and network tools")?.status).toBe("unavailable");
    await handle.close();
    const plain = await make(undefined);
    expect(plain.capabilities.find((c) => c.name === "sandboxed shell")?.status).toBe("unavailable");
    await plain.close();
  });

  it("every command needs its own approval; a denied one never reaches the backend", async () => {
    const root = await workspace(dirs);
    const backend = fakeBackend(async () => ok("ran"));
    const provider = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("s", "sandbox_shell", { command: "echo hi" })] } : toolText(request, "s") });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => false, sandbox: { backend, outputDir: "out" } });
    const result = await handle.run("Run it.");
    expect(backend.calls).toHaveLength(0); expect(result.toolsUsed).toEqual([]);
    expect(await readdir(path.join(root, ".omega"))).toEqual([".gitignore", "agents", "audit.json"]);
    await handle.close();
  });

  it("stages a link-free snapshot without protected files and copies back only changed output text files", async () => {
    const root = await workspace(dirs);
    await mkdir(path.join(root, "out")); await writeFile(path.join(root, "out", "same.txt"), "unchanged\n"); await writeFile(path.join(root, "out", "old.txt"), "v1\n");
    await symlink(path.join(root, ".env"), path.join(root, "env-link")); await writeFile(path.join(root, "linked.txt"), "hardlinked"); await link(path.join(root, "linked.txt"), path.join(root, "linked-alias.txt"));
    let staged: string[] = [], outStaged: string[] = [], marker = "";
    const backend = fakeBackend(async (request) => {
      staged = await tree(request.stagedRoot); outStaged = await tree(request.outputHostDir);
      marker = await readFile(path.join(request.stagedRoot, ".omega-stage"), "utf8");
      await writeFile(path.join(request.outputHostDir, "sum.txt"), "SUM=255\n");
      await writeFile(path.join(request.outputHostDir, "old.txt"), "v2\n");
      await writeFile(path.join(request.outputHostDir, ".env"), "smuggled");
      await symlink("/etc/passwd", path.join(request.outputHostDir, "passwd-link"));
      await writeFile(path.join(request.outputHostDir, "binary.bin"), Buffer.from([0xff, 0xfe, 0x00]));
      return ok("done");
    });
    const provider = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("s", "sandbox_shell", { command: "make outputs" })] } : toolText(request, "s") });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, sandbox: { backend, outputDir: "out" } });
    const result = await handle.run("Compute.");
    expect(staged).toEqual([".omega-stage", "data/", "data/east.csv", "data/west.csv", "out/"]);
    expect(outStaged).toEqual(["old.txt", "same.txt"]);
    expect(marker).toBe(backend.calls[0]!.stageNonce);
    expect(backend.calls[0]).toMatchObject({ outputDir: "out", command: "make outputs" });
    const tool = JSON.parse(result.output) as { copied: string[]; notCopied: { path: string }[]; omitted: string[]; network: string };
    expect(tool.network).toBe("none");
    expect(tool.copied.sort()).toEqual(["out/old.txt", "out/sum.txt"]);
    expect(tool.notCopied.map((n) => n.path).sort()).toEqual(["out/.env", "out/binary.bin", "out/passwd-link"]);
    expect(tool.omitted.sort()).toEqual([".env", ".omega", "env-link", "linked-alias.txt", "linked.txt", "service_account.json"]);
    expect(await readFile(path.join(root, "out", "sum.txt"), "utf8")).toBe("SUM=255\n");
    expect(await readFile(path.join(root, "out", "old.txt"), "utf8")).toBe("v2\n");
    expect((await readdir(path.join(root, "out"))).sort()).toEqual(["old.txt", "same.txt", "sum.txt"]);
    expect(await readFile(path.join(root, ".env"), "utf8")).toContain(SECRET);
    // The staging directory is removed after the call.
    expect(await readdir(path.join(root, ".omega", "agents", "sandbox"))).toEqual([]);
    await handle.close();
  });

  it("canceling during a command settles promptly and discards its outputs", async () => {
    const root = await workspace(dirs);
    let entered!: () => void; const started = new Promise<void>((resolve) => { entered = resolve; });
    const backend = fakeBackend((request) => new Promise((resolve) => {
      entered();
      void writeFile(path.join(request.outputHostDir, "partial.txt"), "partial");
      request.signal.addEventListener("abort", () => resolve({ ...ok(), cancelled: true, exitCode: 137 }), { once: true });
    }));
    const provider = functionModel({ respond: () => ({ toolCalls: [call("s", "sandbox_shell", { command: "sleep 100" })] }) });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, sandbox: { backend, outputDir: "out" } });
    const stop = new AbortController();
    const running = handle.run({ task: "Wait.", signal: stop.signal });
    await within(started, 5_000, "backend start"); stop.abort(new Error("stop"));
    const result = await within(running, 3_000, "cancel");
    expect(result.status).toBe("canceled");
    expect(result.budget).toBeUndefined();
    expect(await readdir(root)).not.toContain("out");
    expect(await readdir(path.join(root, ".omega", "agents", "sandbox"))).toEqual([]);
    await handle.close();
  });

  it("the hosted adapter uploads the snapshot, runs with an empty environment and downloads outputs; it refuses a networked service", async () => {
    const root = await workspace(dirs);
    const files = new Map<string, Uint8Array>(); const envs: Record<string, string>[] = []; let removed = 0;
    const hosted: HostedSandboxBackendLike = {
      service: "fake", networkBlocked: true,
      async create() { return "sb1"; },
      async run(_id, request) {
        envs.push({ ...request.env });
        if (request.script.startsWith("mkdir -p")) return { exitCode: 0, output: "" };
        // Simulate the command: sum the staged east.csv into the output directory.
        const csv = new TextDecoder().decode(files.get("/tmp/omega-agents-workspace/data/east.csv"));
        const sum = csv.trim().split("\n").slice(1).reduce((t, l) => t + Number(l.split(",")[1]), 0);
        files.set("/tmp/omega-agents-workspace/out/sum.txt", new TextEncoder().encode(`SUM=${sum}\n`));
        return { exitCode: 0, output: `computed\n\n__OMEGA_EXIT__ 0\n__OMEGA_OUT__ /tmp/omega-agents-workspace/out/sum.txt\n__OMEGA_OUT__ /tmp/elsewhere/x\n` };
      },
      async writeFile(_id, file, bytes) { files.set(file, bytes); },
      async readFile(_id, file) { const bytes = files.get(file); if (!bytes) throw new Error("missing"); return bytes; },
      async remove() { removed++; }
    };
    expect(() => hostedSandboxBackend({ ...hosted, networkBlocked: false })).toThrow(/network blocked/);
    const provider = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("s", "sandbox_shell", { command: "awk ..." })] } : toolText(request, "s") });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, sandbox: { backend: hostedSandboxBackend(hosted), outputDir: "out" } });
    const result = await handle.run("Sum remotely.");
    expect([...files.keys()].filter((f) => f.includes(".env") || f.includes(".omega/") || f.includes("service_account"))).toEqual([]);
    expect(envs.every((env) => Object.keys(env).length === 0)).toBe(true);
    expect(removed).toBe(1);
    expect(JSON.parse(result.output)).toMatchObject({ backend: "hosted:fake", exitCode: 0, copied: ["out/sum.txt"] });
    expect(await readFile(path.join(root, "out", "sum.txt"), "utf8")).toBe("SUM=255\n");
    await handle.close();
  });
});
