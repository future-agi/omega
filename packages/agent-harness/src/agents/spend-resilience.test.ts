import { spawn, execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { OMEGA_MODEL_PROVIDER_PHYSICAL_MAP, type ModelProvider, type ModelRequest, type ModelResponse } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import { observeOmegaAgent } from "./observe.js";
import { sessionPaths } from "./session-store.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function workspace() { const root = await realpath(await mkdtemp(path.join(tmpdir(), "agents-spend-resilience-"))); roots.push(root); return root; }
const prices = { metered: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } };
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
function model(respond: (request: ModelRequest, n: number) => ModelResponse | Promise<ModelResponse>) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = { id: "metered", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 },
    async generate(request) { requests.push(request); return respond(request, requests.length); } };
  return { provider, requests };
}
const delegate = (id: string) => ({ id, name: "omega_delegate", arguments: { agent: "reader", task: "Read" } });
const specialist = { name: "reader", description: "Read", instructions: "Read only", tools: ["omega_delegate"] };

describe("spend budget propagation and crash boundaries", () => {
  it.each(["ephemeral", "local"] as const)("reserves atomically across concurrent children with %s persistence", async (persistence) => {
    const m = model((request, n) => n === 1 ? { content: "", usage, toolCalls: [delegate("a"), delegate("b")] }
      : new Promise((_resolve, reject) => request.signal!.addEventListener("abort", () => reject(request.signal!.reason), { once: true })));
    const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), persistence, maxTokens: 35, priceTable: prices, maxDurationMs: 10_000,
      delegation: { subagents: [{ ...specialist, tools: [] }], maxConcurrent: 2 } });
    const result = await app.run("delegate twice");
    expect(result.status).toBe("budget_exhausted");
    expect(result.budget?.dimension).toBe("tokens");
    // Local persistence awaits the reservation before dispatch. A concurrent refusal can abort that
    // admitted call while its durable write is pending, so it may never enter the provider. Either
    // ordering must admit at most one child and retain the complete conservative reservation.
    if (persistence === "ephemeral") expect(m.requests).toHaveLength(2);
    else expect(m.requests.length).toBeGreaterThanOrEqual(1);
    expect(m.requests.length).toBeLessThanOrEqual(2);
    expect(result.spend?.totalTokens).toBe(35);
    await app.close();
  }, 30_000);

  it("keeps a single ledger at every nested delegation depth", async () => {
    const m = model((_request, n) => n < 3 ? { content: "", usage, toolCalls: [delegate(`d${n}`)] } : { content: "nested done", usage });
    const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), maxTokens: 45, priceTable: prices,
      delegation: { subagents: [specialist], maxDepth: 3, maxConcurrent: 1 } });
    const result = await app.run("delegate recursively");
    expect(result.status).toBe("budget_exhausted");
    expect(m.requests).toHaveLength(3);
    expect(result.spend?.totalTokens).toBe(45);
    expect(result.delegations?.some((d) => d.depth === 2 && d.status === "completed")).toBe(true);
    await app.close();
  });

  it("counts compaction's provider request in the same ledger and reports the stop through observation", async () => {
    const m = model((request, n) => request.metadata?.purpose === "omega-agents-compaction" ? { content: "Earlier listings were empty.", usage }
      : n < 10 ? { content: "", usage, toolCalls: [{ id: `r${n}`, name: "file_list", arguments: { path: "." } }] } : { content: "done", usage });
    const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), maxTokens: 110, priceTable: prices,
      context: { compaction: { atMessages: 12, keepRecentMessages: 4 } } });
    const events = [];
    for await (const event of observeOmegaAgent(app, "list repeatedly")) events.push(event);
    expect(m.requests).toHaveLength(7);
    expect(m.requests.filter((r) => r.metadata?.purpose === "omega-agents-compaction")).toHaveLength(1);
    expect(events.find((e) => e.kind === "run.budget")?.data).toMatchObject({ dimension: "tokens", used: 105 });
    expect(events.at(-1)?.data).toMatchObject({ status: "budget_exhausted", spend: { totalTokens: 105 } });
    await app.close();
  });

  it("meters physical attempts inside a declared composite provider rather than its synthetic model id", async () => {
    const leaf = model(() => ({ content: "done", usage }));
    const wrap = (physical: ModelProvider): ModelProvider => ({ ...physical, id: "composite-unpriced",
      [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: (map) => wrap(map(physical)), generate: (request) => physical.generate(request) });
    const app = await createOmegaAgent({ provider: wrap(leaf.provider), workspaceRoot: await workspace(), maxUsd: 1, priceTable: prices });
    const result = await app.run("go");
    expect(result.status).toBe("completed");
    expect(result.spend?.usd).toBeCloseTo(0.00002, 12);
    expect(leaf.requests).toHaveLength(1);
    await app.close();
  });

  it("stream completion settles once, not once per usage-bearing event", async () => {
    let calls = 0;
    const m = model(() => { throw new Error("generate must not be called"); });
    const provider: ModelProvider = { ...m.provider, async *stream() {
      calls++;
      yield { kind: "model.stream.started" as const };
      yield { kind: "model.stream.delta" as const, content: "done" };
      yield { kind: "model.stream.completed" as const, response: { content: "done", usage } };
    } };
    const app = await createOmegaAgent({ provider, workspaceRoot: await workspace(), maxTokens: 100, priceTable: prices });
    const result = await app.run("go");
    expect(result.status).toBe("completed");
    expect(calls).toBe(1);
    expect(result.spend?.totalTokens).toBe(15);
    await app.close();
  });

  it("refuses corrupted or missing persisted spend before sending a new request", async () => {
    const root = await workspace();
    const m = model(() => ({ content: "done", usage }));
    const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: root, maxTokens: 100, priceTable: prices });
    await app.run({ task: "go", sessionId: "damaged" });
    const file = sessionPaths(root, "damaged").state;
    const original = JSON.parse(await readFile(file, "utf8"));
    for (const spend of [undefined, { inputTokens: 1, outputTokens: 1, totalTokens: 0, usd: 0 }]) {
      await writeFile(file, JSON.stringify({ ...original, spend }));
      const before = await readFile(file, "utf8");
      await expect(app.run({ task: "again", sessionId: "damaged" })).rejects.toMatchObject({ code: "corrupt" });
      expect(await readFile(file, "utf8")).toBe(before);
    }
    expect(m.requests).toHaveLength(1);
    await app.close();
  });
});

