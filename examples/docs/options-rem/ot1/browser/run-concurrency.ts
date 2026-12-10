// The governed agent with toolConcurrency 4: the model asks for two snapshots in one turn, and they
// still run one after the other, because every browser tool is marked serial.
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
    const result = await browserAgent.run("Read the order page twice.", {
      toolConcurrency: 4, // (1)
      approvalRiskThreshold: "critical", // (2)
      trace
    });
    const steps = trace.events.flatMap((event) =>
      (event.kind === "tool.started" || event.kind === "tool.finished") &&
      event.data.name === "browser_snapshot"
        ? [`${String(event.data.callId).slice(-1)} ${event.kind.slice(5)}`]
        : []);
    const lines = [
      `tool calls: ${result.toolResults.map((call) => call.name).join(", ")}`,
      `snapshots: ${steps.join(", ")}` // (3)
    ];
    for (const line of lines) console.log(line);
    return { result, lines };
  } finally {
    await browserAgent.close();
  }
}
