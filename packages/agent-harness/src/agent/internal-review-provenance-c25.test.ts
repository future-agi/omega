// Real organs and adapters; fake HTTP, not hosted proof.
import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider, OMEGA_MODEL_PROVIDER_PHYSICAL_MAP,
  createInternalReviewModelProvider, createRunCappedModelProvider,
  createSpendBudgetedModelProvider, createSpendBudgetLedger, gatewayModel,
  modelCapabilitySetFrom, modelRouter,
  type ModelProvider, type ModelRequest,
} from "@omega/core";
import { buildOrgans, type OrganWiring } from "./organs.js";
import { fullProfile } from "./profiles.js";

const INPUT = { task: "Check the range", claimedSolution: "Range checked.", evidence: "Range test passed." };
const MAIN: ModelRequest = {
  agent: { id: "main", name: "Main", instructions: "Answer.", model: "fixture" },
  messages: [{ role: "user", content: "Explain the range." }], tools: [], modalities: ["text"],
};
const STAGES = ["metacognition", "skeptic"] as const;
type Stage = typeof STAGES[number];
function organs(provider: ModelProvider) { return buildOrgans({ provider, organs: { ...fullProfile().organs, sideCallCaching: false }, env: {} }); }
async function invoke(wiring: OrganWiring, stage: Stage, turn = 4) {
  if (stage === "skeptic") {
    const config = wiring.adversarialVerify!;
    if (!("verifier" in config)) throw new Error("Expected fullProfile model skeptic");
    expect(await config.verifier.verify(INPUT)).toMatchObject({ accept: true });
  } else {
    const result = await wiring.contextManager!.reviewTurn({
      turn, anchor: { systemPrompt: "Follow the task.", goal: INPUT.task, constraints: [] },
      messages: [{ role: "user", content: INPUT.task }], estTokens: 9000,
      repeatCount: 4, repeatedToolKey: "check-range", turnsSinceCoreProgress: 4,
      rotSignals: [], sandboxId: "fixture", lastAction: "check range",
    });
    expect(result.fokSource).toBe("model");
  }
}
function leaf(id: string, kind: "chat" | "gateway", effort: "yes" | "unknown", enforcing = true) {
  const requests: ModelRequest[] = [];
  const bodies: Record<string, unknown>[] = [];
  const options = {
    id, model: "fixture-model", baseUrl: "https://fixture.invalid/v1", apiKey: "fixture",
    fetch: (async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const isMonitor = requests.at(-1)?.agent.id === "harness-metacognition";
      const content = isMonitor ? '{"confidence":0.9,"rationale":"checked"}' : "VERDICT: CORRECT";
      return Response.json({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    }) as typeof fetch,
  };
  const transport = kind === "gateway" ? gatewayModel({ ...options, env: {} }) : new ChatCompletionsCompatibleProvider(options);
  const provider = Object.create(transport, {
    capabilities: { value: modelCapabilitySetFrom({ reasoningEffort: effort }, "endpoint") },
    honorsMaxOutputTokens: { value: enforcing },
    generate: { value: (request: ModelRequest) => { requests.push(request); return transport.generate(request); } },
  }) as ModelProvider;
  return { provider, requests, bodies };
}
function capAt(route: ReturnType<typeof leaf>, index: number, cap: number | undefined) {
  expect(route.requests[index]).toBeDefined();
  expect(route.bodies[index]).toBeDefined();
  if (cap === undefined) {
    expect(route.requests[index]).not.toHaveProperty("maxOutputTokens");
    expect(route.bodies[index]).not.toHaveProperty("max_tokens");
  } else {
    expect(route.requests[index]?.maxOutputTokens).toBe(cap);
    expect(route.bodies[index]?.["max_tokens"]).toBe(cap);
  }
}

describe("C25-FIX2 integrated review provenance", () => {
  for (const stage of STAGES) {
    for (const kind of ["chat", "gateway"] as const) {
      for (const effort of ["yes", "unknown"] as const) {
        it(`B1 ${stage} modelRouter/${kind}/${effort} supplies a physical request and wire allowance`, async () => {
          const route = leaf("route", kind, effort);
          const router = modelRouter({ providers: [route.provider] });
          expect(router.honorsMaxOutputTokens).toBeUndefined();
          await invoke(organs(router), stage);
          expect(route.requests).toHaveLength(1);
          expect(route.requests[0]?.agent.id).toBe(`harness-${stage}`);
          capAt(route, 0, effort === "yes" ? 4096 : 16384);
        });
      }
    }

    it(`B4 ${stage} non-enforcing route has no request or wire field`, async () => {
      const route = leaf("unsupported", "chat", "unknown", false);
      await invoke(organs(modelRouter({ providers: [route.provider] })), stage);
      expect(route.requests).toHaveLength(1);
      capAt(route, 0, undefined);
    });

    it(`B5 ${stage} leaves ordinary main turns on the same provider uncapped`, async () => {
      const route = leaf("route", "gateway", "yes");
      const router = modelRouter({ providers: [route.provider] });
      const wiring = organs(router);
      await router.generate(MAIN);
      await invoke(wiring, stage);
      await router.generate(MAIN);
      expect(route.requests).toHaveLength(3);
      capAt(route, 0, undefined);
      capAt(route, 2, undefined);
    });

    it(`${stage} persistent fullProfile organs follow a host provider-object swap`, async () => {
      const first = leaf("first", "chat", "yes");
      const second = leaf("second", "gateway", "unknown");
      let current: ModelProvider = modelRouter({ providers: [first.provider] });
      const live: ModelProvider = {
        get id() { return current.id; }, get supports() { return current.supports; },
        [OMEGA_MODEL_PROVIDER_PHYSICAL_MAP]: map => map(current),
        generate: request => current.generate(request),
      };
      const wiring = organs(live);
      await invoke(wiring, stage);
      current = modelRouter({ providers: [second.provider] });
      await invoke(wiring, stage, 5);
      expect(first.requests).toHaveLength(1);
      expect(second.requests).toHaveLength(1);
      capAt(first, 0, 4096);
      capAt(second, 0, 16384);
    });
  }

  for (const effort of ["yes", "unknown"] as const) {
    for (const allowances of [[256], [20000, 256], [256, 20000]] as const) {
      it(`B2+B3 monitor and skeptic keep 256-policy reserves and explicit 128 caps (${effort}; ${allowances.join("/")})`, async () => {
        const route = leaf("budgeted", "chat", effort);
        const reserved = allowances.map(() => [] as number[]);
        const ledgers = allowances.map((reserveOutputTokens, index) => createSpendBudgetLedger({
          policy: { maxRunTokens: 1000000, reserveOutputTokens,
            priceTable: { budgeted: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } },
          onReserve: reservation => { reserved[index]!.push(reservation.maxOutputTokens); },
        }));
        let provider = createSpendBudgetedModelProvider(route.provider, ledgers[0]!);
        if (ledgers[1]) provider = createRunCappedModelProvider(provider, ledgers[1]);
        // The organs don't accept caller ModelRequests; this adjacent helper control checks the
        // explicit-caller contract on the exact same budgeted provider before the integrated calls.
        await createInternalReviewModelProvider(provider).generate({ ...MAIN, maxOutputTokens: 128 });
        capAt(route, 0, 128);
        for (const caps of reserved) expect(caps).toEqual([128]);
        const wiring = organs(provider);
        for (const [index, stage] of STAGES.entries()) {
          await invoke(wiring, stage);
          expect(route.requests).toHaveLength(index + 2);
          capAt(route, index + 1, 256);
          for (const [ledgerIndex, allowance] of allowances.entries()) {
            // A loose outer ledger reserves before the tight inner one. Its conservative hold
            // need not equal the inner cap; the configured 256-policy ledger MUST reserve 256.
            const expected = allowance === 256 || ledgerIndex === 0 ? 256 : effort === "yes" ? 4096 : 16384;
            expect(reserved[ledgerIndex]?.[index + 1]).toBe(expected);
          }
        }
        for (const ledger of ledgers) {
          expect(ledger.snapshot().totalTokens).toBe(45);
          expect(ledger.reservedSnapshot().totalTokens).toBe(0);
        }
      });
    }
  }
});
