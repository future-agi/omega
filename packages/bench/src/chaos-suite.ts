import { createHash } from "node:crypto";
import {
  InMemoryAgentMailboxStore,
  applyOmegaWorkerRecoveryPlan,
  createAgentEndpoint,
  createAgentMailboxSession,
  createOmegaWorkerRecoveryPlan,
  recoveryRedeliveryId,
  type AgentMailboxDelivery,
  type AgentMailboxStore,
  type JsonObject,
  type JsonValue,
  type OmegaWorkerRecoveryExecution,
  type OmegaWorkerRecoveryPlan,
  type OmegaWorkerRecoverySessionPort,
  type OmegaWorkerRecoveryTransition
} from "@omega/core";

export const OMEGA_WORKER_RECOVERY_CHAOS_SUITE_PROTOCOL = "omega-worker-recovery-chaos-suite/v0" as const;

export type OmegaWorkerRecoveryChaosScenarioKind =
  | "orchestrator_kill_after_claim"
  | "recovery_reconciler_restart"
  | "mailbox_missing_original"
  | "unsafe_replan_after_partial_recovery";

export type OmegaWorkerRecoveryChaosPosture = "ready" | "blocked";

export interface OmegaWorkerRecoveryChaosScenarioMetrics {
  readonly originalDeliveries: number;
  readonly redelivered: number;
  readonly alreadyRedelivered: number;
  readonly missingOriginals: number;
  readonly duplicateRedeliveryChildren: number;
  readonly transitionsApplied: number;
  readonly repeatedApplyAppendedDeliveries: number;
  readonly dataLossDetected: boolean;
}

export interface OmegaWorkerRecoveryChaosScenarioResult {
  readonly scenarioId: string;
  readonly kind: OmegaWorkerRecoveryChaosScenarioKind;
  readonly expectedPosture: OmegaWorkerRecoveryChaosPosture;
  readonly posture: OmegaWorkerRecoveryChaosPosture;
  readonly passed: boolean;
  readonly planId: string;
  readonly planFingerprint: string;
  readonly executionIds: readonly string[];
  readonly metrics: OmegaWorkerRecoveryChaosScenarioMetrics;
  readonly findings: readonly string[];
  readonly evidenceRefs: readonly string[];
}

export interface OmegaWorkerRecoveryChaosSuiteCounts {
  readonly scenarios: number;
  readonly passed: number;
  readonly failed: number;
  readonly ready: number;
  readonly blocked: number;
}

export interface OmegaWorkerRecoveryChaosSuite {
  readonly protocol: typeof OMEGA_WORKER_RECOVERY_CHAOS_SUITE_PROTOCOL;
  readonly suiteId: string;
  readonly fingerprint: string;
  readonly at: string;
  readonly status: "passed" | "failed";
  readonly score: number;
  readonly counts: OmegaWorkerRecoveryChaosSuiteCounts;
  readonly scenarios: readonly OmegaWorkerRecoveryChaosScenarioResult[];
  readonly summary: string;
  readonly metadata?: JsonObject;
}

export interface RunOmegaWorkerRecoveryChaosSuiteOptions {
  readonly suiteId?: string;
  readonly at?: string;
  readonly staleAfterMs?: number;
  readonly includeCorruptStateProbes?: boolean;
  readonly includeUnsafeReplanProbe?: boolean;
  readonly metadata?: JsonObject;
}

export async function runOmegaWorkerRecoveryChaosSuite(
  options: RunOmegaWorkerRecoveryChaosSuiteOptions = {}
): Promise<OmegaWorkerRecoveryChaosSuite> {
  const at = options.at ?? "2026-06-02T02:00:00.000Z";
  const staleAfterMs = Math.max(0, options.staleAfterMs ?? 300_000);
  const scenarios: OmegaWorkerRecoveryChaosScenarioResult[] = [
    await runKillAfterClaimScenario(at, staleAfterMs),
    await runRecoveryReconcilerRestartScenario(at, staleAfterMs)
  ];
  if (options.includeCorruptStateProbes ?? true) {
    scenarios.push(await runMissingOriginalScenario(at, staleAfterMs));
  }
  if (options.includeUnsafeReplanProbe ?? true) {
    scenarios.push(await runUnsafeReplanScenario(at, staleAfterMs));
  }

  const counts: OmegaWorkerRecoveryChaosSuiteCounts = {
    scenarios: scenarios.length,
    passed: scenarios.filter((scenario) => scenario.passed).length,
    failed: scenarios.filter((scenario) => !scenario.passed).length,
    ready: scenarios.filter((scenario) => scenario.posture === "ready").length,
    blocked: scenarios.filter((scenario) => scenario.posture === "blocked").length
  };
  const score = scenarios.length === 0 ? 0 : counts.passed / scenarios.length;
  const status = counts.failed === 0 ? "passed" : "failed";
  const summary = `${status}: ${counts.passed}/${counts.scenarios} worker-recovery chaos scenarios met expectation; ${counts.ready} ready, ${counts.blocked} blocked.`;
  const shape = cleanObject({
    protocol: OMEGA_WORKER_RECOVERY_CHAOS_SUITE_PROTOCOL,
    at,
    status,
    score,
    counts,
    scenarios,
    summary,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {})
  });
  const fingerprint = stableFingerprint(shape as JsonValue);
  return cleanObject<OmegaWorkerRecoveryChaosSuite>({
    ...(shape as JsonObject),
    suiteId: options.suiteId ?? `worker-recovery-chaos-${fingerprint.slice(0, 16)}`,
    fingerprint
  });
}

