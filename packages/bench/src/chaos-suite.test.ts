import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAgentMailboxStore,
  applyOmegaWorkerRecoveryPlan,
  createAgentEndpoint,
  createAgentMailboxSession,
  createOmegaWorkerRecoveryPlan,
  omegaWorkerRecoveryPlanToJson,
  parseOmegaWorkerRecoveryPlan,
  type AgentMailboxDelivery,
  type CreateAgentMailboxDeliveryInput,
  type JsonObject,
  type OmegaWorkerRecoveryMailboxPort,
  type OmegaWorkerRecoverySessionPort,
  type OmegaWorkerRecoveryTransition
} from "@omega/core";
import {
  OMEGA_WORKER_RECOVERY_CHAOS_SUITE_PROTOCOL,
  isOmegaWorkerRecoveryChaosSuite,
  omegaWorkerRecoveryChaosSuiteToJson,
  parseOmegaWorkerRecoveryChaosSuite,
  runOmegaWorkerRecoveryChaosSuite,
  summarizeOmegaWorkerRecoveryChaosSuite
} from "./index.js";

describe("worker recovery chaos suite", () => {
  it("proves kill/restart recovery and blocks corrupt recovery states without duplicate work", async () => {
    const suite = await runOmegaWorkerRecoveryChaosSuite({
      at: "2026-06-02T02:00:00.000Z",
      suiteId: "worker-recovery-chaos-unit",
      metadata: { source: "unit-test" }
    });

    expect(suite.protocol).toBe(OMEGA_WORKER_RECOVERY_CHAOS_SUITE_PROTOCOL);
    expect(suite.suiteId).toBe("worker-recovery-chaos-unit");
    expect(suite.status).toBe("passed");
    expect(suite.score).toBe(1);
    expect(suite.counts).toMatchObject({
      scenarios: 4,
      passed: 4,
      failed: 0,
      ready: 2,
      blocked: 2
    });

    const kill = scenario(suite, "orchestrator_kill_after_claim");
    expect(kill).toMatchObject({
      expectedPosture: "ready",
      posture: "ready",
      passed: true,
      metrics: {
        originalDeliveries: 2,
        redelivered: 2,
        duplicateRedeliveryChildren: 0,
        missingOriginals: 0,
        dataLossDetected: false
      }
    });

    const restart = scenario(suite, "recovery_reconciler_restart");
    expect(restart).toMatchObject({
      expectedPosture: "ready",
      posture: "ready",
      passed: true,
      metrics: {
        redelivered: 2,
        alreadyRedelivered: 2,
        repeatedApplyAppendedDeliveries: 0,
        duplicateRedeliveryChildren: 0,
        transitionsApplied: 1
      }
    });

    const missing = scenario(suite, "mailbox_missing_original");
    expect(missing).toMatchObject({
      expectedPosture: "blocked",
      posture: "blocked",
      passed: true,
      metrics: {
        missingOriginals: 1,
        dataLossDetected: true
      }
    });
    expect(missing.findings.join("\n")).toContain("missing");

    const replan = scenario(suite, "unsafe_replan_after_partial_recovery");
    expect(replan).toMatchObject({
      expectedPosture: "blocked",
      posture: "blocked",
      passed: true,
      metrics: {
        originalDeliveries: 1,
        duplicateRedeliveryChildren: 1
      }
    });
    expect(replan.findings.join("\n")).toContain("duplicate");

    expect(isOmegaWorkerRecoveryChaosSuite(suite)).toBe(true);
    expect(parseOmegaWorkerRecoveryChaosSuite(suite)).toBe(suite);
    expect(() => parseOmegaWorkerRecoveryChaosSuite({ protocol: "nope" })).toThrow();
    expect(omegaWorkerRecoveryChaosSuiteToJson(suite)).toMatchObject({ protocol: OMEGA_WORKER_RECOVERY_CHAOS_SUITE_PROTOCOL });
    expect(summarizeOmegaWorkerRecoveryChaosSuite(suite)).toMatchObject({
      protocol: OMEGA_WORKER_RECOVERY_CHAOS_SUITE_PROTOCOL,
      suiteId: "worker-recovery-chaos-unit",
      status: "passed",
      counts: {
        scenarios: 4,
        passed: 4
      }
    });
  });

  it("can run only clean recovery probes for lightweight readiness checks", async () => {
    const suite = await runOmegaWorkerRecoveryChaosSuite({
      includeCorruptStateProbes: false,
      includeUnsafeReplanProbe: false
    });

    expect(suite.status).toBe("passed");
    expect(suite.counts).toMatchObject({
      scenarios: 2,
      passed: 2,
      ready: 2,
      blocked: 0
    });
    expect(suite.scenarios.map((item) => item.kind)).toEqual([
      "orchestrator_kill_after_claim",
      "recovery_reconciler_restart"
    ]);
  });

  it("reapplies a persisted plan exactly once after a crash during redelivery", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-worker-chaos-redelivery-"));
    try {
      const mailboxPath = path.join(dir, "mailbox.json");
      const planPath = path.join(dir, "plan.json");
      const mailbox = new FileAgentMailboxStore(mailboxPath);
      await seedFileMailbox(mailbox, "mbx-redelivery");
      await appendFileDelivery(mailbox, "mbx-redelivery", "d-redeliver-1");
      await appendFileDelivery(mailbox, "mbx-redelivery", "d-redeliver-2");

      const plan = createOmegaWorkerRecoveryPlan({
        at: "2026-06-02T02:00:00.000Z",
        staleAfterMs: 300_000,
        sessions: [{
          id: "mbx-redelivery",
          status: "active",
          lastActivityAt: "2026-06-02T01:00:00.000Z",
          deliveryRefs: ["d-redeliver-1", "d-redeliver-2"]
        }]
      });
      await writeFile(planPath, `${JSON.stringify(omegaWorkerRecoveryPlanToJson(plan), null, 2)}\n`, "utf8");
      const persistedPlan = parseOmegaWorkerRecoveryPlan(JSON.parse(await readFile(planPath, "utf8")) as unknown);

      const firstSessions = new DurableTransitionPort();
      await expect(applyOmegaWorkerRecoveryPlan(persistedPlan, {
        mailbox: new CrashAfterAppendMailboxPort(new FileAgentMailboxStore(mailboxPath), 1),
        sessions: firstSessions
      })).rejects.toThrow("simulated crash after durable redelivery append");

      const secondSessions = new DurableTransitionPort();
      const recovered = await applyOmegaWorkerRecoveryPlan(persistedPlan, {
        mailbox: new FileAgentMailboxStore(mailboxPath),
        sessions: secondSessions
      });

      expect(recovered.counts).toMatchObject({
        restarted: 1,
        redelivered: 1,
        alreadyRedelivered: 1,
        transitionsApplied: 1,
        missing: 0
      });
      await expectOneRecoveryChildPerOriginal(new FileAgentMailboxStore(mailboxPath), "mbx-redelivery", [
        "d-redeliver-1",
        "d-redeliver-2"
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reapplies a persisted plan exactly once after a crash during transition recording", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-worker-chaos-transition-"));
    try {
      const mailboxPath = path.join(dir, "mailbox.json");
      const mailbox = new FileAgentMailboxStore(mailboxPath);
      await seedFileMailbox(mailbox, "mbx-transition");
      await appendFileDelivery(mailbox, "mbx-transition", "d-transition");

      const plan = createOmegaWorkerRecoveryPlan({
        at: "2026-06-02T02:00:00.000Z",
        staleAfterMs: 300_000,
        sessions: [{
          id: "mbx-transition",
          status: "active",
          lastActivityAt: "2026-06-02T01:00:00.000Z",
          deliveryRefs: ["d-transition"]
        }]
      });
      const sharedTransitions = new SharedTransitionLedger();
      await expect(applyOmegaWorkerRecoveryPlan(plan, {
        mailbox: new FileAgentMailboxStore(mailboxPath),
        sessions: new CrashAfterTransitionPort(sharedTransitions)
      })).rejects.toThrow("simulated crash after durable transition write");

      const recovered = await applyOmegaWorkerRecoveryPlan(plan, {
        mailbox: new FileAgentMailboxStore(mailboxPath),
        sessions: new DurableTransitionPort(sharedTransitions)
      });

      expect(recovered.counts).toMatchObject({
        redelivered: 0,
        alreadyRedelivered: 1,
        transitionsApplied: 0
      });
      expect(sharedTransitions.transitions).toHaveLength(1);
      await expectOneRecoveryChildPerOriginal(new FileAgentMailboxStore(mailboxPath), "mbx-transition", ["d-transition"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails closed for a corrupt persisted recovery plan instead of replanning from mailbox state", () => {
    expect(() => parseOmegaWorkerRecoveryPlan({
      protocol: "omega-worker-recovery-plan/v0",
      recoveryStatus: "ready"
    })).toThrow("omega-worker-recovery-plan/v0");
    expect(() => parseOmegaWorkerRecoveryPlan({
      protocol: "not-worker-recovery-plan/v0",
      fingerprint: "abc",
      recoveryStatus: "ready"
    })).toThrow("omega-worker-recovery-plan/v0");
  });
});

function scenario(
  suite: Awaited<ReturnType<typeof runOmegaWorkerRecoveryChaosSuite>>,
  kind: string
) {
  const result = suite.scenarios.find((item) => item.kind === kind);
  expect(result).toBeDefined();
  return result!;
}

async function seedFileMailbox(mailbox: FileAgentMailboxStore, sessionId: string): Promise<void> {
  await mailbox.saveSession(createAgentMailboxSession({
    id: sessionId,
    objective: "Persist recovery chaos state.",
    createdAt: "2026-06-02T01:00:00.000Z",
    participants: [
      { endpoint: createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main", name: "Main" }), role: "main", required: true },
      { endpoint: createAgentEndpoint({ id: "agent:worker", kind: "subagent", agentId: "worker", name: "Worker" }), role: "worker" }
    ]
  }));
}

function appendFileDelivery(
  mailbox: FileAgentMailboxStore,
  sessionId: string,
  id: string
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
      content: `Recover ${id}.`,
      timestamp: "2026-06-02T01:10:00.000Z"
    },
    threadId: "thread-chaos-file",
    requiresAck: true
  });
}

async function expectOneRecoveryChildPerOriginal(
  mailbox: FileAgentMailboxStore,
  sessionId: string,
  originals: readonly string[]
): Promise<void> {
  const deliveries = await mailbox.listDeliveries({ sessionId });
  for (const original of originals) {
    const children = deliveries.filter((delivery) => delivery.parentDeliveryId === original);
    expect(children).toHaveLength(1);
    expect(children[0]?.status).toBe("queued");
    expect(children[0]?.metadata).toMatchObject({ recoveryRedeliveredFrom: original });
  }
}

class CrashAfterAppendMailboxPort implements OmegaWorkerRecoveryMailboxPort {
  private appends = 0;

  constructor(private readonly store: FileAgentMailboxStore, private readonly crashAfterAppends: number) {}

  getDelivery(id: string): Promise<AgentMailboxDelivery | undefined> {
    return this.store.getDelivery(id);
  }

  async appendDelivery(input: CreateAgentMailboxDeliveryInput | AgentMailboxDelivery): Promise<AgentMailboxDelivery> {
    const delivery = await this.store.appendDelivery(input);
    this.appends += 1;
    if (this.appends === this.crashAfterAppends) {
      throw new Error("simulated crash after durable redelivery append");
    }
    return delivery;
  }
}

class SharedTransitionLedger {
  readonly transitions: OmegaWorkerRecoveryTransition[] = [];
  readonly seen = new Set<string>();
}

class DurableTransitionPort implements OmegaWorkerRecoverySessionPort {
  constructor(private readonly ledger = new SharedTransitionLedger()) {}

  get transitions(): readonly OmegaWorkerRecoveryTransition[] {
    return this.ledger.transitions;
  }

  async applyRecoveryTransition(transition: OmegaWorkerRecoveryTransition): Promise<boolean> {
    const key = transitionKey(transition);
    if (this.ledger.seen.has(key)) {
      return false;
    }
    this.ledger.seen.add(key);
    this.ledger.transitions.push(transition);
    return true;
  }
}

class CrashAfterTransitionPort implements OmegaWorkerRecoverySessionPort {
  private crashed = false;

  constructor(private readonly ledger: SharedTransitionLedger) {}

  async applyRecoveryTransition(transition: OmegaWorkerRecoveryTransition): Promise<boolean> {
    const key = transitionKey(transition);
    if (!this.ledger.seen.has(key)) {
      this.ledger.seen.add(key);
      this.ledger.transitions.push(transition);
    }
    if (!this.crashed) {
      this.crashed = true;
      throw new Error("simulated crash after durable transition write");
    }
    return false;
  }
}

function transitionKey(transition: OmegaWorkerRecoveryTransition): string {
  return `${transition.planId}::${transition.sessionId}::${transition.decision}`;
}
