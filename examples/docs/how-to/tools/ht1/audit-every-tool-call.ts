// How-to "Audit every tool call": each tool declares what it touches, the agent holds only what it
// needs, and every call it makes, allowed or refused, lands in a signed, hash-chained ledger file.
// Each `### Step` on the page includes one range of this file, in order.
import {
  FileOmegaAuditLogStore,
  capabilitySet,
  createSyscallTable,
  runAgent,
  tool,
  type OmegaAuditLogStore
} from "@omega/core";

// Step 1: say what each tool touches.
export const readTicket = tool({
  name: "read_ticket",
  description: "Read a support ticket by id.",
  inputSchema: { ticketId: "string" },
  annotations: {
    permissions: [{
      id: "tickets.read", label: "Read tickets", surface: "document", grants: ["read"], // (1)
      scope: "app", reason: "Reads ticket text.", risk: "low", duration: "per-call"
    }]
  },
  execute: ({ ticketId }: { ticketId: string }) => ({ ticketId, text: "EU checkout fails." })
});

export const postWebhook = tool({
  name: "post_webhook",
  description: "Post a message to the on-call channel.",
  inputSchema: { text: "string" },
  annotations: {
    permissions: [{
      id: "oncall.notify", label: "Notify on-call", surface: "network", grants: ["send"],
      scope: "app", reason: "Sends data out of the process.", risk: "medium", duration: "per-call"
    }]
  },
  execute: ({ text }: { text: string }) => ({ posted: true, text })
});

export const draftReply = tool({
  name: "draft_reply",
  description: "Draft a reply to the customer.",
  inputSchema: { text: "string" },
  execute: ({ text }: { text: string }) => ({ draft: text }) // (2)
});

// Step 2: open a signed ledger.
export function openLedger(file: string) {
  const key = process.env.AUDIT_LOG_KEY;
  if (!key) throw new Error("Set AUDIT_LOG_KEY to the ledger's signing key, base64.");
  return new FileOmegaAuditLogStore(file, Buffer.from(key, "base64")); // (1)
}

// Step 3: grant the agent only what it needs, and record every call.
export function leastPrivilege(auditLog: OmegaAuditLogStore) {
  return createSyscallTable({
    policy: { roles: [] },
    auditLog,
    grantsFor: () => capabilitySet([{ surface: "document", grants: ["read"] }]), // (1)
    recordUnprivileged: true // (2)
  });
}

// Step 4: run the agent under the table, then read and verify the ledger.
export async function main(file = ".omega/audit-log.json") {
  const auditLog = openLedger(file);
  const result = await runAgent(
    {
      name: "Support desk",
      instructions: "Read the ticket, tell on-call, and draft a reply.",
      model: "openai:gpt-4o-mini",
      tools: [readTicket, postWebhook, draftReply]
    },
    "Ticket T-42 just came in.",
    {
      syscallTable: leastPrivilege(auditLog),
      syscallPrincipal: { id: "agent:support-desk", roles: [] } // (1)
    }
  );
  for (const entry of (await auditLog.list()).reverse()) {
    const { decision, action, resource, resourceId } = entry.authorization;
    console.log(`${decision} ${action} ${resource}:${resourceId}`);
  }
  console.log(`chain: ${JSON.stringify(await auditLog.verifyChain())}`); // (2)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
