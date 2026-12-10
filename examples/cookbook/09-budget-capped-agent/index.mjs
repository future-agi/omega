/**
 * Cookbook 09: a budget-capped agent. A research agent that cannot spend more than a fixed amount.
 *
 * Part 1 caps one run: runAgent(..., { spendBudget: { maxRunUsd } }). Before every model call the
 * runtime works out the worst case (an upper bound on the input plus the output it allows) and sends
 * the provider a max_tokens it can afford. When not even one output token fits, it refuses the call
 * before anything is sent. Part 2 shares one ledger across many runs, for a daily or per-customer cap.
 *
 * Keyless by default: the model is Omega's real OpenAI-compatible HTTP provider pointed at a local fake
 * endpoint that reports token usage the way a real one does. With OMEGA_LIVE_VERTEX=1 (and
 * OMEGA_VERTEX_CREDS) part 1 runs on Gemini through Vertex AI (three calls at most) and part 2 is skipped.
 *
 *     node examples/cookbook/09-budget-capped-agent/index.mjs
 */
import {
  InMemoryTraceSink,
  OmegaSpendBudgetExceededError,
  chatCompletionsModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  knownModelPrice,
  runAgent,
  tool
} from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { createLiveModel, isLive, liveModelSpec, startFakeOpenAIServer, withCallBudget } from "@omega/core/testing";

// 1. A tool that returns long documents, so each turn sends more tokens than the one before.
const filler = "Background: meeting minutes, vendor quotes and quarterly forecasts. ".repeat(45);
const NOTES = {
  pricing: `Pricing: list price rises 4% in Q3. ${filler}`,
  vendors: `Vendors: two quotes came in under budget. ${filler}`,
  forecast: `Forecast: spend lands 2% under plan. ${filler}`
};

export const readNote = tool({
  name: "read_note",
  description: "Read one research note by topic.",
  inputSchema: { topic: { type: "string", enum: Object.keys(NOTES) } },
  execute: ({ topic }) => ({ topic, text: NOTES[topic] })
});

// 2. The price. A hard budget prices every call of a paid provider, looked up by the provider's id.
//    The built-in table (knownModelPrice) knows only Gemini 3.5 Flash and GLM-5 on Vertex AI, so give any other paid
//    provider its own entry. Illustrative rates: $3 per million input tokens, $15 per million output.
export const ACME_PRICE = { inputPerMillionUsd: 3, outputPerMillionUsd: 15 };

export function priceTableFor(model) {
  return { [model.id]: knownModelPrice(model.id) ?? ACME_PRICE };
}

// 3. The model. Keyless, the local endpoint reports usage like a real one: about 4 characters per
//    input token, and never more output tokens than the max_tokens it was sent.
const usage = (body, outputTokens) => ({
  inputTokens: Math.ceil(JSON.stringify(body.messages).length / 4),
  outputTokens: Math.min(outputTokens, body.max_tokens ?? outputTokens)
});
const readCall = (topic) => (body) => ({ toolCalls: [{ id: `read-${topic}`, name: "read_note", arguments: { topic } }], usage: usage(body, 30) });

export const RESEARCH_TURNS = [
  readCall("pricing"),
  readCall("vendors"),
  readCall("forecast"),
  (body) => ({ content: "Prices rise 4% in Q3, two vendor quotes came in under budget, and spend lands 2% under plan.", usage: usage(body, 40) })
];

export async function createModel({ turns = RESEARCH_TURNS } = {}) {
  const live = liveModelSpec();
  if (live !== undefined) return { model: withCallBudget(createLiveModel(live), { maxCalls: 3 }), requests: [], close: async () => {} };
  const endpoint = await startFakeOpenAIServer({ turns });
  const model = chatCompletionsModel({ id: "acme:mini", model: "acme-mini", baseUrl: endpoint.baseUrl, apiKey: "local-key" });
  return { model, requests: endpoint.requests, close: endpoint.close };
}

