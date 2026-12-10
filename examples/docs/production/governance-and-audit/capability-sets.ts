// The three capability-set builders, checked against the same three tool calls.
import {
  InMemoryOmegaAuditLogStore,
  capabilitiesFromAllowedTools,
  capabilitySet,
  createSyscallTable,
  fullTrustCapabilitySet,
  syscallForToolCall,
  type CapabilitySet,
  type ToolPermissionRequirement
} from "@omega/core";
import { notifyPermission, postWebhook, readTicket, readTicketPermission } from "./tools.ts";

const deletePermission: ToolPermissionRequirement = {
  ...readTicketPermission,
  id: "tickets.delete",
  label: "Delete tickets",
  grants: ["delete"]
};

const toolkit = [readTicket, postWebhook];

export const SETS: readonly (readonly [string, CapabilitySet])[] = [
  ["capabilitySet", capabilitySet([{ surface: "document", grants: ["read"] }])], // (1)
  ["capabilitiesFromAllowedTools", capabilitiesFromAllowedTools(toolkit)], // (2)
  ["fullTrustCapabilitySet", fullTrustCapabilitySet()] // (3)
];

const CALLS = [
  ["read_ticket", readTicketPermission],
  ["post_webhook", notifyPermission],
  ["delete_ticket", deletePermission]
] as const;

export async function main() {
  const rows: string[] = [];
  for (const [label, grants] of SETS) {
    const table = createSyscallTable({
      policy: { roles: [] },
      auditLog: new InMemoryOmegaAuditLogStore(),
      grantsFor: () => grants
    });
    const cells = [];
    for (const [toolName, permission] of CALLS) {
      const principal = { id: "agent:support", roles: [] };
      const annotations = { permissions: [permission] };
      const syscall = syscallForToolCall({ principal, toolName, callId: toolName, annotations });
      cells.push((await table.authorize(syscall)).decision.padEnd(14));
    }
    rows.push(`${label.padEnd(30)}${cells.join("").trimEnd()}`);
  }
  console.log(`${"".padEnd(30)}${CALLS.map(([name]) => name.padEnd(14)).join("").trimEnd()}`);
  for (const row of rows) console.log(row);
  return rows;
}

if (process.argv[1] === import.meta.filename) await main();
