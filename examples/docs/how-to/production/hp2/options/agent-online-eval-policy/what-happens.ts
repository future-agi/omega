// What each AgentOnlineEvalPolicy field does: one release, observations made from an eval suite run on
// the built-in echo model, and one online eval window per policy. The script prints each window's
// status, its counts and its findings.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import {
  createAgentOnlineEvalObservationsFromEvalSuiteResult,
  createAgentReleaseRecord,
  createOmega,
  echoModel,
  evaluateAgentReleaseOnlineEvalWindow,
  parseAgentSpec,
  parseEvalSuite,
  type AgentOnlineEvalObservation,
  type AgentOnlineEvalPolicy,
  type AgentReleaseRecord
} from "@omega/core";

/** The evaluation time. Freshness is measured back from it. */
export const NOW = "2026-09-25T12:00:00.000Z";
const TEN_MINUTES_AGO = "2026-09-25T11:50:00.000Z";
const THREE_HOURS_AGO = "2026-09-25T09:00:00.000Z";

const contains = (text: string) => ({ id: `says-${text}`, kind: "output.contains", params: { text } });
// The echo model answers `Echo: <question>`. Three cases pass; `cancel` passes one judge of two
// and scores 0.5.
const SAMPLED = parseEvalSuite({
  id: "sampled-questions",
  cases: [
    { id: "a-100", input: "Where is order A-100?", tags: ["orders"], judges: [contains("A-100")] },
    { id: "b-200", input: "Where is order B-200?", tags: ["orders"], judges: [contains("B-200")] },
    { id: "card", input: "Can I pay by card?", tags: ["billing"], judges: [contains("card")] },
    { id: "cancel", input: "Can I cancel?", judges: [contains("cancel"), contains("refund")] }
  ]
});

/** A staging release, and observations of its answers: fresh, three hours old, and one unpinned. */
export async function observe(): Promise<{
  release: AgentReleaseRecord;
  fresh: AgentOnlineEvalObservation[];
  old: AgentOnlineEvalObservation[];
  unpinned: AgentOnlineEvalObservation;
}> {
  const agent = parseAgentSpec({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "echo" });
  const release = createAgentReleaseRecord({ agent, environment: "staging" }, { createdAt: NOW });
  const app = createOmega({ providers: [echoModel()], agents: [agent] });
  const fresh = createAgentOnlineEvalObservationsFromEvalSuiteResult(release, await app.evaluate(SAMPLED), {
    observedAt: TEN_MINUTES_AGO
  });
  const old = createAgentOnlineEvalObservationsFromEvalSuiteResult(release, await app.evaluate(SAMPLED), {
    observedAt: THREE_HOURS_AGO
  });
  const unpinned: AgentOnlineEvalObservation = {
    ...fresh[0]!, id: "manual-1", source: "manual", releaseId: undefined, summary: "A run with no release id."
  };
  return { release, fresh, old, unpinned };
}

type Observed = Awaited<ReturnType<typeof observe>>;
const HOUR = 60 * 60 * 1000;
const lenient = { minPassRate: 0.7 };

export const CASES: readonly (readonly [string, (o: Observed) => AgentOnlineEvalObservation[], AgentOnlineEvalPolicy])[] = [
  ["defaults", (o) => o.fresh, {}],
  ["minPassRate: 0.7", (o) => o.fresh, lenient],
  ["minPassRate: 0.7, minAverageScore: 0.9", (o) => o.fresh, { ...lenient, minAverageScore: 0.9 }],
  ["minPassRate: 0.7, minObservations: 5", (o) => o.fresh, { ...lenient, minObservations: 5 }],
  ["maxObservationAgeMs: 1 hour, fresh and old", (o) => [...o.fresh, ...o.old], {
    ...lenient, maxObservationAgeMs: HOUR
  }],
  ["maxObservationAgeMs: 1 hour, old only", (o) => o.old, { ...lenient, maxObservationAgeMs: HOUR }],
  ["maxObservationAgeMs: 1 hour, old only, failOnStale: false", (o) => o.old, {
    ...lenient, maxObservationAgeMs: HOUR, failOnStale: false
  }],
  ["one unpinned observation added", (o) => [...o.fresh, o.unpinned], lenient],
  ["includeUnpinnedAgentObservations: true", (o) => [...o.fresh, o.unpinned], {
    ...lenient, includeUnpinnedAgentObservations: true
  }],
  ["requiredTags: [orders]", (o) => o.fresh, { ...lenient, requiredTags: ["orders"] }],
  ["requiredTags: [refunds]", (o) => o.fresh, { ...lenient, requiredTags: ["refunds"] }],
  ["id and metadata", (o) => o.fresh, { ...lenient, id: "staging-answers", metadata: { owner: "support" } }]
];

export async function main() {
  const observed = await observe();
  const lines: string[] = [];
  for (const [label, pick, policy] of CASES) {
    const window = evaluateAgentReleaseOnlineEvalWindow(observed.release, pick(observed), policy, { evaluatedAt: NOW });
    const stale = window.staleObservations > 0 ? `, ${window.staleObservations} stale` : "";
    lines.push(
      label,
      `  ${window.status}: ${window.passedObservations}/${window.evaluatedObservations} passed${stale}, ` +
        `pass rate ${window.passRate.toFixed(2)}, average score ${window.averageScore.toFixed(2)}`,
      `  ${window.findings.map((finding) => `${finding.kind} ${finding.status}`).join(", ")}`
    );
    if (policy.id !== undefined) lines.push(`  policy ${window.policyId}, metadata ${JSON.stringify(window.metadata)}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
