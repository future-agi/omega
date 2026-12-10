// Drive a browser that runs somewhere else, such as one a hosted browser service starts for you,
// over the Chrome DevTools Protocol. The governed agent attaches instead of launching one, and its
// gates and the origin boundary stay in front of every call.
import { createGovernedBrowserAgent } from "@omega/browser-tools-provider";

export async function main(cdpEndpoint: string, site = "http://127.0.0.1:8080/") {
  const browserAgent = createGovernedBrowserAgent({
    model: "openai:gpt-4o-mini",
    allowedDomains: [new URL(site).hostname],
    browser: {
      cdpEndpoint, // (1)
      allowedOrigins: [new URL(site).origin], // (2)
      screenshot: false
    }
  });
  try {
    const result = await browserAgent.run(`Open ${site} and tell me when order 1042 shipped.`);
    for (const call of result.toolResults) {
      console.log(`${call.name}: ${call.ok ? "ran" : `refused (${call.error})`}`);
    }
    console.log(`answer: ${result.content}`);
    return result;
  } finally {
    await browserAgent.close(); // (3)
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]!, process.argv[3]);
