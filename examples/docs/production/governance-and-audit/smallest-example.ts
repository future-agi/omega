// Least privilege with a keyed audit ledger in a file: the agent may read tickets and nothing else.
import { FileOmegaAuditLogStore, capabilitySet, createSyscallTable, runAgent } from "@omega/core";
import { postWebhook, readTicket } from "./tools.ts";

export async function main(ledgerFile = ".omega/audit-log.json") {
  const secret = process.env.AUDIT_LOG_KEY;
  if (!secret) throw new Error("Set AUDIT_LOG_KEY to the ledger's signing key.");
  const auditLog = new FileOmegaAuditLogStore(ledgerFile, Buffer.from(secret, "base64")); // (1)

  const syscallTable = createSyscallTable({
    policy: { roles: [] },
    auditLog,
    grantsFor: () => capabilitySet([{ surface: "document", grants: ["read"] }]) // (2)
  });
  const result = await runAgent(
    {
      name: "Support desk",
      instructions: "Read the ticket, then notify on-call with post_webhook.",
      model: "openai:gpt-4o-mini",
      tools: [readTicket, postWebhook]
    },
    "Ticket T-42 just came in.",
    { syscallTable, syscallPrincipal: { id: "agent:support-desk", roles: [] } } // (3)
  );

  for (const call of result.toolResults) {
    console.log(`${call.name}: ${call.ok ? "ran" : JSON.stringify(call.content)}`);
  }
  for (const entry of await auditLog.list()) { // (4)
    const { decision, action, resource, resourceId } = entry.authorization;
    console.log(`ledger: ${decision} ${action} on ${resource} for ${resourceId}`);
  }
  console.log(`chain: ${JSON.stringify(await auditLog.verifyChain())}`); // (5)
  return { result, auditLog };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
