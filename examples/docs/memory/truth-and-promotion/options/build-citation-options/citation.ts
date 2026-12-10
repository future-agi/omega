// BuildCitationOptions: the provenance line a recalled memory carries into a model's context.
import {
  MemoryReadError,
  buildCitation,
  createMemoryEventLog,
  createMemoryScopeRef,
  renderCitation
} from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog({ now: () => "2026-09-25T09:00:00.000Z" });
  const scope = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const claim = log.append({ id: "mev_terms", kind: "claim", scope, tags: ["billing"],
    producer: { id: "billing-agent", source: "runtime" }, groundTruthReceiptRef: "gtr-terms",
    content: { text: "Invoices are due in 30 days." } });

  const lines = {
    "no options": renderCitation(buildCitation(claim)), // (1)
    "tier from the log": renderCitation(buildCitation(claim, { tier: "durable" })), // (2)
    "redacted": renderCitation(buildCitation(claim, { redacted: true })) // (3)
  };
  for (const [label, line] of Object.entries(lines)) console.log(`${label}: ${line}`);

  const deletion = log.append({ kind: "delete", scope, producer: { id: "ops", source: "user" },
    targetEventId: claim.id, reason: "Superseded by the new terms." });
  let refused = "";
  try {
    buildCitation(deletion); // (4)
  } catch (error) {
    if (!(error instanceof MemoryReadError)) throw error;
    refused = error.code;
  }
  console.log(`a delete event: ${refused}`);
  return { lines, refused, claimId: claim.id };
}

if (process.argv[1] === import.meta.filename) await main();