// Real fresh processes import the BUILT facade; no transpiler, remote server, credentials or model.
const agents = new URL("../../dist/agents/index.js", import.meta.url).href;
const childSource = `
import { createOmegaAgent } from ${JSON.stringify(agents)};
const [root, mode] = process.argv.slice(1);
let calls = 0;
const provider = { id: 'metered', supports: ['text'], billing: 'paid', honorsMaxOutputTokens: true,
  hardBudget: { estimateInputTokens: () => 10 },
  async generate() {
    calls++;
    if (mode === 'hold') { console.log('entered'); return new Promise(() => {}); }
    return { content: 'done', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  }
};
const app = await createOmegaAgent({ provider, workspaceRoot: root, maxTokens: 25, durableApprovals: true,
  priceTable: { metered: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } } });
if (mode === 'reconcile') await app.reconcile({ sessionId: 'process', outcomes: {} });
try { const result = await app.run({ task: 'go', sessionId: 'process' }); console.log(JSON.stringify({ status: result.status, spend: result.spend, calls })); }
finally { await app.close(); }
`;
const exec = promisify(execFile);
async function runChild(root: string, mode: string) {
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", childSource, root, mode],
    { env: { PATH: path.dirname(process.execPath), HOME: root }, timeout: 30_000 });
  return JSON.parse(stdout.trim());
}

describe("durable spend across actual process death", () => {
  it("retains exact settled totals in the next process", async () => {
    const root = await workspace();
    expect(await runChild(root, "run")).toMatchObject({ status: "completed", spend: { totalTokens: 15 }, calls: 1 });
    expect(await runChild(root, "run")).toMatchObject({ status: "budget_exhausted", spend: { totalTokens: 15 }, calls: 0 });
  }, 60_000);

  it("persists a reservation before dispatch and keeps it after SIGKILL and explicit reconciliation", async () => {
    const root = await workspace();
    const child = spawn(process.execPath, ["--input-type=module", "-e", childSource, root, "hold"],
      { env: { PATH: path.dirname(process.execPath), HOME: root }, stdio: ["ignore", "pipe", "pipe"] });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.on("data", (chunk) => { if (String(chunk).includes("entered")) resolve(); });
        child.once("exit", () => reject(new Error(stderr || "child exited before provider entry")));
      });
      const stored = JSON.parse(await readFile(sessionPaths(root, "process").state, "utf8"));
      expect(stored.spend).toMatchObject({ inputTokens: 10, outputTokens: 15, totalTokens: 25 });
    } finally { child.kill("SIGKILL"); await closed; }
    expect(await runChild(root, "reconcile")).toMatchObject({ status: "budget_exhausted", spend: { totalTokens: 25 }, calls: 0 });
  }, 60_000);
});
