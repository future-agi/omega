// "What each route sends" on the model-parameters how-to: the same agent (temperature 0.2) on
// each provider of parameters.ts, against recorded replies in each vendor's own wire format. It
// prints the parameter fields each request body carried. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { runAgent, type ModelProvider, type OmegaSpendBudgetPolicy } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { type RecordedRequest, type ReplayExchange, replyExchange, vendorReply, withReplay } from "@omega/core/testing";
import { ANSWER, parameters } from "./check.ts";
import { anthropic, gemini, namer, openai, vertexGemini } from "./parameters.ts";

const price = { inputPerMillionUsd: 1, outputPerMillionUsd: 5 };
const token = async () => "access-token";

/** Vertex AI's OpenAI-compatible endpoint for the project and location in parameters.ts. */
export const VERTEX_CHAT_COMPLETIONS =
  "https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/endpoints/openapi/chat/completions";

/** The recorded reply for a provider: Vertex AI answers in the Chat Completions format. */
function exchangeFor(provider: ModelProvider): ReplayExchange {
  if (!provider.id.startsWith("vertex:")) return replyExchange(provider.id, { text: ANSWER });
  return { request: { method: "POST", url: VERTEX_CHAT_COMPLETIONS }, response: vendorReply(MODELS.google, { text: ANSWER }) };
}

type Route = readonly [label: string, build: () => ModelProvider, budget?: OmegaSpendBudgetPolicy];

export const ROUTES: readonly Route[] = [
  ["openai()", openai],
  ["anthropic()", () => anthropic()],
  ['anthropic("low")', () => anthropic("low")],
  ["gemini()", gemini],
  [
    "gemini(), spendBudget with reserveOutputTokens: 300",
    gemini,
    { maxRunUsd: 1, reserveOutputTokens: 300, priceTable: { "google:gemini-3.5-flash": price } }
  ],
  ["vertexGemini(token)", () => vertexGemini(token)],
  ['vertexGemini(token, "")', () => vertexGemini(token, "")]
];

export async function main(): Promise<{ label: string; request: RecordedRequest }[]> {
  const rows: { label: string; request: RecordedRequest }[] = [];
  for (const [label, build, spendBudget] of ROUTES) {
    const { requests } = await withReplay({ exchanges: [exchangeFor(build())] }, () => {
      const provider = build();
      return runAgent(namer(provider.id), "Name a bakery in Lisbon.", {
        providers: [provider],
        ...(spendBudget !== undefined ? { spendBudget } : {})
      });
    });
    rows.push({ label, request: requests[0]! });
  }
  const width = Math.max(...rows.map((row) => row.label.length)) + 2;
  for (const row of rows) console.log(`${row.label.padEnd(width)}${parameters(row.request)}`);
  return rows;
}

if (process.argv[1] === import.meta.filename) await main();
