import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { estimateContextTokens, type ModelProvider } from "@omega/core";
import { createOmegaAgent, readOmegaAgentSession } from "./index.js";
import type { OmegaAgentContextOptions } from "./types.js";

const roots: string[] = [];
async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-ctx2-")); roots.push(root); return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const usage = { inputTokens: 71, outputTokens: 9, totalTokens: 80 };
function fixture(id: string, window: number) {
  const primary: { items: number; tokens: number }[] = []; let calls = 0;
  const provider: ModelProvider = { id, supports: ["text"], limits: { inputTokens: { value: window, source: "catalog" } }, async generate(request) {
    if (request.metadata?.purpose === "omega-agents-compaction") { calls++; return { content: "Retain the Solvi schedule.", usage }; }
    primary.push({ items: request.messages.length, tokens: estimateContextTokens(request.messages) });
    return { content: "Solvi " + "lark ".repeat(64) };
  } };
  return { provider, primary, calls: () => calls };
}

it("sizes the local default for the selected model, including a restored session selection", async () => {
  const large = fixture("solvi-large", 90_000), small = fixture("solvi-small", 12_000);
  const handle = await createOmegaAgent({ workspaceRoot: await workspace(), provider: large.provider, providers: [small.provider] });
  try {
    expect(handle.capabilities.find(c => c.name === "context compaction")?.detail).toContain("72000 estimated tokens");
    await handle.setSessionModel("finch", small.provider.id);
    const result = await handle.run({ sessionId: "finch", task: "Record the schedule." });
    expect(result.capabilities.find(c => c.name === "context compaction")?.detail).toContain("9600 estimated tokens");
    expect(result.context).toMatchObject({ compactions: 0, summarizerCalls: 0 });
    expect(small.primary).toHaveLength(1); expect(large.primary).toHaveLength(0);
  } finally { await handle.close(); }
});

it("an inherited or accessor switch fails closed; explicit sizes win", async () => {
  const accessor = Object.defineProperty({}, "compaction", { get() { throw Error("getter invoked"); } });
  for (const [context, target] of [[Object.create({ compaction: false }), undefined], [accessor, undefined], [{ compaction: { atTokens: 4400 } }, 4400]] as const) {
    const handle = await createOmegaAgent({ workspaceRoot: await workspace(), provider: fixture("solvi-small", 12_000).provider, context });
    try {
      const capability = handle.capabilities.find(c => c.name === "context compaction");
      if (target === undefined) expect(capability?.status).toBe("unavailable");
      else expect(capability?.detail).toContain(`${target} estimated tokens`);
    } finally { await handle.close(); }
  }
});

it("folds the same synthetic conversations only with the default enabled; bills helpers separately", async () => {
  async function sample(context?: OmegaAgentContextOptions) {
    const model = fixture("solvi-chat", 90_000);
    const handle = await createOmegaAgent({ workspaceRoot: await workspace(), provider: model.provider, context, maxSessionMessages: 28, memory: false });
    let folds = 0, metered = 0, modelCalls = 0, before = 0, after = 0;
    try {
      for (const sessionId of ["solvi", "finch"]) for (let i = 0; i < 8; i++) {
        for await (const event of handle.stream({ sessionId, task: `Schedule ${i}: ${"orchard ".repeat(28)}` })) {
          if (event.type === "context" && event.action === "compacted") {
            folds++; expect(event.estTokensBefore).toBeGreaterThan(event.estTokensAfter);
            before += event.estTokensBefore; after += event.estTokensAfter;
          }
          if (event.type === "finish") {
            const result = event.result; expect(result.status, result.error).toBe("completed"); modelCalls += result.modelCalls;
            metered += result.context?.summarizerCalls ?? 0;
            for (const reported of result.context?.summarizerUsage ?? []) expect(reported).toEqual(usage);
            if (result.context?.summarizerCalls) expect(result.context.summarizerUsage).toHaveLength(result.context.summarizerCalls);
          }
        }
      }
      return { primary: model.primary.length, ...model.primary.at(-1)!, folds, calls: model.calls(), metered, modelCalls, before, after };
    } finally { await handle.close(); }
  }
  const on = await sample(), off = await sample({ compaction: false });
  expect(on).toMatchObject({ primary: 16, folds: 2, calls: 2, metered: 2, modelCalls: 18 });
  expect(off).toMatchObject({ primary: 16, folds: 0, calls: 0, metered: 0, modelCalls: 16 });
  expect(on.items).toBeLessThan(off.items); expect(on.tokens).toBeLessThan(off.tokens);
});

it("continues a featureless legacy session, persists its first default fold, and reopens with opt-out", async () => {
  const root = await workspace(), model = fixture("solvi-legacy", 90_000);
  const options = { provider: model.provider, workspaceRoot: root, memory: false as const, maxSessionMessages: 28 };
  const task = { sessionId: "finch", task: "migration " + "solvi ".repeat(28) };
  const off = await createOmegaAgent({ ...options, context: { compaction: false } });
  try { for (let i = 0; i < 7; i++) expect((await off.run(task)).status).toBe("completed"); } finally { await off.close(); }
  expect((await readOmegaAgentSession(root, "finch"))?.config.features).toBeUndefined();
  const on = await createOmegaAgent(options);
  try {
    expect(await on.run(task)).toMatchObject({ status: "completed", context: { compactions: 1, summarizerCalls: 1 }, metrics: { modelCalls: 2 } });
    expect((await readOmegaAgentSession(root, "finch"))?.transcript[0]).toMatchObject({ pinned: true });
  } finally { await on.close(); }
  const offAgain = await createOmegaAgent({ ...options, context: { compaction: false } });
  try { expect((await offAgain.run(task)).status).toBe("completed"); expect(model.calls()).toBe(1); }
  finally { await offAgain.close(); }
});
