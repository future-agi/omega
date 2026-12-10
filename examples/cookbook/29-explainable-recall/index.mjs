/**
 * Cookbook 29: explainable recall. An on-call agent answers from memory; then you ask the store why
 * it recalled exactly those records: every score term as raw x weight = points, the graph hop that
 * reached a record with no word in common with the question, who wrote each record, and which gate
 * held back everything else.
 *
 * The explanation re-runs the agent's recall query with diagnostics on and rebuilds the ranking
 * arithmetic from the ranker's own signals. When the terms do not add up to the score it says so
 * (`arithmeticReconciled: false`) instead of presenting a tidy story. Records of another tenant are
 * counted and never itemized.
 *
 * Keyless by default: a scripted model plays the LLM. With OMEGA_LIVE_VERTEX=1 Gemini on Vertex AI
 * writes the answer (one model call); the explanation never calls a model.
 *
 *     node examples/cookbook/29-explainable-recall/index.mjs            # compact explanation
 *     node examples/cookbook/29-explainable-recall/index.mjs --full     # formatMemoryRecallExplanation
 */
import { runAgent } from "@omega/core";
import {
  InMemoryMemoryStore,
  createExplainableMemoryStore,
  createMemoryRecord,
  createProvenanceStampingMemoryStore,
  formatMemoryRecallExplanation,
  planMemoryRecallSearch
} from "@omega/memory";
import { isMain } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

// 1. The store. Two opt-in ranking legs are on: BM25 (rarity-aware word match) and the graph
//    (association through shared entities). Every write is stamped with where it came from, and
//    `createExplainableMemoryStore` adds an `explain(query)` method next to `search(query)`.
export function createIncidentMemory({ lexical = true, graph = true } = {}) {
  const store = new InMemoryMemoryStore({ lexical, graph });
  const stamped = createProvenanceStampingMemoryStore(store, { source: "import", writerAgentId: "runbook-importer" });
  return createExplainableMemoryStore(stamped);
}

// 2. What the store holds. Four acme facts the agent may see; one acme fact that has expired; one
//    fact that belongs to another org; one private note of a user. `actor` names who made the write
//    in the store's operation log.
const org = (orgId, content, importance, metadata) => createMemoryRecord({ scope: "org", orgId, content, importance, tags: [], ...(metadata ? { metadata } : {}) });

export const RECORDS = [
  org("acme", "The Nightly ETL job failed at 02:10 because the disk on etl-worker-3 was full.", 0.7),
  org("acme", "Dana Reyes owns the Nightly ETL job and is on call this week.", 0.6),
  org("acme", "Dana Reyes prefers incident updates in the #data-oncall channel.", 0.4),
  org("acme", "Lunch menu: paella on Friday.", 0.2),
  org("acme", "Until June, page the ETL on-call through the old PagerTree rotation.", 0.8, { expiresAt: "2026-06-30T00:00:00.000Z" }),
  org("globex", "The Nightly ETL job at Globex runs on Kubernetes and pages Sam Ortiz.", 0.9),
  createMemoryRecord({ scope: "user", ownerId: "dana", content: "My ETL on-call notes: restart etl-worker-3 first.", importance: 0.5, tags: [] })
];

export async function loadRecords(store) {
  for (const record of RECORDS) await store.put(record, { actor: { userId: "sre-lead" } });
}

// 3. The agent recalls org memory for acme and answers from it. The scripted model reads the memory
//    context it was shown and cites each fact's [mem:<id>] tag.
export const MEMORY_POLICY = { enabled: true, scopes: ["org"], topK: 3 };

function answerFromMemory(request) {
  const system = request.messages[0].content;
  const owner = system.match(/\[(mem:[^\]]+)\][^\n]* (\w+ \w+) owns the Nightly ETL job/);
  const channel = system.match(/\[(mem:[^\]]+)\][^\n]* prefers incident updates in the (#[\w-]+) channel/);
  if (owner === null || channel === null) return { content: "I don't know who is on call." };
  return { content: `Page ${owner[2]}, who owns the Nightly ETL job [${owner[1]}]. Post updates in ${channel[2]} [${channel[1]}].` };
}

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-oncall", turns: [answerFromMemory] }, maxCalls: 1 });
}

export async function askOnCall(store, question, { model = createModel() } = {}) {
  return runAgent(
    {
      name: "On-call desk",
      instructions: "Answer from the memory context only, in two sentences. After each fact, copy its [mem:...] tag exactly.",
      model: model.id,
      memory: MEMORY_POLICY
    },
    question,
    { providers: [model], memory: store, run: { orgId: "acme" } }
  );
}

// 4. Explain that recall. This is the query the runtime searched with:
//    the question planned the same way, the policy's scopes and topK, the run's org, agent and session.
export function recallQueryFor(result, question) {
  return {
    ...planMemoryRecallSearch(question),
    scopes: MEMORY_POLICY.scopes,
    orgId: "acme",
    agentId: result.agentId,
    sessionId: result.sessionId,
    limit: MEMORY_POLICY.topK
  };
}

export async function explainRecall(store, result, question) {
  return store.explain(recallQueryFor(result, question));
}

// 5. Rank fusion is another opt-in: it ranks by fused leg positions instead of the added-up score.
//    The explainer rebuilds a fused score from the legs the ranker published, and a diagnostic search
//    shows the same arithmetic: one contribution per leg, summing to the score.
export async function fusedRanking(store, query) {
  const results = await store.search({ ...query, retrieval: { rankFusion: "rrf", includeDiagnostics: true } });
  return results.map((result) => ({ content: result.record.content, score: result.score, fusion: result.signals.fusion }));
}

if (isMain(import.meta.url)) {
  const store = createIncidentMemory();
  await loadRecords(store);
  const question = "Who should I page about etl-worker-3?";
  const result = await askOnCall(store, question);
  const explanation = await explainRecall(store, result, question);

  if (process.argv.includes("--full")) {
    console.log(formatMemoryRecallExplanation(explanation));
  } else {
    console.log("answer:", result.content.replace(/\[mem:[^\]]+\]/g, "[mem]"));
    console.log(`why these ${explanation.surfaced.length} memories (arithmetic reconciled: ${explanation.arithmeticReconciled}):`);
    for (const row of explanation.surfaced) {
      console.log(`#${row.rank} ${row.score.toFixed(2)}  ${row.content}`);
      console.log(`    ${row.contributions.map((term) => `${term.signal} ${term.raw} x ${term.weight}`).join(" + ")}`);
      if (row.association) console.log(`    reached ${row.association.hops} hop(s) via "${row.association.viaEntity}"`);
      console.log(`    written by ${row.provenance.writerAgentId} (${row.provenance.source}); logged actor ${row.writeChain[0].actorUserId}`);
    }
    const gates = Object.entries(explanation.withheldByGate).map(([gate, count]) => `${gate}=${count}`).join(" ");
    console.log(`held back: ${gates}; itemized ${explanation.withheld.map((item) => item.gate).join(", ")}; other tenants' records: ${explanation.withheldCrossTenantCount ?? "not counted"}`);
  }
}
