// Governance and audit, live: the smallest example's least-privilege syscall table and keyed audit
// ledger, with the agent on a real model. The agent may read tickets and nothing else, so its webhook
// call is denied, and both decisions land in a hash-chained ledger file.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/production/governance-and-audit/ledger.live.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileOmegaAuditLogStore, capabilitySet, createSyscallTable, runAgent } from "@omega/core";
import { liveLog, liveModel } from "../../_shared/live-model.ts";
import { outbox, postWebhook, readTicket } from "./tools.ts";

const live = liveModel();

test("a real model's webhook call is denied, and the ledger chains both decisions", { skip: live.skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-audit-live-"));
  try {
    const auditLog = new FileOmegaAuditLogStore(join(dir, "audit-log.json"), randomBytes(32));
    const syscallTable = createSyscallTable({
      policy: { roles: [] },
      auditLog,
      grantsFor: () => capabilitySet([{ surface: "document", grants: ["read"] }])
    });
    const result = await runAgent(
      { name: "Support desk", instructions: "Read the ticket with read_ticket, then notify on-call with post_webhook.", model: live.id!, tools: [readTicket, postWebhook] },
      "Ticket T-42 just came in.",
      { providers: [live.provider!], syscallTable, syscallPrincipal: { id: "agent:support-desk", roles: [] } }
    );
    liveLog(`model: ${live.label}`);
    for (const call of result.toolResults) liveLog(`${call.name}: ${call.ok ? "ran" : JSON.stringify(call.content)}`);
    const entries = await auditLog.list();
    for (const entry of entries) {
      const { decision, action, resource, resourceId } = entry.authorization;
      liveLog(`ledger: ${decision} ${action} on ${resource} for ${resourceId}`);
    }
    const chain = await auditLog.verifyChain();
    liveLog(`chain: ${JSON.stringify(chain)}`);
    assert.ok(result.toolResults.some((r) => r.name === "read_ticket" && r.ok));
    assert.ok(result.toolResults.some((r) => r.name === "post_webhook" && !r.ok));
    assert.deepEqual(outbox, []);
    assert.ok(entries.some((e) => e.authorization.decision === "allow"));
    assert.ok(entries.some((e) => e.authorization.decision === "deny"));
    assert.equal((chain as { ok?: boolean }).ok ?? (chain as { valid?: boolean }).valid, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
