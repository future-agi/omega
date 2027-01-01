// Tutorial "Browse the web inside an allow-list", step 3: a link on the shop redirects to another
// site. The same task runs twice: with the host gate alone, then with step 1's origin boundary too.
import { createGovernedBrowserAgent } from "@future-agi/omega-browser-tools-provider";
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { createShopBrowser, INSTRUCTIONS, outcome } from "./01-allow-one-site.ts";

/** Step 1's agent without `allowedOrigins`: only the host gate decides. */
export function createHostGateOnlyBrowser(shop: string, model: string) {
  return createGovernedBrowserAgent({
    id: "shop-browser",
    name: "Shop browser",
    instructions: INSTRUCTIONS,
    model,
    allowedDomains: [new URL(shop).hostname],
    browser: { screenshot: false } // (1)
  });
}

export const AGENTS = [
  ["host gate only", createHostGateOnlyBrowser],
  ["host gate and origin boundary", createShopBrowser] // (2)
] as const;

export async function main(
  shop: string,
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const task = `Open ${shop}, follow its Price match link and apply it to the desk lamp.`;
  const results = [];
  for (const [label, create] of AGENTS) {
    const browserAgent = create(shop, provider.id);
    try {
      const result = await browserAgent.run(task, { providers: [provider] });
      console.log(label);
      for (const call of result.toolResults) console.log(`  ${outcome(call)}`);
      console.log(`  answer: ${result.content}`);
      results.push(result);
    } finally {
      await browserAgent.close();
    }
  }
  return results;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine, withPracticeSites } = await import("./model.ts"); // a real model
  await withPracticeSites((sites) => main(sites.shop, providerFromCommandLine()));
}