// 4. Part 1: cap one run. A refusal throws OmegaSpendBudgetExceededError out of runAgent; the trace
//    keeps every reservation, settlement and refusal, so we read the spend from there.
export async function research({ model, maxRunUsd = 0.025, maxTurns, question = "What do our notes say about pricing, vendors and the forecast?" }) {
  const trace = new InMemoryTraceSink();
  const spend = () =>
    trace.events
      .filter((event) => event.kind.startsWith("model.spend_budget."))
      .map((event) => ({ event: event.kind.slice("model.spend_budget.".length), ...event.data }));
  try {
    const result = await runAgent(
      { name: "Researcher", instructions: "Read the notes you need with read_note, then answer in two sentences.", model: model.id, tools: [readNote] },
      question,
      { providers: [model], trace, spendBudget: { maxRunUsd, priceTable: priceTableFor(model) }, ...(maxTurns !== undefined ? { maxTurns } : {}) }
    );
    return { result, spend: spend() };
  } catch (error) {
    if (!(error instanceof OmegaSpendBudgetExceededError)) throw error;
    return { refused: error, spend: spend() };
  }
}

// 5. Part 2: one ledger across many runs. Wrap the provider once; every run that uses the wrapped
//    provider reserves and settles against the same ledger. initialSpend carries spend in from an
//    earlier process (store ledger.snapshot() somewhere durable between runs).
export function createSharedBudget(model, { maxUsd, spentSoFar } = {}) {
  const ledger = createSpendBudgetLedger({
    id: "support-desk-today",
    policy: { maxRunUsd: maxUsd, priceTable: priceTableFor(model) },
    ...(spentSoFar !== undefined ? { initialSpend: spentSoFar } : {})
  });
  return { ledger, model: createSpendBudgetedModelProvider(model, ledger) };
}

export async function answer(budgetedModel, question) {
  return runAgent({ name: "Helper", instructions: "Answer in one sentence.", model: budgetedModel.id }, question, { providers: [budgetedModel] });
}

const usd = (amount) => `$${amount.toFixed(6)}`;

/** One line per model call, from the run's spend events. */
export function describeCalls(spend) {
  const calls = [];
  for (const item of spend) {
    if (item.event === "reserved") calls.push({ maxOutputTokens: item.maxOutputTokens });
    if (item.event === "settled") calls.at(-1).costUsd = item.costUsd;
    if (item.event === "blocked" && item.phase === "preflight") calls.push({ refused: item });
  }
  return calls.map((call, index) =>
    call.refused
      ? `call ${index + 1}: refused before dispatch, worst case ${usd(call.refused.projected)}: ${call.refused.reason}`
      : `call ${index + 1}: sent with max_tokens ${call.maxOutputTokens}, charged ${usd(call.costUsd)}`
  );
}

if (isMain(import.meta.url)) {
  const maxRunUsd = 0.025;
  const part1 = await createModel();
  const run = await research({ model: part1.model, maxRunUsd, ...(isLive() ? { maxTurns: 1 } : {}) });
  await part1.close();
  console.log(`part 1: one run capped at ${usd(maxRunUsd)}`);
  for (const line of describeCalls(run.spend)) console.log(`  ${line}`);
  const spent = run.spend.filter((item) => item.event === "settled").reduce((sum, item) => sum + item.costUsd, 0);
  console.log(run.refused ? `  run stopped with ${run.refused.name}; spent ${usd(spent)}` : `  run finished; spent ${usd(spent)}: ${run.result.content}`);

  if (isLive()) {
    console.log("part 2: skipped in live mode (it needs two more model calls)");
  } else {
    const answers = ["Refunds go back to the original card within five business days.", "Yes, the Pro plan includes phone support."];
    const part2 = await createModel({ turns: answers.map((content) => (body) => ({ content, usage: usage(body, 20) })) });
    const { ledger, model } = createSharedBudget(part2.model, { maxUsd: 0.05 });
    console.log(`part 2: one ledger, ${usd(0.05)}, shared by every run`);
    for (const question of ["How long do refunds take?", "Does Pro include phone support?"]) {
      const result = await answer(model, question);
      console.log(`  ${question} -> charged ${usd(result.usage.costUsd)}, ledger total ${usd(ledger.snapshot().usd)}`);
    }
    await part2.close();
  }
}
