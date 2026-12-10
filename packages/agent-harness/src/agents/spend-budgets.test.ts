import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { createOmegaAgent } from "./create.js";
import { sessionPaths } from "./session-store.js";
import type { CreateOmegaAgentOptions, OmegaAgentEvent } from "./types.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function workspace() { const root = await realpath(await mkdtemp(path.join(tmpdir(), "agents-spend-"))); roots.push(root); return root; }
const prices = { metered: { inputPerMillionUsd: 1, outputPerMillionUsd: 2, cacheReadPerMillionUsd: 0.5 } };
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
function model(respond: (request: ModelRequest, n: number) => ModelResponse | Promise<ModelResponse>, id = "metered") {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = { id, supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 },
    async generate(request) { requests.push(request); return respond(request, requests.length); } };
  return { provider, requests };
}
const delegate = (id: string, target = "reader") => ({ id, name: "omega_delegate", arguments: { agent: target, task: "Read the evidence" } });
const specialists = { subagents: [{ name: "reader", description: "Read", instructions: "Read only", tools: [] }] };
async function options(provider: ModelProvider, rest: Partial<CreateOmegaAgentOptions> = {}): Promise<CreateOmegaAgentOptions> {
  return { provider, workspaceRoot: await workspace(), ...rest };
}

