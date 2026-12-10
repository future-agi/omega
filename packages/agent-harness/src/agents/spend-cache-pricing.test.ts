import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, OmegaModelPrice } from "@omega/core";
// Exercise the built public application entry point, not the budget helper in isolation.
import { createOmegaAgent } from "../../dist/agents/index.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function workspace() { const root = await realpath(await mkdtemp(path.join(tmpdir(), "agents-cache-price-"))); roots.push(root); return root; }
const basePrice = { inputPerMillionUsd: 1, outputPerMillionUsd: 1 };
const fields = ["cacheReadPerMillionUsd", "cacheWritePerMillionUsd"] as const;
function model(respond: (request: ModelRequest) => ModelResponse) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = { id: "cache-meter", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 },
    async generate(request) { requests.push(request); return respond(request); } };
  return { provider, requests };
}

it.each(fields)("refuses the premium %s tariff before the physical call", async (field) => {
  const m = model(() => ({ content: "done", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15,
    ...(field === "cacheReadPerMillionUsd" ? { cacheReadInputTokens: 10 } : { cacheWriteInputTokens: 10 }) } }));
  const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), maxUsd: 0.00002,
    priceTable: { "cache-meter": { ...basePrice, [field]: 100 } } });
  try {
    const result = await app.run("go");
    expect(result.status).toBe("budget_exhausted");
    expect(result.budget?.dimension).toBe("usd");
    expect(m.requests).toHaveLength(0);
    expect(result.spend?.usd).toBe(0);
  } finally { await app.close(); }
});

for (const field of fields) {
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, null, "1"])(
    `rejects invalid ${field}=%s at factory creation without dispatch`, async (rate) => {
      const m = model(() => ({ content: "must not run" }));
      let app: Awaited<ReturnType<typeof createOmegaAgent>> | undefined;
      try {
        await expect((async () => {
          app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), maxUsd: 1,
            priceTable: { "cache-meter": { ...basePrice, [field]: rate } as OmegaModelPrice } });
        })()).rejects.toThrow(/price|cache|finite/i);
        expect(m.requests).toHaveLength(0);
      } finally { await app?.close(); }
    });
}

it("reserves the premium tariff, settles actual cache usage, and retains it across session restart", async () => {
  const m = model(() => ({ content: "done", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheWriteInputTokens: 10 } }));
  const config = { provider: m.provider, workspaceRoot: await workspace(), maxUsd: 0.001021,
    priceTable: { "cache-meter": { ...basePrice, cacheReadPerMillionUsd: 0, cacheWritePerMillionUsd: 100 } } };
  const app = await createOmegaAgent(config);
  try {
    const result = await app.run({ task: "first", sessionId: "cached" });
    expect(result.status).toBe("completed");
    expect(m.requests[0]?.maxOutputTokens).toBeGreaterThanOrEqual(5);
    expect(m.requests[0]?.maxOutputTokens).toBeLessThanOrEqual(21);
    expect(result.spend).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    expect(result.spend?.usd).toBeCloseTo(0.001005, 12);
  } finally { await app.close(); }
  const restarted = await createOmegaAgent(config);
  try {
    const result = await restarted.run({ task: "second", sessionId: "cached" });
    expect(result.status).toBe("budget_exhausted");
    expect(m.requests).toHaveLength(1);
    expect(result.spend?.usd).toBeCloseTo(0.001005, 12);
  } finally { await restarted.close(); }
});

it("shares premium cache admission with a delegated specialist", async () => {
  const m = model(() => ({ content: "", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheWriteInputTokens: 10 },
    toolCalls: [{ id: "d", name: "omega_delegate", arguments: { agent: "reader", task: "read" } }] }));
  const app = await createOmegaAgent({ provider: m.provider, workspaceRoot: await workspace(), maxUsd: 0.001021,
    priceTable: { "cache-meter": { ...basePrice, cacheWritePerMillionUsd: 100 } },
    delegation: { subagents: [{ name: "reader", description: "Read", instructions: "Read only", tools: [] }] } });
  try {
    const result = await app.run("delegate");
    expect(result.status).toBe("budget_exhausted");
    expect(result.delegations?.[0]?.status).toBe("budget_exhausted");
    expect(m.requests).toHaveLength(1);
    expect(result.spend?.usd).toBeCloseTo(0.001005, 12);
  } finally { await app.close(); }
});
