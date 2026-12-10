// Pins what the Tool forge pages say about the model-backed code writer: it sends one user message
// (the agent spec's instructions are not sent); a reply that does not parse throws
// ForgeCodegenUnparseableError instead of becoming a stub; the forge fails with that error and adopts,
// saves and attaches nothing, with or without governed admission.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ForgeCodegenUnparseableError,
  InMemoryForgedToolStore,
  type ModelRequest,
  RuntimeToolForge,
  buildDefaultForgeProbePlan,
  createForgeGovernedAdmission,
  createIterativeCodegenFromProvider,
  createPromotionLedger,
  type ModelProvider
} from "@omega/core";

const unparseable: ModelProvider = {
  id: "scripted",
  generate: async () => ({
    content: "Sorry, I can't write that tool.",
    toolCalls: [],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
  })
} as unknown as ModelProvider;

const writerSpec = { id: "tool-writer", name: "Tool writer", instructions: "Write tools.", model: "scripted" };

test("the writer sends one user message with the gap, the peers and the prior failures", async () => {
  const seen: ModelRequest[] = [];
  const capturing = {
    id: "scripted",
    generate: async (request: ModelRequest) => {
      seen.push(request);
      return { content: "not json", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    }
  } as unknown as ModelProvider;
  const codegen = createIterativeCodegenFromProvider(capturing, writerSpec);
  await Promise.resolve().then(() => codegen.generate({ capability: "p95_latency", reason: "No percentile tool." }, [],
    ["UNHEALTHY in real use"])).catch(() => undefined); // the reply is not JSON: it throws (below)
  const [request] = seen;
  assert.equal(request!.messages.length, 1);
  assert.equal(request!.messages[0]!.role, "user");
  assert.deepEqual(request!.tools, []);
  const prompt = String(request!.messages[0]!.content);
  assert.match(prompt, /capability: p95_latency/);
  assert.match(prompt, /\(no proven peer skills retrieved\)/);
  assert.match(prompt, /1\. UNHEALTHY in real use/);
  assert.doesNotMatch(prompt, /Write tools\./, "the agent spec's instructions are not sent");
});

test("an unparseable reply throws ForgeCodegenUnparseableError; nothing is made up in its place", async () => {
  const codegen = createIterativeCodegenFromProvider(unparseable, writerSpec);
  await assert.rejects(async () => codegen.generate({ capability: "p95_latency", reason: "r" }, [], []),
    (error: unknown) => error instanceof ForgeCodegenUnparseableError && error.detail === "not-json");
});

test("the forge fails with that error: nothing is adopted, and the reason says why", async () => {
  const forge = new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(unparseable, writerSpec),
    maxIterations: 1
  });
  const outcome = await forge.forge({ capability: "p95_latency", reason: "r", turn: 1 });
  assert.equal(outcome.adopted, false);
  assert.ok(outcome.error instanceof ForgeCodegenUnparseableError);
  assert.match(outcome.reason!, /the code writer's reply was not a JSON object/);
  assert.equal(outcome.hint, undefined);
  assert.equal(forge.getRegisteredTool("p95_latency"), undefined);
});

test("with governed admission the forge fails the same way, before admission, and saves nothing", async () => {
  const store = new InMemoryForgedToolStore();
  const forge = new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(unparseable, writerSpec),
    maxIterations: 1,
    store,
    governedAdmission: createForgeGovernedAdmission({
      deps: { ledger: createPromotionLedger(() => "2026-09-27T00:00:00.000Z") },
      forgedByAgentId: "analyst",
      buildProbePlan: buildDefaultForgeProbePlan
    })
  });
  const outcome = await forge.forge({ capability: "p95_latency", reason: "r", turn: 1 });
  assert.equal(outcome.adopted, false);
  assert.ok(outcome.error instanceof ForgeCodegenUnparseableError);
  assert.equal(outcome.admission, undefined);
  assert.equal(forge.getRegisteredTool("p95_latency"), undefined);
  assert.deepEqual(store.load(), []);
});
