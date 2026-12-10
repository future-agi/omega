import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOmegaAgentMemoryGate, MemoryScopeStore, resolveMemoryOptions } from "./memory.js";
const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const standalone = path.join(repo, "packages/agent-harness/dist/omega-agents-cli.js");
const dirs: string[] = [];
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-agents-cli-")); dirs.push(dir); await mkdir(path.join(dir, "home"));
  return { dir, env: { PATH: path.dirname(process.execPath), HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "home"), GIT_CONFIG_GLOBAL: path.join(dir, "empty-gitconfig") } };
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true }))); });
it("runs the actual CLI keylessly, requires model/workspace, and streams", async () => {
  const bin = standalone;
  const { dir, env } = await fixture(); const prefix: string[] = [];
  const help = await exec(process.execPath, [bin, ...prefix, "--help"], { env }); expect(help.stdout).toContain("--max-model-calls");
  for (const argv of [["run", "hello", "--workspace", dir], ["run", "hello", "--model", "echo"]]) {
    await expect(exec(process.execPath, [bin, ...prefix, ...argv], { env })).rejects.toMatchObject({ code: 2 });
  }
  const result = await exec(process.execPath, [bin, ...prefix, "run", "hello plumbing", "--model", "echo", "--workspace", dir, "--json"], { env });
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "completed", output: "Echo: hello plumbing", modelCalls: 1, toolCalls: 0 });
  const stream = await exec(process.execPath, [bin, ...prefix, "run", "hello events", "--model", "echo", "--workspace", dir, "--stream"], { env });
  const events = stream.stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(events.some((e) => e.type === "model")).toBe(true); expect(events.at(-1).type).toBe("finish");
}, 90_000);

