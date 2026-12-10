// The "Check that it works" command of the Switch providers how-to. It runs switch-providers.ts once
// per vendor, each against recorded replies in that vendor's own wire format, then once on a model
// the price table does not list. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { OmegaSpendBudgetExceededError } from "@omega/core";
import { MODEL_KEY_ENV, MODELS, type ModelVendor } from "../../../_shared/models.ts";
import { type RecordedRequest, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./switch-providers.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";
export const SWITCHED: readonly ModelVendor[] = ["openai", "anthropic", "google"];
const SECRET_HEADERS = ["authorization", "x-api-key"];

function exchanges(model: string) {
  return [
    replyExchange(model, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }]
    }, { tools: ["get_weather"] }),
    replyExchange(model, { id: "02", text: ANSWER }, { toolResultIncludes: ["sunny, 24 degrees"] })
  ];
}

/** Run the task on one vendor, with a placeholder key in that vendor's variable only. */
export async function runOn(vendor: ModelVendor) {
  const model = MODELS[vendor];
  const keyVar = MODEL_KEY_ENV[vendor];
  const saved = process.env.AGENT_MODEL;
  process.env[keyVar] = "placeholder-key";
  process.env.AGENT_MODEL = model;
  try {
    return await withReplay({ exchanges: exchanges(model) }, () => task());
  } finally {
    delete process.env[keyVar];
    if (saved === undefined) delete process.env.AGENT_MODEL;
    else process.env.AGENT_MODEL = saved;
  }
}

function keyHeader(request: RecordedRequest): string {
  return SECRET_HEADERS.find((name) => request.headers[name] === "<redacted>") ?? "(none)";
}

/** Run the task on a model with no price-table entry, and return the refusal. */
export async function runUnpriced(model: string = MODELS.mistral) {
  process.env.AGENT_MODEL = model;
  try {
    await withReplay({ exchanges: [] }, () => task());
    return undefined;
  } catch (error) {
    if (error instanceof OmegaSpendBudgetExceededError) return error;
    throw error;
  } finally {
    delete process.env.AGENT_MODEL;
  }
}

export async function main() {
  for (const vendor of SWITCHED) {
    const { requests } = await runOn(vendor);
    const first = requests[0]!;
    console.log(`  ${requests.length} requests to ${first.url}`);
    console.log(`  key from ${MODEL_KEY_ENV[vendor]}, sent in the ${keyHeader(first)} header`);
  }
  const refusal = await runUnpriced();
  const reason = /no price for [^;]+/.exec(refusal?.message ?? "")?.[0] ?? "not refused";
  console.log(`${MODELS.mistral}: refused before any request (${reason})`);
}

if (process.argv[1] === import.meta.filename) await main();
