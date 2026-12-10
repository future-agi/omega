// A shopping assistant with a leash. The browser may use the shop's host only; a try at another site is
// refused before the browser contacts it. With no key a scripted model plays the shopper.
import { createGovernedBrowserAgent } from "@omega/browser-tools-provider";
import type { ToolResult } from "@omega/core";
import { lastToolOutputs, liveOrScripted } from "@omega/core/testing";
import { startPracticeSites } from "./sites.ts";

const INSTRUCTIONS = "You shop for lamps with the browser tools. Answer in at most two sentences, from what the pages say. When a tool is refused, say so instead of guessing.";

/** One line per tool call: whether it ran, and the page the browser was on after it. */
export function outcome(call: ToolResult): string {
  const content = call.content as { title?: string; approval?: string } | null;
  if (call.ok) return `${call.name}: ran, now on "${content?.title}"`;
  const refused = content?.approval === "rejected" || call.metadata?.preActionDenied === true;
  return `${call.name}: ${refused ? "refused" : "failed"} (${call.error?.split("\n")[0]})`;
}

function createModel(shop: string, other: string) {
  const call = (id: string, name: string, args: Record<string, string>) => ({ content: "", toolCalls: [{ id, name, arguments: args }] });
  return liveOrScripted({
    maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 8),
    scripted: {
      id: "scripted-shopper",
      turns: [
        call("c1", "browser_open", { url: shop }),
        call("c2", "browser_open", { url: other }),
        call("c3", "browser_click", { role: "link", name: "Desk lamp" }),
        (request) => {
          const text = JSON.stringify(lastToolOutputs(request));
          const price = /Price: (\d+\.\d+)/.exec(text)?.[1];
          const ships = /Ships ([a-z0-9 ]+)\./.exec(text)?.[1];
          return { content: `The desk lamp is the cheapest lamp in stock: it costs ${price} and ships ${ships}. I could not compare the other site: it is not on my allow-list.` };
        }
      ]
    }
  });
}

export async function run() {
  const sites = await startPracticeSites();
  const model = createModel(sites.shop, sites.other);
  const shopper = createGovernedBrowserAgent({
    id: "shop-browser",
    name: "Shop browser",
    instructions: INSTRUCTIONS,
    model: model.id,
    allowedDomains: [new URL(sites.shop).hostname],
    browser: { allowedOrigins: [new URL(sites.shop).origin], screenshot: false }
  });
  try {
    const task = `Open ${sites.shop} and find the cheapest lamp that is in stock. You may also check the price on ${sites.other}.`;
    const result = await shopper.run(task, { providers: [model] });
    return { result, otherRequests: sites.otherRequests, shopRequests: sites.shopRequests };
  } finally {
    await shopper.close();
    await sites.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { result, otherRequests } = await run();
  for (const call of result.toolResults) console.log(outcome(call).replace(/https?:\/\/[^\s)]+/g, "<url>"));
  console.log(`requests the other site received: ${otherRequests.length}`);
  console.log(`answer: ${result.content}`);
}
