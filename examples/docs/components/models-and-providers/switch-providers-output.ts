// The output block under "Smallest working example": runs switch-providers.ts against recorded
// replies in each vendor's own wire format (no key, no network) and prints, per vendor, where each
// request went, which header carried the key, and the answer.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODEL_KEY_ENV, MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./switch-providers.ts";

export const ANSWER = "In Lisbon today it is sunny and 24 degrees.";
export const VENDORS = ["openai", "anthropic", "google"] as const;

/** The two replies one vendor sends: a get_weather call, then the answer. */
export function exchanges(model: string): ReplayExchange[] {
  const call = { id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } };
  // Anthropic's own API adds its default server tools after the agent's tools.
  const tools = model.startsWith("anthropic:") ? ["get_weather", "web_search", "web_fetch"] : ["get_weather"];
  return [
    replyExchange(model, { id: "01", toolCalls: [call] }, { tools }),
    replyExchange(model, { id: "02", text: ANSWER }, { toolResultIncludes: ["sunny, 24 degrees"] })
  ];
}

const KEY_HEADERS = ["authorization", "x-api-key"];

export async function main(): Promise<string[]> {
  const models = VENDORS.map((vendor) => MODELS[vendor]);
  for (const vendor of VENDORS) process.env[MODEL_KEY_ENV[vendor]] = "placeholder-key";
  const print = console.log;
  console.log = () => {};
  try {
    const { result, requests } = await withReplay(
      { exchanges: models.flatMap(exchanges) },
      () => example([...models])
    );
    return models.flatMap((model, index) => {
      const mine = requests.slice(index * 2, index * 2 + 2);
      const keyHeader = KEY_HEADERS.find((name) => mine[0]!.headers[name] === "<redacted>");
      return [
        model,
        `  wire: ${mine[0]!.view.wire}, key header: ${keyHeader}`,
        ...mine.map((request, n) => `  request ${n + 1}: ${request.method} ${request.url}`),
        `  answer: ${result[model]}`
      ];
    });
  } finally {
    console.log = print;
    for (const vendor of VENDORS) delete process.env[MODEL_KEY_ENV[vendor]];
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
