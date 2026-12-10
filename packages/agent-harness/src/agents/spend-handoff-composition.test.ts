import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { createOmegaAgent } from "./index.js";
import { cleanup, workspace } from "./phase3.fixture.js";

const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const prices = { metered: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } };
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
const target = { name: "reader", description: "Reader", instructions: "Inspect only.", tools: ["file_list"] };

it.each(["tokens", "usd"] as const)("native targets consume the parent's ONE %s ledger", async (dimension) => {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = { id: "metered", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 10 }, async generate(request) {
      requests.push(request);
      return { content: "", usage, toolCalls: [request.agent.id === "omega-agents-application"
        ? { id: "route", name: "omega_handoff", arguments: { agent: "reader", reason: "Inspect" } }
        : { id: "list", name: "file_list", arguments: { path: "." } }] };
    } };
  const app = await createOmegaAgent({ provider, workspaceRoot: await workspace(dirs), priceTable: prices,
    ...(dimension === "tokens" ? { maxTokens: 40 } : { maxUsd: 0.00005 }), handoffs: { specialists: [target] } });
  try {
    const events = [];
    for await (const event of app.stream("Transfer and inspect")) events.push(event);
    const last = events.at(-1)!;
    expect(last.type).toBe("finish");
    if (last.type !== "finish") throw new Error("Missing finish");
    expect(last.result).toMatchObject({ status: "budget_exhausted", activeAgent: "reader", handoffs: [{ to: "reader" }],
      budget: { dimension }, spend: { totalTokens: 30 } });
    expect(last.result.spend?.usd).toBeCloseTo(0.00004, 12);
    expect(requests.map((request) => request.agent.id)).toEqual(["omega-agents-application", "reader"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "budget", budget: expect.objectContaining({ dimension }) }));
  } finally { await app.close(); }
});

const child = `
import { createOmegaAgent } from ${JSON.stringify(new URL("../../dist/agents/index.js", import.meta.url).href)};
const c = JSON.parse(process.argv[1]);
const requests = [];
const provider = { id: "metered", supports: ["text"], billing: "paid", honorsMaxOutputTokens: true,
  hardBudget: { estimateInputTokens: () => 10 }, async generate(request) {
    requests.push(request.agent.id);
    return { content: "done", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  } };
const app = await createOmegaAgent({ provider, workspaceRoot: c.root,
  priceTable: { metered: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } },
  ...(c.dimension === "tokens" ? { maxTokens: 25 } : { maxUsd: 0.00003 }),
  handoffs: { specialists: [{ name: "reader", description: "Reader", instructions: "Inspect only.", tools: ["file_list"] }] } });
try {
  const result = await app.run(c.sessionId ? { sessionId: c.sessionId, task: "Continue" } : "First task");
  console.log(JSON.stringify({ result, requests, defaultId: app.sessionId }));
} finally { await app.close(); }
`;

it.each(["tokens", "usd"] as const)("automatic durable sessions retain %s spend in a fresh process", async (dimension) => {
  const root = await workspace(dirs);
  const run = async (sessionId?: string) => {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", child, JSON.stringify({ root, dimension, sessionId })], {
      env: { PATH: path.dirname(process.execPath), HOME: root, XDG_CONFIG_HOME: root }, timeout: 20_000
    });
    return JSON.parse(stdout);
  };
  const first = await run();
  expect(first.result).toMatchObject({ status: "completed", persistence: "local", sessionId: first.defaultId, spend: { totalTokens: 15 } });
  expect(first.requests).toHaveLength(1);
  expect(first.result.spend.usd).toBeCloseTo(0.00002, 12);
  const second = await run(first.result.sessionId);
  expect(second.result).toMatchObject({ status: "budget_exhausted", sessionId: first.defaultId, budget: { dimension }, spend: { totalTokens: 15 } });
  expect(second.result.spend.usd).toBeCloseTo(0.00002, 12);
  expect(second.requests).toEqual([]);
  expect(await readdir(path.join(root, ".omega", "agents", "sessions"))).toHaveLength(1);
}, 60_000);