export function omegaWorkerRecoveryChaosSuiteToJson(suite: OmegaWorkerRecoveryChaosSuite): JsonObject {
  return cleanObject(suite);
}

export function summarizeOmegaWorkerRecoveryChaosSuite(suite: OmegaWorkerRecoveryChaosSuite): JsonObject {
  return cleanObject({
    protocol: suite.protocol,
    suiteId: suite.suiteId,
    status: suite.status,
    score: suite.score,
    counts: suite.counts,
    summary: suite.summary
  });
}

export function isOmegaWorkerRecoveryChaosSuite(value: unknown): value is OmegaWorkerRecoveryChaosSuite {
  return (
    isJsonObject(value) &&
    value.protocol === OMEGA_WORKER_RECOVERY_CHAOS_SUITE_PROTOCOL &&
    typeof value.suiteId === "string" &&
    typeof value.fingerprint === "string" &&
    typeof value.status === "string" &&
    Array.isArray(value.scenarios)
  );
}

export function parseOmegaWorkerRecoveryChaosSuite(value: unknown): OmegaWorkerRecoveryChaosSuite {
  if (!isOmegaWorkerRecoveryChaosSuite(value)) {
    throw new Error("Value is not a valid omega-worker-recovery-chaos-suite/v0 artifact.");
  }
  return value;
}

async function runKillAfterClaimScenario(at: string, staleAfterMs: number): Promise<OmegaWorkerRecoveryChaosScenarioResult> {
  const fixture = await createChaosFixture("chaos-kill");
  await appendWorkerDelivery(fixture.mailbox, fixture.sessionId, "d-kill-1", "claimed task one");
  await appendWorkerDelivery(fixture.mailbox, fixture.sessionId, "d-kill-2", "claimed task two");
  const plan = recoveryPlanFor(fixture.sessionId, ["d-kill-1", "d-kill-2"], at, staleAfterMs);
  const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox: fixture.mailbox, sessions: fixture.sessions });
  return scenarioResult({
    scenarioId: "chaos-worker-kill-after-claim",
    kind: "orchestrator_kill_after_claim",
    expectedPosture: "ready",
    plan,
    executions: [execution],
    metrics: await collectMetrics(fixture.mailbox, fixture.sessionId, ["d-kill-1", "d-kill-2"], [execution], 0),
    evidenceRefs: evidenceRefs(plan, [execution])
  });
}

async function runRecoveryReconcilerRestartScenario(at: string, staleAfterMs: number): Promise<OmegaWorkerRecoveryChaosScenarioResult> {
  const fixture = await createChaosFixture("chaos-restart");
  await appendWorkerDelivery(fixture.mailbox, fixture.sessionId, "d-restart-1", "claimed task one");
  await appendWorkerDelivery(fixture.mailbox, fixture.sessionId, "d-restart-2", "claimed task two");
  const plan = recoveryPlanFor(fixture.sessionId, ["d-restart-1", "d-restart-2"], at, staleAfterMs);
  const first = await applyOmegaWorkerRecoveryPlan(plan, { mailbox: fixture.mailbox, sessions: fixture.sessions });
  const deliveryCountAfterFirst = (await fixture.mailbox.listDeliveries({ sessionId: fixture.sessionId })).length;
  const second = await applyOmegaWorkerRecoveryPlan(plan, { mailbox: fixture.mailbox, sessions: fixture.sessions });
  const deliveryCountAfterSecond = (await fixture.mailbox.listDeliveries({ sessionId: fixture.sessionId })).length;
  return scenarioResult({
    scenarioId: "chaos-recovery-reconciler-restart",
    kind: "recovery_reconciler_restart",
    expectedPosture: "ready",
    plan,
    executions: [first, second],
    metrics: await collectMetrics(
      fixture.mailbox,
      fixture.sessionId,
      ["d-restart-1", "d-restart-2"],
      [first, second],
      Math.max(0, deliveryCountAfterSecond - deliveryCountAfterFirst)
    ),
    evidenceRefs: evidenceRefs(plan, [first, second])
  });
}

