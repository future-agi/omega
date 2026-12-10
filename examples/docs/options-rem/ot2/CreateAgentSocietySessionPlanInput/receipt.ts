// Options example: CreateAgentSocietySessionReceiptInput. createAgentSocietySessionReceipt checks a
// trace against a plan: plan, trace, generatedAt, now, receiptId and metadata.
import {
  createAgentInteractionEvent,
  createAgentSocietySessionPlan,
  createAgentSocietySessionReceipt,
  createContextLease,
  type CreateAgentSocietySessionReceiptInput,
  type InteractionTrace
} from "@omega/core";
import { at, lead, society, trace } from "./plan.ts";

export async function main() {
  const plan = createAgentSocietySessionPlan({
    society, topicId: "ship-2.4.0", question: "Ship 2.4.0 today?",
    objective: "Decide whether 2.4.0 ships.", createdAt: at,
    remotePeerTrustEvidenceRefs: { "agent:vendor": ["a2a-card:vendor/signed"] }
  });
  const lease = createContextLease({ id: "lease-release-notes", issuer: lead,
    holder: { id: "agent:critic" }, refs: [{ kind: "memory", id: "mem_release_notes" }],
    permissions: ["read"], createdAt: at, expiresAt: "2026-09-25T12:00:00.000Z" });
  const leased: InteractionTrace = { ...trace, events: [...trace.events,
    createAgentInteractionEvent("agent.context_lease.created", { id: "lease-event",
      timestamp: at, contextLease: lease })] }; // (1)
  const check = (input: Partial<CreateAgentSocietySessionReceiptInput>) => {
    const receipt = createAgentSocietySessionReceipt({ plan, trace: leased, ...input });
    return { id: receipt.receiptId, status: receipt.status, metadata: receipt.metadata,
      issues: receipt.issues.map((issue) => issue.code).join(", ") || "none" };
  };

  const morning = check({ generatedAt: "2026-09-25T11:00:00.000Z" }); // (2)
  const evening = check({ generatedAt: "2026-09-25T18:00:00.000Z" });
  const asOfMorning = check({ generatedAt: "2026-09-25T18:00:00.000Z",
    now: "2026-09-25T11:00:00.000Z" }); // (3)
  const tagged = check({ generatedAt: "2026-09-25T11:00:00.000Z", metadata: { run: "nightly" } });
  const named = check({ generatedAt: "2026-09-25T11:00:00.000Z",
    receiptId: "board-2.4.0-receipt" }); // (4)
  return {
    morning: `${morning.status}: ${morning.issues}`,
    evening: `${evening.status}: ${evening.issues}`,
    asOfMorning: `${asOfMorning.status}: ${asOfMorning.issues}`,
    derivedId: morning.id.replace(/[0-9a-f]{16}$/, "<16 hex digits>"),
    sameInputSameId: check({ generatedAt: "2026-09-25T11:00:00.000Z" }).id === morning.id,
    metadataChangesTheId: tagged.id !== morning.id,
    recorded: tagged.metadata,
    named: named.id
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
