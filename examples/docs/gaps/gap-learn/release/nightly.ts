// Release operations, complex example: the night's jobs over file stores. One online-eval worker
// cycle judges two staging releases on their pinned smoke runs; a scorecard alert about the
// regression goes to a file sink; one route-drift cycle compares tonight's routed calls with the
// promoted route policy and files its own alert; a live proof suite records the night.
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileAgentReleaseOnlineEvalWorkerRunStore,
  FileAgentReleaseRegistry,
  FileAgentReleaseScorecardAlertDispatchStore,
  FileModelRoutePolicyDriftWorkerRunStore,
  FileModelRoutePolicyStore,
  InMemoryTraceSink,
  agent,
  createAgentOnlineEvalObservationsFromEvalSuiteResult,
  createAgentReleaseRecord,
  createAgentReleaseScorecardAlertDeliveryPlan,
  createAgentReleaseScorecardHistory,
  createModelRouteOptimizationRecommendation,
  createOmega,
  createOmegaLiveProofSuite,
  createProviderFromModel,
  dispatchAgentReleaseScorecardAlertDeliveryPlan,
  modelRouter,
  runAgent,
  runAgentReleaseOnlineEvalWorkerCycle,
  runModelRoutePolicyDriftWorkerCycle,
  type AgentOnlineEvalObservation,
  type AgentReleaseOnlineEvalWorkerSchedule
} from "@omega/core";

export const V1 = "You answer store questions in one short sentence.";
export const V2 = `${V1} Always answer in French.`;
export const CASES = [
  { id: "sunday", input: "Are you open on Sunday?", expectedOutputContains: "closed on Sunday" },
  { id: "hours", input: "What time do you open?", expectedOutputContains: "9" },
  { id: "gift-cards", input: "Do you sell gift cards?", expectedOutputContains: "gift cards" }
];
const T = {
  v1: "2026-09-26T20:00:00.000Z",
  v2: "2026-09-26T22:00:00.000Z",
  smoke: "2026-09-26T23:00:00.000Z",
  night: "2026-09-27T02:00:00.000Z",
  cronAgain: "2026-09-27T02:15:00.000Z"
};
const DAY = 24 * 60 * 60 * 1000;
const MODEL = "openai:gpt-4o-mini";

