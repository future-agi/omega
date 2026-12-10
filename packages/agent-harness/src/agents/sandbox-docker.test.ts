import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { dockerSandboxBackend } from "./sandbox-docker.js";
import { call, EAST, SECRET, sumCsv, toolText, within } from "./phase3.fixture.js";

/**
 * Real Docker (opt-in: OMEGA_AGENTS_DOCKER_TESTS=1). The workspace must be in a directory the runtime VM shares;
 * for Colima and Docker Desktop that is the home directory, so fixtures live under OMEGA_AGENTS_DOCKER_TEST_DIR or $HOME.
 */
const enabled = process.env.OMEGA_AGENTS_DOCKER_TESTS === "1";
const IMAGE = process.env.OMEGA_AGENTS_DOCKER_IMAGE ?? "alpine:3.21";
const prefix = `oa3p-${randomBytes(3).toString("hex")}`;
const dirs: string[] = [];
const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 30_000 });
const containers = () => docker("ps", "-a", "--filter", `name=${prefix}`, "--format", "{{.Names}}").stdout.trim().split("\n").filter(Boolean);
async function noContainers(ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (containers().length === 0) return true; await new Promise((r) => setTimeout(r, 250)); }
  return containers().length === 0;
}
async function workspace(): Promise<string> {
  const base = process.env.OMEGA_AGENTS_DOCKER_TEST_DIR ?? homedir();
  await mkdir(base, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(base, "omega-agents-docker-"))); dirs.push(root);
  await mkdir(path.join(root, "data")); await writeFile(path.join(root, "data", "east.csv"), EAST);
  await writeFile(path.join(root, ".env"), `API_KEY=${SECRET}\n`);
  await writeFile(path.join(root, ["service", "account.json"].join("_")), `{"key":"${SECRET}"}`);
  return root;
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
afterAll(() => { for (const name of containers()) docker("rm", "-f", name); });

describe.skipIf(!enabled)("Omega Agents Phase 3 Docker sandbox (real containers)", () => {
  it("runs a command with network off, the workspace read-only and only the approved output directory writable", async () => {
    const root = await workspace();
    const command = [
      `awk -F, 'NR>1{s+=$2} END{print "SUM="s}' data/east.csv`,
      `awk -F, 'NR>1{s+=$2} END{print "SUM="s}' data/east.csv > out/sum.txt`,
      "ls -a /workspace | tr '\\n' ' '; echo",
      "cat .env 2>&1 || echo NO-ENV-FILE",
      "touch /workspace/escape.txt 2>&1 || echo RO-WORKSPACE",
      "touch data/east.csv 2>&1 || echo RO-DATA",
      "(wget -q -T 3 -O /dev/null http://1.1.1.1 && echo NET-OPEN) || echo NET-BLOCKED",
      "env | sort | tr '\\n' ' '; echo", "echo UID=$(id -u)"].join("; ");
    const provider = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("s", "sandbox_shell", { command })] } : toolText(request, "s") });
    const asked: string[] = [];
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, env: { HOST_ONLY_SECRET: SECRET },
      approval: (request) => { asked.push(String(request.arguments.command).slice(0, 20)); return true; },
      sandbox: { backend: dockerSandboxBackend({ image: IMAGE, namePrefix: prefix }), outputDir: "out", timeoutMs: 60_000 }, toolTimeoutMs: 120_000, maxDurationMs: 180_000 });
    const result = await handle.run("Sum the east sales in the sandbox.");
    expect(result.status).toBe("completed");
    expect(asked).toHaveLength(1);
    const tool = JSON.parse(result.output) as { exitCode: number; stdout: string; stderr: string; copied: string[]; network: string };
    expect(tool.exitCode).toBe(0);
    expect(tool.stdout).toContain(`SUM=${sumCsv(EAST)}`);
    expect(tool.stdout).toContain("NO-ENV-FILE"); expect(tool.stdout).toContain("RO-WORKSPACE"); expect(tool.stdout).toContain("RO-DATA");
    expect(tool.stdout).toMatch(/Read-only file system/);
    expect(tool.stdout).toContain("NET-BLOCKED"); expect(tool.stdout).not.toContain("NET-OPEN");
    expect(tool.stdout).not.toContain(SECRET);
    // The snapshot holds only visible files: no .env, no credential file, no .omega.
    expect(tool.stdout).toContain(". .. .omega-stage data out \n");
    expect(tool.stdout).toMatch(/can't open '\.env'|No such file/);
    expect(tool.stdout).toContain(`UID=${process.getuid?.()}`);
    expect(tool.copied).toEqual(["out/sum.txt"]);
    expect(await readFile(path.join(root, "out", "sum.txt"), "utf8")).toBe(`SUM=${sumCsv(EAST)}\n`);
    expect((await readdir(root)).sort()).toEqual([".env", ".omega", "data", "out", "service_account.json"]);
    expect(await readFile(path.join(root, "data", "east.csv"), "utf8")).toBe(EAST);
    expect(await noContainers(10_000)).toBe(true);
    await handle.close();
  }, 240_000);

  it("canceling the run kills the container promptly; a timeout kills it too", async () => {
    const root = await workspace();
    const provider = functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("s", "sandbox_shell", { command: "echo started > out/started.txt; sleep 300" })] } : toolText(request, "s") });
    const handle = await createOmegaAgent({ provider, workspaceRoot: root, approval: () => true, toolTimeoutMs: 120_000, maxDurationMs: 180_000,
      sandbox: { backend: dockerSandboxBackend({ image: IMAGE, namePrefix: prefix }), outputDir: "out", timeoutMs: 120_000 } });
    const stop = new AbortController();
    const running = handle.run({ task: "Sleep.", signal: stop.signal });
    for (let i = 0; i < 240 && containers().length === 0; i++) await new Promise((r) => setTimeout(r, 250));
    expect(containers()).toHaveLength(1);
    const startedAt = Date.now();
    stop.abort(new Error("stop"));
    const result = await within(running, 15_000, "cancel");
    expect(result.status).toBe("canceled");
    expect(await noContainers(15_000)).toBe(true);
    const cancelSeconds = (Date.now() - startedAt) / 1000;
    expect(cancelSeconds).toBeLessThan(30);
    expect(await readdir(root)).not.toContain("out");
    await handle.close();

    const timed = await createOmegaAgent({ provider: functionModel({ respond: (request, { call: n }) => n === 1 ? { toolCalls: [call("s", "sandbox_shell", { command: "sleep 300" })] } : toolText(request, "s") }),
      workspaceRoot: root, approval: () => true, toolTimeoutMs: 120_000, maxDurationMs: 180_000,
      sandbox: { backend: dockerSandboxBackend({ image: IMAGE, namePrefix: prefix }), outputDir: "out", timeoutMs: 3_000 } });
    const timedResult = await timed.run("Sleep past the limit.");
    expect(JSON.parse(timedResult.output)).toMatchObject({ timedOut: true });
    expect(await noContainers(15_000)).toBe(true);
    await timed.close();
  }, 240_000);
});
