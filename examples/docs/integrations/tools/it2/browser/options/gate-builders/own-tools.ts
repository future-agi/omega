// The governed agent's two gates, built by hand in front of tools you choose. One set of gate
// options feeds both builders, so the approval handler and the pre-action authorizer agree:
// browser_links joins the trusted read-only tools; any other tool outside the policy is denied.
import {
  createBrowserApprovalHandler,
  createBrowserDomainAllowlistAuthorizer,
  createBrowserToolsForProvider,
  createOmegaPlaywrightBrowserToolsProvider
} from "@omega/browser-tools-provider";
import { runAgent } from "@omega/core";

export async function main(site = "http://127.0.0.1:8080/") {
  const provider = createOmegaPlaywrightBrowserToolsProvider({
    allowedOrigins: [new URL(site).origin],
    screenshot: false
  });
  const gate = {
    allowedDomains: [new URL(site).hostname],
    currentUrl: () => provider.currentUrl(), // (1)
    trustedTools: ["browser_snapshot", "browser_links"] // (2)
  };
  try {
    const agent = {
      name: "Order links",
      instructions: "Open the page you are given and list its links.",
      model: "openai:gpt-4o-mini",
      tools: ["browser_open", "browser_links", "browser_fill_form"] // (3)
    };
    const result = await runAgent(agent, `Open ${site} and list its links.`, {
      tools: createBrowserToolsForProvider(provider), // (4)
      approveTool: createBrowserApprovalHandler(gate), // (5)
      preActionAuthorizer: createBrowserDomainAllowlistAuthorizer(gate)
    });
    for (const call of result.toolResults) {
      console.log(`${call.name}: ${call.ok ? "ran" : `refused (${call.error})`}`);
    }
    return result;
  } finally {
    await provider.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