it("opts out of implicit FI tracing with synthetic keys while preserving local evidence and legacy per-instance tracing", async () => {
  const { dir, env } = await fixture(); const posts: string[] = [];
  const server = createServer((request, response) => { let body = ""; request.setEncoding("utf8"); request.on("data", (chunk) => { body += chunk; }); request.on("end", () => { posts.push(body); response.writeHead(200, { "content-type": "application/json" }); response.end("{}"); }); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No loopback address");
  const core = pathToFileURL(path.join(repo, "packages/core/dist/index.js")).href;
  const agents = pathToFileURL(path.join(repo, "packages/agent-harness/dist/agents/index.js")).href;
  const childEnv = { ...env, FI_API_KEY: "synthetic-phase1-api", FI_SECRET_KEY: "synthetic-phase1-secret", FI_BASE_URL: `http://127.0.0.1:${address.port}` };
  try {
    const local = await exec(process.execPath, ["--input-type=module", "-e", `
      import { createOmegaAgent } from ${JSON.stringify(agents)};
      import { InMemoryTraceSink, closeFutureAgiTracing } from ${JSON.stringify(core)};
      const trace = new InMemoryTraceSink();
      const h = await createOmegaAgent({ model: 'echo', workspaceRoot: ${JSON.stringify(dir)}, trace });
      const r = await h.run('local evidence'); await h.close(); await closeFutureAgiTracing();
      console.log(JSON.stringify({ status: r.status, local: trace.events.length, captured: r.traceEvents.length }));
    `], { env: childEnv });
    expect(JSON.parse(local.stdout)).toMatchObject({ status: "completed" });
    expect(JSON.parse(local.stdout).local).toBeGreaterThan(0); expect(JSON.parse(local.stdout).captured).toBeGreaterThan(0);
    expect(posts).toEqual([]);
    const legacy = await exec(process.execPath, ["--input-type=module", "-e", `
      import { createOmega, agent, InMemoryTraceSink, closeFutureAgiTracing } from ${JSON.stringify(core)};
      const spec = agent({ id: 'trace-control', name: 'trace-control', model: 'echo', instructions: 'Echo' });
      const trace = new InMemoryTraceSink();
      const off = createOmega({ agents: [spec], trace, autoTracing: false });
      if (off.runtime.trace !== trace) throw new Error('Explicit sink lost');
      await off.run('private local');
      const legacy = createOmega({ agents: [spec] });
      await legacy.run('positive legacy control'); await closeFutureAgiTracing();
      console.log(JSON.stringify({ local: trace.events.length }));
    `], { env: childEnv });
    expect(JSON.parse(legacy.stdout).local).toBeGreaterThan(0); expect(posts.length).toBeGreaterThan(0);
    expect(posts.join("\n")).not.toContain("private local");
  } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
}, 20_000);

it("forwards the opt-in battery flags (echo proves plumbing only) and refuses --memory without --session", async () => {
  const { dir, env } = await fixture();
  await expect(exec(process.execPath, [standalone, "run", "hello", "--model", "echo", "--workspace", dir, "--memory", "notes"], { env }))
    .rejects.toMatchObject({ code: 2, stderr: expect.stringMatching(/--memory requires --session/) });
  const result = await exec(process.execPath, [standalone, "run", "hello batteries", "--model", "echo", "--workspace", dir, "--json",
    "--session", "s1", "--compact", "--offload", "--memory", "notes"], { env });
  const parsed = JSON.parse(result.stdout);
  expect(parsed).toMatchObject({ status: "completed", session: { id: "s1", durable: true }, context: { compactions: 0, summarizerCalls: 0, offloaded: 0 } });
  const status = Object.fromEntries(parsed.capabilities.map((c: { name: string; status: string }) => [c.name, c.status]));
  expect(status).toMatchObject({ "context compaction": "configured", "output offload": "configured", "long-term memory": "configured", "delegation and handoffs": "unavailable" });
  const tools = (await exec(process.execPath, [standalone, "--help"], { env })).stdout;
  expect(tools).toMatch(/--compact[\s\S]*--offload[\s\S]*--memory <scope>/);
}, 20_000);

it("--memory-max-bytes sets the memory cap: an over-cap scope is refused naming memory.maxBytes, and raising the cap continues the session", async () => {
  const { dir, env } = await fixture();
  const run = (...extra: string[]) => exec(process.execPath, [standalone, "run", "hello memory", "--model", "echo", "--workspace", dir, "--json",
    "--session", "s1", "--memory", "notes", ...extra], { env });
  expect(JSON.parse((await exec(process.execPath, [standalone, "run", "hello", "--model", "echo", "--workspace", dir, "--session", "auto-cap", "--memory-max-bytes", "64000", "--json"], { env })).stdout))
    .toMatchObject({ status: "completed", session: { id: "auto-cap", durable: true } });
  await expect(run("--memory-max-bytes", "64k")).rejects.toMatchObject({ code: 2, stderr: expect.stringMatching(/--memory-max-bytes requires an integer/) });
  await expect(run("--memory-max-bytes", "100")).rejects.toMatchObject({ code: 2, stderr: expect.stringMatching(/memory\.maxBytes must be an integer in 64000\.\.256000000/) });
  expect(JSON.parse((await run()).stdout)).toMatchObject({ status: "completed", session: { id: "s1", durable: true } });
  // Fill the scope past 64,000 bytes under a larger cap (the SDK's write path; deterministic content).
  const store = await MemoryScopeStore.open(dir, resolveMemoryOptions({ scope: "notes", gate: createOmegaAgentMemoryGate(), maxBytes: 200_000 })!, "s1");
  for (let n = 0; n < 6; n++) await store.remember(`N${n} ${"\u8bb0\u5fc6\u6d4b\u8bd5".repeat(490)}`, [], "s1", undefined);
  const refused = await run("--memory-max-bytes", "64000").then(() => undefined, (error: { code: number; stderr: string }) => error);
  expect(refused?.code).toBe(2);
  expect(refused?.stderr).toMatch(/above memory\.maxBytes 64000/);
  expect(refused?.stderr).toMatch(/Raise memory\.maxBytes \(CLI --memory-max-bytes\)/);
  expect(refused?.stderr).not.toMatch(/maxSessionBytes/);
  expect(JSON.parse((await run("--memory-max-bytes", "200000")).stdout)).toMatchObject({ status: "completed", session: { id: "s1", durable: true, restoredMessages: 2 } });
  expect((await exec(process.execPath, [standalone, "--help"], { env })).stdout).toMatch(/--memory-max-bytes <n>/);
}, 90_000);
