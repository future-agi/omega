// Delegated work, "a worker dies mid-task": three lanes run through a durable mailbox, the lead
// saves each lane's session as it goes, and then the lead's process dies. The next process builds
// a recovery plan from the saved sessions and applies it: the orphaned lane's work is re-delivered
// once, the finished lane resumes, and the lane whose worker never spoke waits for a person. The
// restarted worker gets a compacted transcript of its first attempt. The workers are simulated by
// the messages they send, so no model and no process is involved.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOmegaWorkerRecoveryChaosSuite } from "@omega/bench";
import {
  FileAgentMailboxStore,
  FileOmegaDelegatedWorkArtifactStore,
  FileOmegaWorkerRecoverySessionStore,
  compactOmegaInteractiveWorkerSession,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  recoverOmegaWorkerSessionsFromArtifacts,
  type AgentReference,
  type OmegaInteractiveWorkerSession,
  type OmegaWorkerSessionArtifactSource
} from "@omega/core";

const at = (minute: number) => `2026-09-27T10:${String(minute).padStart(2, "0")}:00.000Z`;
const lead: AgentReference = { id: "agent:lead", kind: "agent" };
const coder = (lane: string): AgentReference => ({ id: `agent:coder-${lane}`, kind: "subagent" });
const LANES = ["api", "docs", "ui"] as const;

/** The state on disk: three files that outlive the lead's process. */
export function openStores(dir: string) {
  return {
    mailbox: new FileAgentMailboxStore(join(dir, "mailboxes.json")),
    snapshots: new FileOmegaDelegatedWorkArtifactStore(join(dir, "delegated-work.json")),
    transitions: new FileOmegaWorkerRecoverySessionStore(join(dir, "worker-recovery.json"))
  };
}
type Stores = ReturnType<typeof openStores>;

// 1. Each lane is a mailbox session; the lead saves a snapshot of it after every message.
async function snapshot(stores: Stores, lane: string, minute: number) {
  const mailboxSession = await stores.mailbox.snapshot(`lane-${lane}`);
  const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(mailboxSession, {
    capturedAt: at(minute)
  });
  await stores.snapshots.save({ id: `lane-${lane}@${minute}`, artifact: session });
}

async function report(stores: Stores, lane: string, minute: number, intent: "status" | "response",
  content: string, refs: { evidence?: string[]; artifacts?: string[] } = {}) {
  const sent = await stores.mailbox.appendDelivery({
    sessionId: `lane-${lane}`,
    createdAt: at(minute),
    message: { from: coder(lane), to: lead, intent, content, timestamp: at(minute),
      artifactRefs: refs.artifacts ?? [] },
    evidenceRefs: refs.evidence ?? []
  });
  await stores.mailbox.acknowledgeDelivery(sent.id, { status: "handled", by: lead,
    at: at(minute) });
  await snapshot(stores, lane, minute);
}

export async function runUntilCrash(stores: Stores) {
  for (const lane of LANES) {
    const worker = coder(lane);
    const sessionId = `lane-${lane}`;
    await stores.mailbox.saveSession({ id: sessionId, objective: `Finish the ${lane} lane`,
      createdAt: at(0),
      participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }] });
    await stores.mailbox.appendDelivery({ sessionId, createdAt: at(0),
      message: { from: lead, to: worker, intent: "delegation", content: `Do the ${lane} work.`,
        timestamp: at(0) } });
    await stores.mailbox.claimNextDelivery({ sessionId, toId: worker.id }, worker,
      { now: at(0), leaseMs: 3_600_000 }); // a long task: the claim holds for an hour
    await snapshot(stores, lane, 0);
  }
  await report(stores, "api", 1, "status", "reproduced the flaky upload test",
    { evidence: ["ci:run/5101"] });
  await report(stores, "api", 2, "status", "root cause: the retry ignores 429");
  await report(stores, "api", 3, "status", "drafted a backoff fix",
    { artifacts: ["patch:upload-retry.diff"] });
  await report(stores, "api", 5, "status", "2 of 40 upload tests still fail",
    { evidence: ["ci:run/5107"] });
  await report(stores, "api", 6, "status", "fixing the jitter in the backoff");
  await report(stores, "docs", 10, "status", "rewriting the retry section");
  const [docsJob] = await stores.mailbox.listDeliveries({ sessionId: "lane-docs" });
  await stores.mailbox.acknowledgeDelivery(docsJob!.id,
    { status: "handled", by: coder("docs"), at: at(14) });
  await report(stores, "docs", 14, "response", "docs updated", { evidence: ["docs:retry.md"] });
  // The lead's process dies here. The api worker died at 10:06; the ui worker never said a word.
}

