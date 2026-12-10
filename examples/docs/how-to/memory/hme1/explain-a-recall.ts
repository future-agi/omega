// How-to: explain a recall. Read the ranker's signals on one result, then explain the whole recall:
// every score term, and the gate that held back each record that did not surface.
import { RUNTIME_DEFAULT_RECALL } from "@omega/core";
import {
  explainMemoryRecall,
  formatMemoryRecallExplanation,
  InMemoryMemoryStore,
  planMemoryRecallSearch,
  type MemoryPolicy,
  type MemoryQuery
} from "@omega/memory";

export async function oncallMemory() {
  const store = new InMemoryMemoryStore();
  const acme = (content: string, importance: number, metadata = {}) =>
    store.put({ scope: "org", orgId: "acme", tags: [], content, importance, metadata });
  await acme("Dana Reyes owns the Nightly ETL job and is on call this week.", 0.6);
  await acme("The Nightly ETL job failed at 02:10 because the disk was full.", 0.7);
  await acme("Lunch menu: paella on Friday.", 0.2);
  await acme("Until June, page the ETL on-call through PagerTree.", 0.8, {
    expiresAt: "2026-06-30T00:00:00.000Z" // (1)
  });
  await store.put({ scope: "org", orgId: "globex", tags: [], importance: 0.9, // (2)
    content: "The Globex Nightly ETL job pages Sam Ortiz." });
  return store;
}

export const QUERY: MemoryQuery = {
  text: "Who is on call for the Nightly ETL job?",
  scopes: ["org"],
  orgId: "acme",
  limit: 2
};

export async function main() {
  const store = await oncallMemory();

  const [top] = await store.search({ ...QUERY, retrieval: { includeDiagnostics: true } }); // (1)
  console.log(`top: ${top?.record.content}`);
  console.log(`  reason: ${top?.reason}`);
  console.log(`  signals: ${JSON.stringify(top?.signals)}`); // (2)

  const explanation = await explainMemoryRecall(store, QUERY); // (1)
  for (const row of explanation.surfaced) {
    const terms = row.contributions.map((term) => `${term.signal} ${term.raw} x ${term.weight}`);
    console.log(`#${row.rank} ${row.score.toFixed(2)} = ${terms.join(" + ")}`); // (2)
  }
  console.log(`reconciled: ${explanation.arithmeticReconciled}, ` +
    `withheld: ${JSON.stringify(explanation.withheldByGate)}, ` + // (3)
    `other tenants: ${explanation.withheldCrossTenantCount ?? "not counted"}`);

  const report = formatMemoryRecallExplanation(explanation); // (1)
  return { explanation, report };
}

// Variation: explain what an agent recalled. Rebuild the query the runtime searched with: the
// question as planMemoryRecallSearch plans it, the policy's scopes, kinds and topK, the run's ids,
// and any maxEntries you passed to assembleContextPack yourself.
function ownRetrieval(source: Pick<MemoryQuery, "retrieval">): MemoryQuery["retrieval"] {
  const descriptor = Object.getOwnPropertyDescriptor(source, "retrieval");
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

// A plain retrieval object whose own keys are only these assembly options sets no ranking.
const ASSEMBLY_ONLY = new Set<PropertyKey>(["budgetFirstRecall", "answerFromRecalledEvidence", "strictAnswerSupport", "reasonOverMemories",
  "preferenceAnswerContract", "derivedNotes", "jointAnswerSupport", "preferenceProfile", "sessionGroupedContext"]);
// The runtime strips these from the default profile before it searches; the answer flag stays.
const NOT_IN_QUERY = ["budgetFirstRecall", "reasonOverMemories", "preferenceAnswerContract", "derivedNotes", "jointAnswerSupport", "preferenceProfile", "sessionGroupedContext"];
function rankingRetrieval(retrieval: MemoryQuery["retrieval"]): MemoryQuery["retrieval"] {
  if (retrieval === undefined || ![Object.prototype, null].includes(Object.getPrototypeOf(retrieval))) return retrieval;
  const keys = Reflect.ownKeys(retrieval);
  return keys.length > 0 && keys.every((key) => ASSEMBLY_ONLY.has(key)) ? undefined : retrieval;
}

export function agentRecallQuery(
  question: string,
  policy: MemoryPolicy,
  run: { agentId: string; sessionId: string; userId?: string; orgId?: string; workspaceId?: string },
  assembly: { maxEntries?: number } = {}
): MemoryQuery {
  const plan = planMemoryRecallSearch(question); // (1)
  const ownPolicy = ownRetrieval(policy);
  const policyRetrieval = rankingRetrieval(ownPolicy);
  const { limit: defaultLimit, ...profile } = RUNTIME_DEFAULT_RECALL;
  const defaultRetrieval = Object.fromEntries(Object.entries(profile).filter(([key]) => !NOT_IN_QUERY.includes(key)));
  // The answer flag still reaches the search when the default applies.
  const answer = Object.getOwnPropertyDescriptor(ownPolicy ?? {}, "answerFromRecalledEvidence")?.value;
  return {
    text: plan.text,
    retrieval: ownRetrieval(plan) ?? policyRetrieval
      ?? (typeof answer === "boolean" ? { ...defaultRetrieval, answerFromRecalledEvidence: answer } : defaultRetrieval),
    scopes: policy.scopes,
    ...(policy.kinds !== undefined ? { kinds: policy.kinds } : {}),
    ...(run.userId !== undefined ? { ownerId: run.userId } : {}),
    ...(run.orgId !== undefined ? { orgId: run.orgId } : {}),
    ...(run.workspaceId !== undefined ? { workspaceId: run.workspaceId } : {}),
    agentId: run.agentId,
    sessionId: run.sessionId,
    limit: policy.topK ?? assembly.maxEntries ?? (policyRetrieval === undefined ? defaultLimit : 8) // (2)
  };
}

if (process.argv[1] === import.meta.filename) await main();
