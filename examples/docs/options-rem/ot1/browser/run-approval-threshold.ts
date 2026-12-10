// The governed agent with the approval threshold raised above the browser tools' risk: the approval
// handler is never asked, and the host gate still refuses the off-list open as a pre-action check.
import { createGovernedBrowserAgent } from "@omega/browser-tools-provider";
import { InMemoryTraceSink } from "@omega/core";

export async function main(site = "http://127.0.0.1:8080/") {
  const trace = new InMemoryTraceSink();
  const browserAgent = createGovernedBrowserAgent({
    model: "openai:gpt-4o-mini",
    allowedDomains: [new URL(site).hostname],
    browser: { allowedOrigins: [new URL(site).origin], screenshot: false }
  });
  try {
    const result = await browserAgent.run("Track order 1042.", {
      approvalRiskThreshold: "critical", // (1)
      trace
    });
    const events = (kind: string) => trace.events.filter((event) => event.kind === kind);
    const lines = result.toolResults.map((call) =>
      `${call.name}: ${call.ok ? "ran" : `refused (${call.error})`}`);
    lines.push(`approval requests: ${events("tool.approval.requested").length}`); // (2)
    const decisions = events("tool.preaction.authorized").map((event) =>
      event.data.allowed === true ? "allow" : "deny");
    lines.push(`pre-action decisions: ${decisions.join(", ")}`); // (3)
    for (const line of lines) console.log(line);
    return { result, lines };
  } finally {
    await browserAgent.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
