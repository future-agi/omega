// OmegaAuditLogFilter: narrow `list()` to the entries you are looking for.
import {
  InMemoryOmegaAuditLogStore,
  capabilitySet,
  createSyscallTable,
  syscallForToolCall,
  type CapabilitySet,
  type OmegaAuditLogFilter
} from "@omega/core";
import { notifyPermission, readTicketPermission } from "../../tools.ts";

const GRANTS: Record<string, CapabilitySet> = {
  "agent:support": capabilitySet([{ surface: "document", grants: ["read"] }]),
  "agent:oncall": capabilitySet([
    { surface: "document", grants: ["read"] },
    { surface: "network", grants: ["send"] }
  ])
};

export async function main() {
  const auditLog = new InMemoryOmegaAuditLogStore();
  const table = createSyscallTable({
    policy: { roles: [] },
    auditLog,
    grantsFor: (principal) => GRANTS[principal.id] ?? capabilitySet([])
  });
  const call = async (principalId: string, toolName: string) => {
    const permissions = toolName === "read_ticket" ? [readTicketPermission] : [notifyPermission];
    const principal = { id: principalId, roles: [] };
    const callId = `${principalId}:${toolName}`;
    const annotations = { permissions };
    const syscall = syscallForToolCall({ principal, toolName, callId, annotations });
    await table.authorize(syscall);
  };
  await call("agent:support", "read_ticket");
  await call("agent:support", "post_webhook");
  await call("agent:oncall", "read_ticket");
  await call("agent:oncall", "post_webhook");
  await call("agent:support", "post_webhook");

  const show = async (filter: OmegaAuditLogFilter) =>
    (await auditLog.list(filter)).map(({ authorization: a }) =>
      `${a.principalId} ${a.decision} ${a.action} ${a.resource} ${a.resourceId}`
    );
  return {
    denied: await show({ decision: "deny" }), // (1)
    oneAgent: await show({ principalId: "agent:oncall" }), // (2)
    network: await show({ resource: "network", action: "send" }), // (3)
    oneTool: await show({ resourceId: "read_ticket" }), // (4)
    newest: await show({ limit: 1 }) // (5)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
