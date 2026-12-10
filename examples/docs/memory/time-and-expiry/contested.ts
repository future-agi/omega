import {
  InMemoryMemoryStore,
  MemoryTemporalError,
  createBitemporalEnvelope,
  openTemporalContradictionDecision,
  planFromResolvedDecision,
  resolveTemporalContradictionDecision,
  type BitemporalEnvelopeInput
} from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (content: string) =>
    store.put({ scope: "global", content, tags: [], importance: 0.9 });
  const current = await put("Refunds are approved by the support lead.");
  const incoming = await put("Refunds are approved by the finance team."); // (1)
  const heldInput = { validFrom: "2025-01-01", recordedAt: "2025-01-01" };
  const incomingInput = { validFrom: "2026-02-01", recordedAt: "2026-02-03" };
  const held = { id: current.id, authority: "human" as const,
    envelope: createBitemporalEnvelope(heldInput) };
  const next = { id: incoming.id, authority: "observed" as const,
    envelope: createBitemporalEnvelope(incomingInput) };

  const decision = openTemporalContradictionDecision({ // (2)
    id: "dec-refunds", openedAt: "2026-02-03", scopeKey: "global", held, incoming: next,
    basis: "content-key", subjectKey: "refunds.approver",
    heldSummary: "support lead approves", incomingSummary: "finance approves"
  });
  const contest = (id: string, input: BitemporalEnvelopeInput) => store.applyTemporalEnvelope(
    id, createBitemporalEnvelope({ ...input, openDecisionId: decision.id }));
  await contest(current.id, heldInput); // (3)
  await contest(incoming.id, incomingInput);

  const ask = async () => (await store.search({ text: "refunds approved", scopes: ["global"] }))
    .map((hit) => `${hit.record.content} contested=${hit.temporal?.contested}`);
  const whileOpen = await ask();
  console.log(`open, ${decision.conflictClass}, needs ${decision.requiredAuthority}:`);
  for (const line of whileOpen) console.log(`  ${line}`);

  let systemRefused = "";
  try {
    resolveTemporalContradictionDecision(decision, {
      at: "2026-02-04", by: "system", verdict: "accept-incoming", rationale: "newer" // (4)
    }, { authenticatedCaller: "system" });
  } catch (error) {
    if (!(error instanceof MemoryTemporalError)) throw error;
    systemRefused = error.code;
  }
  const resolved = resolveTemporalContradictionDecision(decision, {
    at: "2026-02-05", by: "dana@acme.example", verdict: "accept-incoming",
    rationale: "Finance took over refunds on 1 February; confirmed with the policy owner." // (5)
  }, { authenticatedCaller: "dana@acme.example" });
  const plan = planFromResolvedDecision(resolved, held, next); // (6)
  await store.applyTemporalEnvelope(current.id, plan!.heldEnvelope);
  await store.applyTemporalEnvelope(incoming.id, plan!.incomingEnvelope);
  const afterResolve = await ask();
  console.log(`system sign-off: ${systemRefused}; resolved by ${resolved.resolution?.by}`);
  for (const line of afterResolve) console.log(`  ${line}`);
  return { decision, resolved, whileOpen, afterResolve, systemRefused };
}

if (process.argv[1] === import.meta.filename) await main();
