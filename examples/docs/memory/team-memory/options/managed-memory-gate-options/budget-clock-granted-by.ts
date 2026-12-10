// defaultTokenBudget, now and grantedBy: the budget a recall packs under when it names none, the
// clock for grants and recalls, and the author recorded on a gate-local grant.
import { createManagedMemoryGate, createMemoryEventLog, createMemoryScopeRef } from "@omega/memory";

export async function main() {
  const gate = createManagedMemoryGate({
    eventLog: createMemoryEventLog(),
    defaultTokenBudget: 60, // (1)
    now: () => "2026-09-01T09:00:00.000Z", // (2)
    grantedBy: "ops-console" // (3)
  });
  const scope = createMemoryScopeRef({ id: "org:acme/team:ops/agent:bot", scope: "agent" });
  const grant = gate.grant(scope, "bot", ["read", "write"]);
  for (const text of ["Drain the queue before a restart.", "Page the on-call lead for P1s."]) {
    gate.write({ principalId: "bot", scope, content: { text } });
  }
  const small = await gate.recall({ principalId: "bot", scope });
  const large = await gate.recall({ principalId: "bot", scope, tokenBudget: 400 });
  return {
    grant: { grantedBy: grant.grantedBy, grantedAt: grant.grantedAt },
    small: { budget: small.tokenBudget, items: small.items.length, packedAt: small.packedAt },
    large: { budget: large.tokenBudget, items: large.items.length }
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
