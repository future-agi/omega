// A hard spend budget sizes an OpenAI-compatible route's output allowance from the route.
//
// The ledger's allowance, which it also sends as the request's `max_tokens`, is request.maxOutputTokens, else
// policy.reserveOutputTokens, else the provider's declared output limit (bounded to 8,192), else a flat 1,024
// (spend-budget.ts requestOutputAllowance, model-output-reserve.ts). The executed verifier's calls set no
// maxOutputTokens, and a managed deployment's routed-boot policy sets no reserve, so before the fix every call through
// `openrouter:google/gemini-3.5-flash` went out at 1,024. These rows use only names that exist before the fix.
import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";
import { MAX_DERIVED_OUTPUT_RESERVE_TOKENS } from "./model-output-reserve.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider, type OmegaSpendBudgetPolicy } from "./spend-budget.js";
import type { ModelRequest } from "./types.js";

const MODEL = "openrouter:google/gemini-3.5-flash";
// A managed deployment's default per-task budget on a routed boot: tokens and dollars, no reserveOutputTokens.
const POLICY: OmegaSpendBudgetPolicy = {
  mode: "block",
  maxRunTokens: 500_000,
  maxRunUsd: 2,
  priceTable: { [MODEL]: { inputPerMillionUsd: 1.5, outputPerMillionUsd: 9 } }
};

const request: ModelRequest = {
  agent: { id: "omega-executed-spec-verifier", name: "Verifier", instructions: "Extract the contract.", model: MODEL, tools: [] },
  messages: [{ role: "user", content: "TASK SPEC:\nWrite out/report.md.\n\nOutput ONLY the JSON contract." }],
  tools: [],
  modalities: ["text"]
};

/** The provider, and the `max_tokens` each request it sent carried. */
function wire() {
  const caps: (number | undefined)[] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number };
    caps.push(body.max_tokens);
    return new Response(
      JSON.stringify({
        choices: [{ index: 0, message: { role: "assistant", content: "{}" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 2, total_tokens: 42 }
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as unknown as typeof fetch;
  return { caps, provider: createProviderFromModel(MODEL, { apiKey: "k", env: { OMEGA_MODEL_RETRY: "off" }, fetch: fetchImpl }) };
}

describe("hard spend budget on an OpenAI-compatible route with a catalog entry", () => {
  it("reserve() on a request with no maxOutputTokens gives the route-derived 8,192, not the flat 1,024", async () => {
    const { provider } = wire();
    const reservation = await createSpendBudgetLedger({ policy: POLICY }).reserve(provider, request);
    expect(reservation.maxOutputTokens).toBe(MAX_DERIVED_OUTPUT_RESERVE_TOKENS);
    expect(reservation.maxOutputTokens).toBe(8_192);
  });

  it("the budgeted call sends that allowance as max_tokens", async () => {
    const { caps, provider } = wire();
    const budgeted = createSpendBudgetedModelProvider(provider, createSpendBudgetLedger({ policy: POLICY }));
    await budgeted.generate(request);
    expect(caps).toEqual([8_192]);
  });

  it("a caller's maxOutputTokens and a policy's reserveOutputTokens still win over the route", async () => {
    const { provider } = wire();
    const asked = await createSpendBudgetLedger({ policy: POLICY }).reserve(provider, { ...request, maxOutputTokens: 300 });
    expect(asked.maxOutputTokens).toBe(300);
    const reserved = await createSpendBudgetLedger({ policy: { ...POLICY, reserveOutputTokens: 2_000 } }).reserve(provider, request);
    expect(reserved.maxOutputTokens).toBe(2_000);
  });

  it("a route the catalog does not know keeps the flat 1,024", async () => {
    const unknown = "openrouter:acme/unknown-model-1";
    const provider = createProviderFromModel(unknown, { apiKey: "k", env: { OMEGA_MODEL_RETRY: "off" } });
    const policy: OmegaSpendBudgetPolicy = { ...POLICY, priceTable: { [unknown]: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } };
    const reservation = await createSpendBudgetLedger({ policy }).reserve(provider, { ...request, agent: { ...request.agent, model: unknown } });
    expect(reservation.maxOutputTokens).toBe(1_024);
  });
});
