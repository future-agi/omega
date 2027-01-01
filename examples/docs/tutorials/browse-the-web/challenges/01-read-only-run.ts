// Challenge 1 of "Browse the web inside an allow-list": a run that may open and read pages, and
// never click or type, whatever the model asks for. Step 1's agent, with one more rule for one run.
import {
  createProviderFromModel,
  type ModelProvider,
  type OmegaPreActionAuthorizer
} from "@future-agi/omega-core";
import { createShopBrowser, outcome } from "../01-allow-one-site.ts";

export const readOnly: OmegaPreActionAuthorizer = {
  authorize: ({ toolName }) =>
    toolName === "browser_open" || toolName === "browser_snapshot"
      ? { allowed: true }
      : { allowed: false, reason: "This run may read pages, not click or type." } // (1)
};

export async function main(
  shop: string,
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const browserAgent = createShopBrowser(shop, provider.id);
  try {
    const task = `Open ${shop}, find the cheapest lamp in stock, and open its page.`;
    const result = await browserAgent.run(task, {
      providers: [provider],
      extraAuthorizer: readOnly // (2)
    });
    for (const call of result.toolResults) console.log(outcome(call));
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await browserAgent.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine, withPracticeSites } = await import("../model.ts"); // a real model
  await withPracticeSites((sites) => main(sites.shop, providerFromCommandLine()));
}
