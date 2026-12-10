// The governed agent's run options: runAgent's options pass through run(), except the approval
// handler, which the gate always supplies.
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
      run: { sessionId: "support-42" }, // (1)
      trace, // (2)
      maxTurns: 2, // (3)
      approveTool: () => ({ approved: true }) // (4)
    });
    const lines = [`session: ${result.sessionId}`];
    for (const call of result.toolResults) {
      lines.push(`${call.name}: ${call.ok ? "ran" : `refused (${call.error})`}`);
    }
    const decided = trace.events.filter((event) => event.kind === "tool.approval.resolved");
    lines.push(`approvals decided by: ${decided.map((event) => event.data.reviewerId).join(", ")}`);
    const requests = trace.events.filter((event) => event.kind === "model.requested");
    lines.push(`model requests: ${requests.length}; the last offers ` +
      `toolChoice ${requests.at(-1)?.data.toolChoice}`);
    for (const line of lines) console.log(line);
    return { result, lines };
  } finally {
    await browserAgent.close();
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
