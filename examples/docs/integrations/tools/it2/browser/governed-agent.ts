// A browser agent that may act only on the sites you list. createGovernedBrowserAgent wires a
// Playwright browser, the browser tools and a gate that decides each browser action before it runs.
import { createGovernedBrowserAgent } from "@omega/browser-tools-provider";

export async function main(site = "http://127.0.0.1:8080/") {
  const browserAgent = createGovernedBrowserAgent({
    model: "openai:gpt-4o-mini",
    allowedDomains: [new URL(site).hostname], // (1)
    browser: { allowedOrigins: [new URL(site).origin], screenshot: false } // (2)
  });
  try {
    const task = `Open ${site} and tell me when order 1042 shipped.`;
    const result = await browserAgent.run(task); // (3)
    for (const call of result.toolResults) {
      console.log(`${call.name}: ${call.ok ? "ran" : `refused (${call.error})`}`);
    }
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await browserAgent.close(); // (4)
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