async function runMissingOriginalScenario(at: string, staleAfterMs: number): Promise<OmegaWorkerRecoveryChaosScenarioResult> {
  const fixture = await createChaosFixture("chaos-missing");
  const plan = recoveryPlanFor(fixture.sessionId, ["d-missing"], at, staleAfterMs);
  const execution = await applyOmegaWorkerRecoveryPlan(plan, { mailbox: fixture.mailbox, sessions: fixture.sessions });
  return scenarioResult({
    scenarioId: "chaos-mailbox-missing-original",
    kind: "mailbox_missing_original",
    expectedPosture: "blocked",
    plan,
    executions: [execution],
    metrics: await collectMetrics(fixture.mailbox, fixture.sessionId, ["d-missing"], [execution], 0),
    evidenceRefs: evidenceRefs(plan, [execution])
  });
}

async function runUnsafeReplanScenario(at: string, staleAfterMs: number): Promise<OmegaWorkerRecoveryChaosScenarioResult> {
  const fixture = await createChaosFixture("chaos-replan");
  await appendWorkerDelivery(fixture.mailbox, fixture.sessionId, "d-replan", "claimed task");
  const firstPlan = recoveryPlanFor(fixture.sessionId, ["d-replan"], at, staleAfterMs);
  const first = await applyOmegaWorkerRecoveryPlan(firstPlan, { mailbox: fixture.mailbox, sessions: fixture.sessions });
  const firstRedeliveryId = recoveryRedeliveryId(firstPlan.fingerprint, "d-replan");
  const secondPlan = recoveryPlanFor(fixture.sessionId, ["d-replan", firstRedeliveryId], at, staleAfterMs, "worker-recovery-chaos-rederived");
  const second = await applyOmegaWorkerRecoveryPlan(secondPlan, { mailbox: fixture.mailbox, sessions: fixture.sessions });
  return scenarioResult({
    scenarioId: "chaos-unsafe-replan-after-partial-recovery",
    kind: "unsafe_replan_after_partial_recovery",
    expectedPosture: "blocked",
    plan: secondPlan,
    executions: [first, second],
    metrics: await collectMetrics(fixture.mailbox, fixture.sessionId, ["d-replan"], [first, second], 0),
    evidenceRefs: evidenceRefs(secondPlan, [first, second])
  });
}

function scenarioResult(input: {
  readonly scenarioId: string;
  readonly kind: OmegaWorkerRecoveryChaosScenarioKind;
  readonly expectedPosture: OmegaWorkerRecoveryChaosPosture;
  readonly plan: OmegaWorkerRecoveryPlan;
  readonly executions: readonly OmegaWorkerRecoveryExecution[];
  readonly metrics: OmegaWorkerRecoveryChaosScenarioMetrics;
  readonly evidenceRefs: readonly string[];
}): OmegaWorkerRecoveryChaosScenarioResult {
  const findings = scenarioFindings(input.metrics);
  const posture: OmegaWorkerRecoveryChaosPosture = findings.length === 0 ? "ready" : "blocked";
  return cleanObject<OmegaWorkerRecoveryChaosScenarioResult>({
    scenarioId: input.scenarioId,
    kind: input.kind,
    expectedPosture: input.expectedPosture,
    posture,
    passed: posture === input.expectedPosture,
    planId: input.plan.planId,
    planFingerprint: input.plan.fingerprint,
    executionIds: input.executions.map((execution) => execution.executionId),
    metrics: input.metrics,
    findings,
    evidenceRefs: input.evidenceRefs
  });
}

function scenarioFindings(metrics: OmegaWorkerRecoveryChaosScenarioMetrics): string[] {
  const findings: string[] = [];
  if (metrics.missingOriginals > 0) {
    findings.push(`${metrics.missingOriginals} original delivery reference(s) were missing; recovery must block instead of silently succeeding.`);
  }
  if (metrics.duplicateRedeliveryChildren > 0) {
    findings.push(`${metrics.duplicateRedeliveryChildren} original delivery reference(s) have duplicate recovery children; possible double execution.`);
  }
  if (metrics.repeatedApplyAppendedDeliveries > 0) {
    findings.push(`Repeated application appended ${metrics.repeatedApplyAppendedDeliveries} extra delivery record(s); persisted plans must be idempotent.`);
  }
  return findings;
}

