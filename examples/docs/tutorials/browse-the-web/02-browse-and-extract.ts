// Tutorial "Browse the web inside an allow-list", step 2: read a table, follow a link, and answer
// from the page it leads to. The agent is step 1's.
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { createShopBrowser, outcome } from "./01-allow-one-site.ts";

export async function main(
  shop: string,
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const browserAgent = createShopBrowser(shop, provider.id);
  try {
    const task =
      `Open ${shop}. Find the cheapest lamp that is in stock, open its page, and tell me ` +
      "its price and when it ships.";
    const result = await browserAgent.run(task, { providers: [provider] });
    for (const call of result.toolResults) console.log(outcome(call)); // (1)
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await browserAgent.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine, withPracticeSites } = await import("./model.ts"); // a real model
  await withPracticeSites((sites) => main(sites.shop, providerFromCommandLine()));
}
