// Challenge 3 of the ship-to-production tutorial: the promoted release misbehaves in production.
// Record the rollback, with who decided and why; your deploy system serves the previous image.
import {
  createPromotedAgentReleaseRecord,
  createRolledBackAgentReleaseRecord,
  type AgentReleaseRecord
} from "@future-agi/omega-core";

export function main(ready: AgentReleaseRecord) {
  const promoted = createPromotedAgentReleaseRecord(ready, { environment: "production" });
  const rolledBack = createRolledBackAgentReleaseRecord(promoted, {
    rolledBackBy: "on-call",
    reason: "refund errors above 1% after the release"
  });
  const of = rolledBack.rollbackOf === promoted.id ? "the promoted record" : rolledBack.rollbackOf;
  console.log(`${rolledBack.status} in ${rolledBack.environment}, rollbackOf ${of}`);
  try {
    createPromotedAgentReleaseRecord(rolledBack, { environment: "production" });
  } catch (error) {
    const firstLine = (error as Error).message.split("\n")[0]!;
    console.log(`promote it again: ${firstLine.replace(/rel_\w+/, "<release id>")}`);
  }
  return rolledBack;
}
