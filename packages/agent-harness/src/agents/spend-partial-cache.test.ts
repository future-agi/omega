import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ModelUsage } from "@omega/core";
// Public, built entry point: these exercise the persisted application budget, not a helper mock.
import { createOmegaAgent } from "../../dist/agents/index.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function workspace() { const root = await realpath(await mkdtemp(path.join(tmpdir(), "agents-partial-cache-"))); roots.push(root); return root; }
const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 1, cacheReadPerMillionUsd: 100, cacheWritePerMillionUsd: 100 };
function model(respond: (request: ModelRequest, call: number) => ModelResponse) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = { id: "cache-meter", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 },
    async generate(request) { requests.push(request); return respond(request, requests.length); } };
  return { provider, requests };
}

// Exact independent verifier probe: truthful 10-input bound, five actual output tokens, partial usage.
it.each(["cacheReadInputTokens", "cacheWriteInputTokens"] as const)("verifier: total-only %s survives session continuation", async (field) => {
  const m = model((request) => {
    expect(request.maxOutputTokens).toBeGreaterThanOrEqual(5);
    return { content: "done", usage: { totalTokens: 15, [field]: 10 } };
  });
  const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), maxUsd: 0.0015,
    priceTable: { "cache-meter": price } });
  try {
    const first = await app.run({ task: "one", sessionId: "partial" });
    const second = await app.run({ task: "two", sessionId: "partial" });
    expect(first.status).toBe("completed");
    expect(first.spend?.usd).toBeGreaterThanOrEqual(0.001005 - 1e-12);
    expect(first.spend?.inputTokens).toBeGreaterThanOrEqual(10);
    expect(second.status).toBe("budget_exhausted");
    expect(m.requests).toHaveLength(1);
  } finally { await app.close(); }
});

const partialCases: { name: string; usage: ModelUsage; floor: number }[] = [
  { name: "mixed cache lower bounds", usage: { totalTokens: 15, cacheReadInputTokens: 4, cacheWriteInputTokens: 6 }, floor: 0.001005 },
  { name: "inferred input at the premium tariff", usage: { totalTokens: 15, outputTokens: 5 }, floor: 0.001005 },
  { name: "inferred input with one known cache component", usage: { totalTokens: 15, outputTokens: 5, cacheReadInputTokens: 4 }, floor: 0.001005 },
  { name: "total without any split", usage: { totalTokens: 15 }, floor: 0.001005 },
  { name: "unexplained total after a reported split", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 15 }, floor: 0.00051 }
];
it.each(partialCases)("partial usage charges $name conservatively across a durable restart", async ({ usage, floor }) => {
  const m = model(() => ({ content: "done", usage }));
  const config = { provider: m.provider, workspaceRoot: await workspace(), maxUsd: 0.0015,
    priceTable: { "cache-meter": price } };
  const app = await createOmegaAgent(config);
  let firstUsd: number | undefined;
  try {
    const first = await app.run({ task: "one", sessionId: "restart" });
    expect(first.status).toBe("completed");
    firstUsd = first.spend?.usd;
    expect(firstUsd).toBeGreaterThanOrEqual(floor - 1e-12);
  } finally { await app.close(); }
  const restarted = await createOmegaAgent(config);
  try {
    const second = await restarted.run({ task: "two", sessionId: "restart" });
    expect(second.status).toBe("budget_exhausted");
    expect(second.spend?.usd).toBe(firstUsd);
    expect(m.requests).toHaveLength(1);
  } finally { await restarted.close(); }
});

it("aggregates partial cache charges from the parent and a completed child before the next parent call", async () => {
  const m = model((_request, call) => ({ content: call === 1 ? "" : "done",
    usage: { totalTokens: 15, cacheReadInputTokens: 4, cacheWriteInputTokens: 6 },
    ...(call === 1 ? { toolCalls: [{ id: "d", name: "omega_delegate", arguments: { agent: "reader", task: "read" } }] } : {}) }));
  const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), maxUsd: 0.0031,
    priceTable: { "cache-meter": price },
    delegation: { subagents: [{ name: "reader", description: "Read", instructions: "Read only", tools: [] }] } });
  try {
    const result = await app.run("delegate");
    expect(result.status).toBe("budget_exhausted");
    expect(result.delegations?.[0]?.status).toBe("completed");
    expect(m.requests).toHaveLength(2);
    expect(result.spend?.usd).toBeGreaterThanOrEqual(0.00201 - 1e-12);
    expect(result.spend?.totalTokens).toBe(30);
  } finally { await app.close(); }
});

it("keeps mixed cache and reasoning lower bounds when visible output was not reported", async () => {
  const m = model(() => ({ content: "done", usage: { totalTokens: 15, reasoningTokens: 5, cacheReadInputTokens: 4 } }));
  const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), maxUsd: 0.005,
    priceTable: { "cache-meter": { ...price, outputPerMillionUsd: 200 } } });
  try {
    const result = await app.run("go");
    expect(result.status).toBe("completed");
    expect(result.spend?.usd).toBeGreaterThanOrEqual(0.0026 - 1e-12);
    expect(result.spend?.inputTokens).toBeGreaterThanOrEqual(4);
    expect(result.spend?.outputTokens).toBeGreaterThanOrEqual(11);
    expect(m.requests).toHaveLength(1);
  } finally { await app.close(); }
});

it("refuses an unknown price before any partial-usage provider can be dispatched", async () => {
  const m = model(() => ({ content: "unreachable", usage: { totalTokens: 15, cacheReadInputTokens: 10 } }));
  const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), maxUsd: 1, priceTable: {} });
  try {
    const result = await app.run("go");
    expect(result.status).toBe("budget_exhausted");
    expect(m.requests).toHaveLength(0);
    expect(result.spend?.usd).toBe(0);
  } finally { await app.close(); }
});
