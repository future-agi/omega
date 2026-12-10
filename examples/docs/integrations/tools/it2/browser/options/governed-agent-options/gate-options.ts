// trustedTools, id, name, instructions, and run()'s extraAuthorizer: which tools skip the
// navigation check, what the agent is called and told, and an extra rule that narrows the gate.
import { createGovernedBrowserAgent } from "@omega/browser-tools-provider";
import type { OmegaPreActionAuthorizer } from "@omega/core";

const noClicks: OmegaPreActionAuthorizer = {
  authorize: ({ toolName }) =>
    toolName === "browser_click"
      ? { allowed: false, reason: "this run may read pages but not click" } // (1)
      : { allowed: true }
};

export async function main(site = "http://127.0.0.1:8080/") {
  const browserAgent = createGovernedBrowserAgent({
    id: "order-reader", // (2)
    name: "Order reader",
    instructions: "Read the order page and answer in one sentence. Do not change anything.",
    model: "openai:gpt-4o-mini",
    allowedDomains: [new URL(site).hostname],
    trustedTools: [], // (3)
    browser: { allowedOrigins: [new URL(site).origin], screenshot: false }
  });
  try {
    const result = await browserAgent.run("Track order 1042.", {
      extraAuthorizer: noClicks // (4)
    });
    const lines = [`agent: ${browserAgent.agent.id} (${browserAgent.agent.name})`];
    for (const call of result.toolResults) {
      lines.push(`${call.name}: ${call.ok ? "ran" : `refused (${call.error})`}`);
    }
    for (const line of lines) console.log(line);
    return { result, lines };
  } finally {
    await browserAgent.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