describe("aggregate token and USD budgets", () => {
  it("accounts input, visible output, reasoning and cache prices exactly once", async () => {
    const m = model(() => ({ content: "done", usage: { inputTokens: 10, outputTokens: 3, reasoningTokens: 2, totalTokens: 15, cacheReadInputTokens: 4 } }));
    const app = await createOmegaAgent(await options(m.provider, { maxTokens: 100, maxUsd: 1, priceTable: prices }));
    const result = await app.run("go");
    expect(result.status).toBe("completed");
    expect(result.spend).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    expect(result.spend?.usd).toBeCloseTo(0.000018, 12);
    expect(m.requests[0]?.maxOutputTokens).toBe(90);
    await app.close();
  });

  it.each(["tokens", "usd"] as const)("shares %s exhaustion between parent and child, with a typed stop event", async (dimension) => {
    const m = model((request) => ({ content: "", usage,
      toolCalls: [delegate(request.agent.id === "omega-agents-main" ? "parent" : "child")] }));
    const app = await createOmegaAgent(await options(m.provider, { delegation: specialists, priceTable: prices,
      ...(dimension === "tokens" ? { maxTokens: 25 } : { maxUsd: 0.00003 }) }));
    const events: OmegaAgentEvent[] = [];
    for await (const event of app.stream("delegate")) events.push(event);
    const result = events.findLast((e) => e.type === "finish")!;
    expect(result.type).toBe("finish");
    if (result.type !== "finish") throw new Error("missing finish");
    expect(result.result.status).toBe("budget_exhausted");
    expect(result.result.budget?.dimension).toBe(dimension);
    expect(result.result.spend?.totalTokens).toBe(15);
    expect(m.requests).toHaveLength(1);
    expect(events.some((e) => e.type === "budget" && e.budget.dimension === dimension)).toBe(true);
    expect(result.result.delegations?.[0]?.status).toBe("budget_exhausted");
    await app.close();
  });

  it.each(["tokens", "usd"] as const)("charges child usage to the parent so returning from delegation cannot reset the %s ledger", async (dimension) => {
    const m = model((_request, n) => n === 1 ? { content: "", toolCalls: [delegate("d")], usage } : { content: "child done", usage });
    const app = await createOmegaAgent(await options(m.provider, { delegation: specialists, priceTable: prices,
      ...(dimension === "tokens" ? { maxTokens: 35 } : { maxUsd: 0.00005 }) }));
    const result = await app.run("delegate");
    expect(result.status).toBe("budget_exhausted");
    expect(m.requests).toHaveLength(2);
    expect(result.budget?.dimension).toBe(dimension);
    expect(result.delegations?.[0]?.status).toBe("completed");
    expect(result.spend).toMatchObject({ inputTokens: 20, outputTokens: 10, totalTokens: 30 });
    expect(result.spend?.usd).toBeCloseTo(0.00004, 12);
    await app.close();
  });

  it("refuses unknown pricing before the provider is called", async () => {
    const m = model(() => ({ content: "must not run", usage }), "unpriced");
    const app = await createOmegaAgent(await options(m.provider, { maxUsd: 1 }));
    const result = await app.run("go");
    expect(result.status).toBe("budget_exhausted");
    expect(result.error).toMatch(/no price|price-table/i);
    expect(result.budget?.reason).toMatch(/no price|price-table/i);
    expect(m.requests).toHaveLength(0);
    expect(result.budget?.dimension).toBe("usd");
    await app.close();
  });

  it("refuses missing hard-budget capability rather than pretending to enforce a ceiling", async () => {
    const m = model(() => ({ content: "must not run", usage }));
    const { hardBudget: _unused, ...provider } = m.provider;
    const app = await createOmegaAgent(await options(provider, { maxTokens: 100, priceTable: prices }));
    const result = await app.run("go");
    expect(result.status).toBe("budget_exhausted");
    expect(result.budget?.dimension).toBe("capability");
    expect(m.requests).toHaveLength(0);
    await app.close();
  });

  it("persists spent totals across handle restart and new tasks in the same durable session", async () => {
    const root = await workspace();
    const first = model(() => ({ content: "one", usage }));
    const config = { workspaceRoot: root, maxTokens: 25, priceTable: prices };
    const a = await createOmegaAgent({ ...config, provider: first.provider });
    expect((await a.run({ task: "first", sessionId: "budget" })).status).toBe("completed");
    await a.close();
    const second = model(() => ({ content: "must not run", usage }));
    const b = await createOmegaAgent({ ...config, provider: second.provider });
    const result = await b.run({ task: "second", sessionId: "budget" });
    expect(result.status).toBe("budget_exhausted");
    expect(result.spend?.totalTokens).toBe(15);
    expect(second.requests).toHaveLength(0);
    expect(JSON.parse(await readFile(sessionPaths(root, "budget").state, "utf8")).spend.totalTokens).toBe(15);
    await b.close();
  });

  it("keeps the original budget and spending across durable approval resume", async () => {
    const root = await workspace();
    const m = model(() => ({ content: "", usage, toolCalls: [{ id: "write", name: "file_write", arguments: { path: "out.txt", content: "ok" } }] }));
    const a = await createOmegaAgent({ provider: m.provider, workspaceRoot: root, maxTokens: 25, priceTable: prices, durableApprovals: true });
    const pending = await a.run({ task: "write", sessionId: "resume" });
    expect(pending.status).toBe("suspended");
    await a.close();
    const next = model(() => ({ content: "must not run", usage }));
    const b = await createOmegaAgent({ provider: next.provider, workspaceRoot: root, maxTokens: 10000, priceTable: prices, durableApprovals: true });
    const result = await b.run({ sessionId: "resume", resume: { approvalId: pending.pendingApproval!.approvalId, decisions: { write: true } } });
    expect(result.status).toBe("budget_exhausted");
    expect(result.budget).toMatchObject({ dimension: "tokens", limit: 25, completedWrites: ["file_write:write"], uncertainWrites: [] });
    expect(next.requests).toHaveLength(0);
    expect(result.spend?.totalTokens).toBe(15);
    expect(await readFile(path.join(root, "out.txt"), "utf8")).toBe("ok");
    await b.close();
  });

  it("does not execute tool side effects from a provider response that exceeded its cap", async () => {
    const root = await workspace();
    const m = model(() => ({ content: "", usage: { inputTokens: 10, outputTokens: 100, totalTokens: 110 },
      toolCalls: [{ id: "w", name: "file_write", arguments: { path: "no.txt", content: "no" } }] }));
    const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: root, maxTokens: 25, priceTable: prices, approval: () => true });
    const result = await app.run("go");
    expect(result.status).toBe("budget_exhausted");
    expect(result.spend?.totalTokens).toBe(110);
    expect(result.budget).toMatchObject({ completedWrites: [], uncertainWrites: [] });
    await expect(readFile(path.join(root, "no.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await app.close();
  });

  it("charges a missing usage response conservatively, never as free", async () => {
    const m = model(() => ({ content: "done" }));
    const app = await createOmegaAgent(await options(m.provider, { maxTokens: 25, priceTable: prices }));
    const result = await app.run("go");
    expect(result.spend?.totalTokens).toBe(25);
    expect(result.spend?.usd).toBeCloseTo(0.00004, 12);
    await app.close();
  });

  it.each([{ maxTokens: -1 }, { maxTokens: 1.5 }, { maxUsd: Number.NaN }, { maxUsd: -1 }, { maxUsd: 1, priceTable: null as never }])("rejects invalid budget configuration %j", async (limits) => {
    const m = model(() => ({ content: "done", usage }));
    await expect(createOmegaAgent(await options(m.provider, limits))).rejects.toThrow(/maxTokens|maxUsd|priceTable/);
    expect(m.requests).toHaveLength(0);
  });
});