async function collectMetrics(
  mailbox: AgentMailboxStore,
  sessionId: string,
  originals: readonly string[],
  executions: readonly OmegaWorkerRecoveryExecution[],
  repeatedApplyAppendedDeliveries: number
): Promise<OmegaWorkerRecoveryChaosScenarioMetrics> {
  const deliveries = await mailbox.listDeliveries({ sessionId });
  const missingOriginals = (await Promise.all(originals.map((id) => mailbox.getDelivery(id)))).filter((delivery) => delivery === undefined).length;
  const duplicateRedeliveryChildren = originals.filter((id) =>
    deliveries.filter((delivery) => delivery.parentDeliveryId === id).length > 1
  ).length;
  const redelivered = executions.reduce((total, execution) => total + execution.counts.redelivered, 0);
  const alreadyRedelivered = executions.reduce((total, execution) => total + execution.counts.alreadyRedelivered, 0);
  const executionMissing = executions.reduce((total, execution) => total + execution.counts.missing, 0);
  return {
    originalDeliveries: originals.length,
    redelivered,
    alreadyRedelivered,
    missingOriginals: Math.max(missingOriginals, executionMissing),
    duplicateRedeliveryChildren,
    transitionsApplied: executions.reduce((total, execution) => total + execution.counts.transitionsApplied, 0),
    repeatedApplyAppendedDeliveries,
    dataLossDetected: missingOriginals > 0 || executionMissing > 0
  };
}

function recoveryPlanFor(
  sessionId: string,
  deliveryRefs: readonly string[],
  at: string,
  staleAfterMs: number,
  planId?: string
): OmegaWorkerRecoveryPlan {
  return createOmegaWorkerRecoveryPlan({
    at,
    staleAfterMs,
    ...(planId !== undefined ? { planId } : {}),
    sessions: [{
      id: sessionId,
      workerId: "agent:worker",
      status: "active",
      lastActivityAt: new Date(Date.parse(at) - staleAfterMs - 1_000).toISOString(),
      deliveryRefs
    }]
  });
}

async function createChaosFixture(sessionId: string): Promise<{
  readonly sessionId: string;
  readonly mailbox: AgentMailboxStore;
  readonly sessions: DurableChaosRecoverySessionPort;
}> {
  const mailbox = new InMemoryAgentMailboxStore();
  await mailbox.saveSession(
    createAgentMailboxSession({
      id: sessionId,
      objective: "Run worker recovery chaos proof.",
      createdAt: "2026-06-02T01:00:00.000Z",
      participants: [
        { endpoint: createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main", name: "Main" }), role: "main", required: true },
        { endpoint: createAgentEndpoint({ id: "agent:worker", kind: "subagent", agentId: "worker", name: "Worker" }), role: "worker" }
      ]
    })
  );
  return { sessionId, mailbox, sessions: new DurableChaosRecoverySessionPort() };
}

function appendWorkerDelivery(
  mailbox: AgentMailboxStore,
  sessionId: string,
  id: string,
  content: string
): Promise<AgentMailboxDelivery> {
  return mailbox.appendDelivery({
    id,
    sessionId,
    status: "claimed",
    createdAt: "2026-06-02T01:10:00.000Z",
    message: {
      id: `m-${id}`,
      from: createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main", name: "Main" }),
      to: createAgentEndpoint({ id: "agent:worker", kind: "subagent", agentId: "worker", name: "Worker" }),
      intent: "delegation",
      content,
      timestamp: "2026-06-02T01:10:00.000Z"
    },
    threadId: "thread-worker-chaos",
    requiresAck: true
  });
}

function evidenceRefs(plan: OmegaWorkerRecoveryPlan, executions: readonly OmegaWorkerRecoveryExecution[]): string[] {
  return [
    `omega://worker-recovery-plans/${plan.planId}`,
    ...executions.map((execution) => `omega://worker-recovery-executions/${execution.executionId}`)
  ];
}

class DurableChaosRecoverySessionPort implements OmegaWorkerRecoverySessionPort {
  readonly transitions: OmegaWorkerRecoveryTransition[] = [];
  private readonly seen = new Set<string>();

  async applyRecoveryTransition(transition: OmegaWorkerRecoveryTransition): Promise<boolean> {
    const key = `${transition.planId}::${transition.sessionId}::${transition.decision}`;
    if (this.seen.has(key)) {
      return false;
    }
    this.seen.add(key);
    this.transitions.push(transition);
    return true;
  }
}

function cleanObject<T = JsonObject>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((item) => cleanObject(item)) as unknown as T;
  }
  if (!isJsonObject(value)) {
    return value as T;
  }
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined)
    .map(([key, item]) => [key, cleanObject(item)]);
  return Object.fromEntries(entries) as T;
}

function stableFingerprint(value: JsonValue): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function stableStringify(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, JsonValue>)[key] ?? null)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
