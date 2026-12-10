import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// Real separate processes against the BUILT packages: a host process is SIGKILLed mid-call, so nothing in it
// can clean up. What it started must still stop: the MCP server sees stdin close, the container its own limit.
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const agents = pathToFileURL(path.join(repo, "packages/agent-harness/dist/agents/index.js")).href;
const testing = pathToFileURL(path.join(repo, "packages/core/dist/testing.js")).href;
const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-records-server.mjs", import.meta.url));
const HOST = `
import { createOmegaAgent, dockerSandboxBackend } from ${JSON.stringify(agents)};
import { functionModel } from ${JSON.stringify(testing)};
const c = JSON.parse(process.env.CHILD_CONFIG);
const out = (line) => process.stdout.write(JSON.stringify(line) + "\\n");
const tool = c.mode === "mcp" ? { id: "s", name: "mcp_records_slow_lookup", arguments: { id: "a1" } } : { id: "s", name: "sandbox_shell", arguments: { command: "sleep 900" } };
const provider = functionModel({ respond: () => { out({ kind: "model" }); return { toolCalls: [tool] }; } });
const handle = await createOmegaAgent({ provider, workspaceRoot: c.root, approval: () => true, toolTimeoutMs: 120000, maxDurationMs: 180000,
  ...(c.mode === "mcp" ? { mcp: { servers: [{ name: "records", command: process.execPath, args: c.serverArgs, readOnlyTools: ["slow_lookup"] }] } }
    : { sandbox: { backend: dockerSandboxBackend({ image: c.image, namePrefix: c.prefix }), outputDir: "out", timeoutMs: c.timeoutMs } }) });
out({ kind: "result", result: await handle.run("Hold.") });
`;
const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return check();
}
function host(config: Record<string, unknown>): { child: ChildProcess; lines: Record<string, unknown>[] } {
  const child = spawn(process.execPath, ["--input-type=module", "-e", HOST], { env: { ...process.env, CHILD_CONFIG: JSON.stringify(config) }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const lines: Record<string, unknown>[] = [];
  createInterface({ input: child.stdout! }).on("line", (line) => { try { lines.push(JSON.parse(line) as Record<string, unknown>); } catch { /* not ours */ } });
  child.stderr!.resume();
  return { child, lines };
}

describe("Omega Agents Phase 3 lifecycle when the host process is killed", () => {
  it("an MCP server exits when its host is SIGKILLed during a call", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-p3-proc-"))); dirs.push(root);
    const state = path.join(root, "state.json"), log = path.join(root, "log.jsonl");
    await writeFile(state, JSON.stringify({ records: { a1: "alpha" } }));
    const { child } = host({ mode: "mcp", root, serverArgs: [FIXTURE, state, log] });
    const lines = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(await until(async () => (await lines()).some((l) => l.kind === "call"), 30_000)).toBe(true);
    const pid = (await lines()).find((l) => l.kind === "start")!.pid as number;
    expect(alive(pid)).toBe(true);
    child.kill("SIGKILL");
    expect(await until(() => !alive(pid), 5_000)).toBe(true);
    expect((await lines()).some((l) => l.kind === "stdin-closed")).toBe(true);
  }, 60_000);

  it.skipIf(process.env.OMEGA_AGENTS_DOCKER_TESTS !== "1")("a sandbox container stops at its own limit when its host is SIGKILLed", async () => {
    const base = process.env.OMEGA_AGENTS_DOCKER_TEST_DIR ?? homedir(); await mkdir(base, { recursive: true });
    const root = await realpath(await mkdtemp(path.join(base, "omega-agents-docker-proc-"))); dirs.push(root);
    const prefix = `oa3p-${randomBytes(3).toString("hex")}`;
    const names = () => spawnSync("docker", ["ps", "-a", "--filter", `name=${prefix}`, "--format", "{{.Names}}"], { encoding: "utf8", timeout: 30_000 }).stdout.trim().split("\n").filter(Boolean);
    try {
      const { child } = host({ mode: "docker", root, image: process.env.OMEGA_AGENTS_DOCKER_IMAGE ?? "alpine:3.21", prefix, timeoutMs: 4_000 });
      expect(await until(() => names().length === 1, 60_000)).toBe(true);
      const killedAt = Date.now();
      child.kill("SIGKILL");
      // The in-container limit (timeoutMs + 1 s) ends the 900 s command; --rm removes the container. The bound is
      // loose because each `docker ps` poll can take seconds on a loaded host; without the limit it would run 900 s.
      expect(await until(() => names().length === 0, 120_000)).toBe(true);
      expect((Date.now() - killedAt) / 1000).toBeLessThan(180);
    } finally { for (const name of names()) spawnSync("docker", ["rm", "-f", name], { timeout: 30_000 }); }
  }, 300_000);
});
