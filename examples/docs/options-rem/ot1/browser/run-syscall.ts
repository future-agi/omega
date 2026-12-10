// The governed agent with a syscall table: every browser tool declares the browser.control permission,
// so a principal that holds only browser read is refused after the host gate has allowed the open.
import { createGovernedBrowserAgent } from "@omega/browser-tools-provider";
import {
  capabilitySet,
  createSyscallTable,
  InMemoryOmegaAuditLogStore,
  InMemoryTraceSink
} from "@omega/core";

export async function main(site = "http://127.0.0.1:8080/") {
  const trace = new InMemoryTraceSink();
  const syscallTable = createSyscallTable({
    policy: { roles: [] },
    auditLog: new InMemoryOmegaAuditLogStore(),
    grantsFor: () => capabilitySet([{ surface: "browser", grants: ["read"] }]) // (1)
  });
  const browserAgent = createGovernedBrowserAgent({
    model: "openai:gpt-4o-mini",
    allowedDomains: [new URL(site).hostname],
    browser: { allowedOrigins: [new URL(site).origin], screenshot: false }
  });
  try {
    const result = await browserAgent.run("Track order 1042.", {
      syscallTable,
      syscallPrincipal: { id: "agent:order-reader", roles: [] }, // (2)
      trace
    });
    const lines = result.toolResults.map((call) =>
      `${call.name}: ${call.ok ? "ran" : `refused (${call.error})`}`);
    const checks = trace.events.flatMap((event) => {
      if (event.kind === "tool.preaction.authorized") {
        return [`host gate ${event.data.allowed === true ? "allow" : "deny"}`];
      }
      return event.kind === "tool.syscall.authorized" ? [`syscall ${event.data.decision}`] : [];
    });
    lines.push(`checks, in order: ${checks.join(", ")}`); // (3)
    for (const line of lines) console.log(line);
    return { result, lines };
  } finally {
    await browserAgent.close();
  }
}
