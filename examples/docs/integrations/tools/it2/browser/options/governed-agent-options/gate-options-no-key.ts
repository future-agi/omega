// Run gate-options.ts against the fixture site with recorded model replies: the model opens the
// order page, tries to click "Track package", asks for a snapshot, then answers.
import { MODELS } from "../../../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startFixtureSite } from "../../fixture-site.ts";
import { main as example } from "./gate-options.ts";

export function recorded(site: string): ReplayExchange[] {
  const call = (id: string, name: string, args: Record<string, unknown>) =>
    replyExchange(MODELS.openai, { id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] });
  return [
    call("01", "browser_open", { url: site }),
    call("02", "browser_click", { text: "Track package" }),
    call("03", "browser_snapshot", {}),
    replyExchange(MODELS.openai, { id: "04", text: "Order 1042 shipped on 2026-09-20." })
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

if (process.argv[1] === import.meta.filename) await main();
