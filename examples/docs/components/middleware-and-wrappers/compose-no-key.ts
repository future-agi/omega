// Run compose.ts both ways with no API key. OpenAI answers 503 every time it is called; Anthropic
// answers. Prints which vendor each request went to.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { main as example } from "./compose.ts";

export const openaiDown: ReplayExchange = {
  request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
  response: { status: 503, json: { error: { message: "The server is overloaded.", type: "server_error" } } }
};

export const anthropicAnswers: ReplayExchange = replyExchange(MODELS.anthropic, {
  id: "01",
  text: "Yes, from 9 to 6."
});

export const EXCHANGES = {
  "retry-then-fallback": [openaiDown, openaiDown, anthropicAnswers],
  "fallback-first": [openaiDown, anthropicAnswers]
} as const satisfies Record<string, readonly ReplayExchange[]>;

export async function main() {
  const lines: string[] = [];
  for (const order of ["retry-then-fallback", "fallback-first"] as const) {
    const { result, requests } = await withReplay({ exchanges: EXCHANGES[order] }, () => example(order));
    const hosts = requests.map((request) => new URL(request.url).hostname.split(".").at(-2));
    lines.push(`${order}: ${hosts.join(", ")} -> ${result.content}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