// 2. On boot, plan from the latest snapshot of each lane and apply the plan to the mailbox.
export function latestSnapshots(stores: Stores): OmegaWorkerSessionArtifactSource {
  return {
    async list(filter) { // (1)
      const latest = new Map<string, { artifact: OmegaInteractiveWorkerSession }>();
      for (const record of await stores.snapshots.list(filter)) {
        const session = record.artifact as OmegaInteractiveWorkerSession;
        const seen = latest.get(session.sessionId)?.artifact;
        if (seen === undefined || seen.capturedAt < session.capturedAt) {
          latest.set(session.sessionId, { artifact: session });
        }
      }
      return [...latest.values()];
    }
  };
}

export function recoverOnBoot(stores: Stores, bootedAt: string) {
  return recoverOmegaWorkerSessionsFromArtifacts({
    artifacts: latestSnapshots(stores),
    mailbox: stores.mailbox,
    sessions: stores.transitions,
    planOptions: { at: bootedAt }
  });
}

// 3. The restarted api worker takes the re-delivered copy, with a brief of its first attempt.
export async function restartApiWorker(stores: Stores) {
  const worker = coder("api");
  const records = await latestSnapshots(stores).list({ kind: "interactive_worker_session" });
  const before = records
    .map((record) => record.artifact as OmegaInteractiveWorkerSession)
    .find((session) => session.sessionId === "lane-api")!;
  const brief = compactOmegaInteractiveWorkerSession(before, { keepRecent: 2, at: at(16) });
  const copy = await stores.mailbox.claimNextDelivery(
    { sessionId: "lane-api", toId: worker.id }, worker, { now: at(16) });
  await stores.mailbox.acknowledgeDelivery(copy!.id, { status: "handled", by: worker, at: at(25),
    summary: "upload retry fixed", evidenceRefs: ["ci:run/5120"] });
  await stores.mailbox.acknowledgeDelivery(copy!.parentDeliveryId!, { // (1)
    status: "handled", by: worker, at: at(25), summary: `superseded by ${copy!.id}` });
  return { brief, copy };
}

export async function main() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-worker-dies-")));
  await runUntilCrash(openStores(dir));

  const { plan, execution } = (await recoverOnBoot(openStores(dir), at(15)))!;
  const by = plan.byDecision;
  console.log(`recovery plan: ${plan.recoveryStatus} (${by.resume} resume, ` +
    `${by.restart} restart, ${by.needs_input} needs input, ${by.terminal} terminal)`);
  for (const decision of plan.decisions) {
    const idle = decision.idleMs / 60_000;
    console.log(`  ${decision.sessionId}: ${decision.decision}, idle ${idle} min`);
  }
  const counts = (label: string, c: typeof execution.counts) =>
    console.log(`${label}: ${c.redelivered} re-delivered, ${c.alreadyRedelivered} already, ` +
      `${c.transitionsApplied} transitions recorded`);
  counts("applied", execution.counts);
  const again = (await recoverOnBoot(openStores(dir), at(15)))!;
  counts("applied again", again.execution.counts);

  const stores = openStores(dir);
  const { brief, copy } = await restartApiWorker(stores);
  const rollup = brief.rollup!;
  const claimed = copy?.parentDeliveryId === undefined ? "the original" : "the re-delivered copy";
  console.log(`lane-api: the restarted worker claimed ${claimed}`);
  console.log(`  brief: ${brief.totalTurns} turns, kept ${brief.retainedTurnCount}, rolled up ` +
    `${brief.compactedTurnCount}; evidence kept: ${rollup.preservedEvidenceRefs.join(", ")}`);
  console.log(`  last turns: ${brief.retained.map((turn) => turn.contentSummary).join("; ")}`);
  for (const event of rollup.keyEvents) {
    console.log(`  key event: ${event.contentSummary} (${event.reason})`);
  }
  const api = await stores.mailbox.listDeliveries({ sessionId: "lane-api" });
  const delegations = api.filter((delivery) => delivery.message.intent === "delegation");
  console.log(`  delegations: ${delegations.map((delivery) => delivery.status).join(", ")}`);

  const suite = await runOmegaWorkerRecoveryChaosSuite();
  console.log(`chaos suite: ${suite.summary}`);
  for (const scenario of suite.scenarios) {
    const { scenarioId, posture, expectedPosture } = scenario;
    console.log(`  ${scenarioId}: ${posture} (expected ${expectedPosture})`);
  }
  return { dir, plan, execution, again, brief, copy, suite };
}

if (process.argv[1] === import.meta.filename) await main();