export async function main(dir: string) {
  const lines: string[] = [];
  const registry = new FileAgentReleaseRegistry(join(dir, "releases.json")); // (1)
  const observations: AgentOnlineEvalObservation[] = [];
  const policy = { id: "staging", requireContract: false, requireEvalPass: true };
  for (const [label, instructions, createdAt] of [["v1", V1, T.v1], ["v2", V2, T.v2]] as const) {
    const desk = agent({ id: "support-desk", name: "Support desk", instructions, model: MODEL });
    const release = await registry.saveRelease(createAgentReleaseRecord(
      { agent: desk.spec, environment: "staging", label, policy }, { createdAt }
    ));
    const app = createOmega({ providers: [createProviderFromModel(MODEL)], agents: [desk] });
    const smoke = await app.evaluate({ name: "store-smoke", cases: CASES }); // (2)
    observations.push(...createAgentOnlineEvalObservationsFromEvalSuiteResult(release, smoke, {
      observedAt: T.smoke, tags: ["smoke"]
    }));
  }

  const schedule: AgentReleaseOnlineEvalWorkerSchedule = { // (3)
    id: "staging-nightly",
    intervalMs: DAY,
    environment: "staging",
    statuses: ["review_required", "ready"],
    policy: { id: "smoke", minObservations: 3, minPassRate: 1, requiredTags: ["smoke"] },
    promotionGate: { id: "nightly-gate", mode: "gate" }
  };
  const runStore = new FileAgentReleaseOnlineEvalWorkerRunStore(join(dir, "online-eval-runs.json"));
  let releases = await registry.listReleases({ environment: "staging" });
  const cycle = (now: string) => runAgentReleaseOnlineEvalWorkerCycle({
    schedule, releases, observations, runStore, releaseStore: registry, now
  });
  const run = await cycle(T.night); // (4)
  const label = (id: string) => releases.find((release) => release.id === id)?.label;
  lines.push(`online eval worker: ${run.status}`);
  for (const decision of run.promotionDecisions) {
    const window = run.windows.find((w) => w.id === decision.windowId);
    const passed = `${window?.passedObservations}/${window?.totalObservations}`;
    lines.push(`  ${label(decision.releaseId)}: ${passed} smoke runs passed, ${decision.status}`);
  }
  const again = await cycle(T.cronAgain); // (5)
  lines.push(`cron again at 02:15: ${again.status}, next run ${again.due.nextRunAt}`);

  releases = await registry.listReleases({ environment: "staging" });
  const history = createAgentReleaseScorecardHistory(releases, { generatedAt: T.night }); // (1)
  const plan = createAgentReleaseScorecardAlertDeliveryPlan(history, {
    generatedAt: T.night,
    sinks: [{ id: "on-call", kind: "file", target: join(dir, "alerts.jsonl") }]
  });
  const dispatched = await dispatchAgentReleaseScorecardAlertDeliveryPlan(plan, { // (2)
    dryRun: false,
    dispatchedAt: T.night,
    store: new FileAgentReleaseScorecardAlertDispatchStore(join(dir, "scorecard-dispatches.json"))
  });
  for (const record of dispatched.records) {
    const kind = plan.deliveries.find((delivery) => delivery.id === record.deliveryId)?.alertKind;
    lines.push(`scorecard alert ${kind} (${record.severity}), ${label(record.releaseId)} vs ` +
      `${label(record.baselineReleaseId)}: ${record.status} to ${record.transport}`);
  }

  const router = () => modelRouter({
    id: "support-model",
    providers: [MODEL, "anthropic:claude-sonnet-4-6"].map((id) => createProviderFromModel(id))
  });
  const support = { name: "Support", instructions: "Answer briefly.", model: "support-model" };
  const serve = (question: string, trace: InMemoryTraceSink) =>
    runAgent(support, question, { providers: [router()], trace });
  const lastWeek = new InMemoryTraceSink();
  for (let n = 1; n <= 4; n += 1) await serve(`Last week, question ${n}: are you open?`, lastWeek);
  const policies = new FileModelRoutePolicyStore(join(dir, "route-policies.json")); // (1)
  const promoted = await policies.save({
    recommendation: createModelRouteOptimizationRecommendation(lastWeek.events),
    policyId: "support-routing",
    status: "promoted"
  });
  const tonight = new InMemoryTraceSink();
  for (let n = 1; n <= 4; n += 1) await serve(`Tonight, question ${n}: are you open?`, tonight);
  const drift = await runModelRoutePolicyDriftWorkerCycle({ // (2)
    schedule: {
      id: "route-drift-nightly",
      intervalMs: DAY,
      minObservedCalls: 4,
      dispatchAlerts: true,
      executeDispatch: true,
      sinks: [{ id: "on-call", kind: "file", target: join(dir, "alerts.jsonl") }]
    },
    policies: await policies.list(),
    events: tonight.events,
    runStore: new FileModelRoutePolicyDriftWorkerRunStore(join(dir, "route-drift-runs.json")),
    now: T.night
  });
  const [comparison] = drift.comparisons;
  lines.push(`route drift worker: ${drift.status}; ${comparison?.status}, ` +
    `fallback rate ${comparison?.observed.fallbackRate} tonight vs ${promoted.fallbackRate} ` +
    `when promoted; alert ${drift.dispatchResult?.status}`);

  const status = (ok: boolean) => (ok ? "passed" : "failed");
  const suite = createOmegaLiveProofSuite({ // (3)
    id: "nightly-release-ops",
    generatedAt: T.night,
    checks: [
      { id: "staging", kind: "deployment_health", status: status(run.status === "completed") },
      { id: "route-policy", kind: "custom", status: status(drift.status === "completed") },
      {
        id: "anthropic-live", kind: "model_provider_smoke", credentialRefs: ["ANTHROPIC_API_KEY"],
        skipReason: "ANTHROPIC_API_KEY is not set on this runner"
      }
    ]
  });
  const checks = suite.checks.map((check) => `${check.id} ${check.status}`).join(", ");
  lines.push(`live proof suite: ${suite.status}; ${checks}`);
  lines.push(`files: ${readdirSync(dir).sort().join(", ")}`);
  for (const line of lines) console.log(line);
  return { run, again, history, plan, dispatched, drift, promoted, suite, lines };
}

if (process.argv[1] === import.meta.filename) await main(mkdtempSync(join(tmpdir(), "nightly-")));
