// Tutorial "Browse the web inside an allow-list", step 1: a browser agent that may use one site.
// Each step is a complete program that imports what the steps before it built.
import { createGovernedBrowserAgent, type OmegaBrowserToolsProviderOptions } from "@future-agi/omega-browser-tools-provider";
import { createProviderFromModel, type ModelProvider, type ToolResult } from "@future-agi/omega-core";

export const INSTRUCTIONS =
  "You shop for lamps with the browser tools. Answer in at most two sentences, from what the " +
  "pages say. When a tool is refused, say so instead of guessing.";

export function createShopBrowser(shop: string, model: string, more: OmegaBrowserToolsProviderOptions = {}) {
  return createGovernedBrowserAgent({
    id: "shop-browser",
    name: "Shop browser",
    instructions: INSTRUCTIONS,
    model,
    allowedDomains: [new URL(shop).hostname], // (1)
    browser: { ...more, allowedOrigins: [new URL(shop).origin], screenshot: false } // (2)
  });
}

/** One line per tool call: whether it ran, and the page the browser was on after it. */
export function outcome(call: ToolResult): string {
  const content = call.content as { title?: string; approval?: string } | null;
  if (call.ok) return `${call.name}: ran, now on "${content?.title}"`;
  const refused = content?.approval === "rejected" || call.metadata?.preActionDenied === true;
  const verdict = refused ? "refused" : "failed";
  return `${call.name}: ${verdict} (${call.error?.split("\n")[0]})`;
}

export async function main(
  shop: string,
  other: string,
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna") // (1)
) {
  const browserAgent = createShopBrowser(shop, provider.id);
  try {
    const task = `Open ${shop} and list its lamps. Then check the desk lamp's price on ${other}.`;
    const result = await browserAgent.run(task, { providers: [provider] }); // (2)
    for (const call of result.toolResults) console.log(outcome(call));
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await browserAgent.close(); // (3)
  }
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine, withPracticeSites } = await import("./model.ts"); // a real model
  await withPracticeSites((sites) => main(sites.shop, sites.other, providerFromCommandLine()));
}
