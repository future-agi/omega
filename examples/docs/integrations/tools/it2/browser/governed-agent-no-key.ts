// Run governed-agent.ts against the fixture site with no API key: the model's three replies are
// recorded in OpenAI's wire format. The model opens the order page, then tries a site that is not on
// the list, reads the refusal, and answers from the page it did read. The browser is real.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startFixtureSite } from "./fixture-site.ts";
import { main as example } from "./governed-agent.ts";

export const OFF_LIST = "https://tracking.example.net/1042";
export const ANSWER = "Order 1042 shipped on 2026-09-20.";

export function recorded(site: string): ReplayExchange[] {
  const open = (id: string, url: string) =>
    ({ id: `call_${id}`, name: "browser_open", arguments: { url } });
  return [
    replyExchange(MODELS.openai, { id: "01", toolCalls: [open("01", site)] }),
    replyExchange(MODELS.openai, { id: "02", toolCalls: [open("02", OFF_LIST)] }, { toolResultIncludes: ["Order 1042 shipped"] }),
    replyExchange(MODELS.openai, { id: "03", text: ANSWER }, { toolResultIncludes: ["not on the allow-list"] })
  ];
}

export async function main() {
  const site = await startFixtureSite();
  try {
    const run = await withReplay({ exchanges: recorded(site.url) }, () => example(site.url));
    return { ...run, site };
  } finally {
    await site.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const log = console.log;
  console.log = (...args: unknown[]) => log(...args.map((a) => String(a).replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")));
  await main();
}
