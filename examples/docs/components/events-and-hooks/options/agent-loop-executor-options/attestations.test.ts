// organs builds a fresh component set per runtime; organProfile needs organs; a manifest must name
// exactly the active organs; without hostSurfaceDeclaration the host-only facts are unknown.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { test } from "node:test";
import { createProviderFromModel, RuntimeCuriosity, tool, type SurfaceParityAttestation } from "@omega/core";
import { createAgentLoopExecutor } from "@omega/core/harness-os-managed-agents";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { managedTaskContext } from "../../managed-task-fixture.ts";
import { main } from "./attestations-no-key.ts";
import "./attestations.ts";

test("each record names what the drive was built with", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await main();
  assert.equal(result.outcome.kind === "completed" && result.outcome.result.executionCompositionAttestation?.canonicality, "canonical");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'controller receipt: profile support-organs-v1, organs curiosity {"seed":7}',
    "organ activation: 1 runtime, curiosity.observed x1",
    "composition: canonical, 1 tool",
    'surface: browser {"known":true,"value":{"kind":"no-browser"}}, society {"known":true,"value":"off"}',
    "declared: sandboxRestrictions, approvalMode, browserOriginPolicy, memoryMode, verifier, composition.model, composition.rsi, maxTurns"
  ]);
});

test("organProfile without organs is refused when the executor is built", () => {
  assert.throws(
    () => createAgentLoopExecutor({
      provider: createProviderFromModel("openai:gpt-4o-mini"),
      buildTools: () => [],
      organProfile: { profileId: "p", configuredSlots: ["curiosity"], observedEventKinds: ["curiosity.observed"] }
    }),
    /managed organProfile requires an organs factory/
  );
});

async function once(options: Record<string, unknown>, replies = 1) {
  const ctx = await managedTaskContext("Hello");
  try {
    const executor = () => createAgentLoopExecutor({ provider: createProviderFromModel("openai:gpt-4o-mini"), buildTools: () => [], ...options });
    const exchanges = Array.from({ length: replies }, () => replyExchange(MODELS.openai, { text: "Hi." }));
    return (await withReplay({ exchanges }, () => executor().executeTask(ctx))).result;
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
}

test("a manifest that does not name the active organs makes the drive throw", async () => {
  await assert.rejects(
    once({
      organs: () => ({ curiosity: new RuntimeCuriosity({ baseSeed: 7 }) }),
      resolvedRuntimeManifest: () => ({
        organs: [],
        approval: { mode: "deny", riskThreshold: "high" },
        memory: { mode: "managed-scoped-memory", durability: "managed-memory-and-task-journal" },
        sandbox: { kind: "local" },
        policy: { mode: "none", budgetMode: "unbounded" }
      })
    }, 0),
    /resolvedRuntime.organs must exactly match active runtime organs/
  );
});

test("without hostSurfaceDeclaration the society fact is unknown; no browser tool is observed", async () => {
  const surfaces: SurfaceParityAttestation[] = [];
  let calls = 0;
  await once({
    organs: () => { calls += 1; return {}; },
    onSurfaceParityAttestation: (attestation: SurfaceParityAttestation) => surfaces.push(attestation)
  });
  const { facts, declaredDivergences } = surfaces[0]!;
  assert.equal(facts.societyMode?.known, false);
  assert.deepEqual(facts.browserOriginPolicy, { known: true, value: { kind: "no-browser" } });
  assert.ok(!declaredDivergences.some((entry) => entry.axis === "maxTurns"));
  assert.equal(calls, 1, "one organ set for the one runtime of this drive");
});

test("a declared divergence without a real reason makes the drive throw before any model call", async () => {
  await assert.rejects(
    once({ hostSurfaceDeclaration: { declaredDivergences: [{ axis: "maxTurns", rationale: "short" }] } }, 0),
    /rationale for "maxTurns" must state a reason, not a label/
  );
});

test("organs and onControllerReceipt run again for each member run", async () => {
  const ctx = await managedTaskContext("Ask shipping.");
  let organSets = 0;
  let receipts = 0;
  try {
    const exchanges = [
      replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_1", name: "ask_shipping", arguments: {} }] }),
      replyExchange(MODELS.openai, { id: "02", text: "Tuesday." }, { tools: [] }),
      replyExchange(MODELS.openai, { id: "03", text: "It ships Tuesday." })
    ];
    await withReplay({ exchanges }, () =>
      createAgentLoopExecutor({
        provider: createProviderFromModel("openai:gpt-4o-mini"),
        buildTools: (_provider, _spec, _context, nested) => [
          tool({
            name: "ask_shipping", description: "a", inputSchema: {}, annotations: { readOnly: true, approval: { mode: "never" } },
            execute: async () => ({ answer: String((await nested.run({ agentId: "shipping", name: "Shipping", instructions: "", input: "When?", toolNames: [], sessionId: "s" })).content) })
          })
        ],
        organs: () => { organSets += 1; return {}; },
        onControllerReceipt: () => { receipts += 1; }
      }).executeTask(ctx)
    );
    assert.equal(organSets, 2, "the root run and the member run");
    assert.equal(receipts, 2);
  } finally {
    await rm(ctx.workspace.rootDir, { recursive: true, force: true });
  }
});
