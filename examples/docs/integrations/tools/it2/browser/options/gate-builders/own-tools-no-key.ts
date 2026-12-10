// Run own-tools.ts against the fixture site with recorded model replies: the model opens the order
// page, lists its links, tries to fill the search form, tries a site that is not on the list, then
// answers. The browser is real.
import { MODELS } from "../../../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { startFixtureSite } from "../../fixture-site.ts";
import { main as example } from "./own-tools.ts";

export const OFF_LIST = "https://tracking.example.net/1042";
export const OFFERED = ["browser_open", "browser_links", "browser_fill_form"];

export function recorded(site: string): ReplayExchange[] {
  const call = (id: string, name: string, args: Record<string, unknown>, sawInLastResult?: string) =>
    replyExchange(
      MODELS.openai,
      { id, toolCalls: [{ id: `call_${id}`, name, arguments: args }] },
      sawInLastResult === undefined ? { tools: OFFERED } : { tools: OFFERED, toolResultIncludes: [sawInLastResult] }
    );
  return [
    call("01", "browser_open", { url: site }),
    call("02", "browser_links", {}, "Order 1042 shipped"),
    call("03", "browser_fill_form", { fields: [{ label: "Search", type: "text", value: "1042" }] }, "All orders"),
    call("04", "browser_open", { url: OFF_LIST }, "not a governed browser action"),
    replyExchange(MODELS.openai, { id: "05", text: "The page links to All orders." }, { toolResultIncludes: ["not on the allow-list"] })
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
