// Run dynamic-prompt.ts for two customers with no API key, then print what each vendor received.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./dynamic-prompt.ts";

export const CUSTOMERS = [
  { plan: "standard", language: "English" },
  { plan: "premium", language: "French" }
] as const;

export const EXCHANGES: Record<string, readonly ReplayExchange[]> = {
  standard: [
    replyExchange(MODELS.openai, { text: "It ships Tuesday." }, { system: "Help with orders.\nAnswer in English." })
  ],
  premium: [
    replyExchange(MODELS.anthropic, { text: "Elle part mardi." }, { system: "Help with orders.\nAnswer in French." })
  ]
};

export async function main() {
  const lines: string[] = [];
  for (const customer of CUSTOMERS) {
    const { requests } = await withReplay({ exchanges: EXCHANGES[customer.plan]! }, () => example(customer));
    const [request] = requests;
    lines.push(`  sent to ${new URL(request!.url).hostname}, system: ${JSON.stringify(request!.view.system)}`);
    console.log(lines.at(-1));
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
