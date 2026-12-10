import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { createArtifactFs } from "../artifact/index.js";
import { createWorkQueue, createWorkQueueSqliteEventStore } from "../process-queue/index.js";
import { createLocalSandboxProvider } from "../sandbox/index.js";
import {
  createDistributedSocietyRuntime,
  createSocietyBudgetGovernor,
  createSocietyTopicRouter,
  createSqliteSideEffectLedger,
  createWorkStealingTaskPool,
  formatSocietySseEvent,
  isSocietySchedulerError,
  type SocietyLiveEvent
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Distributed Society 1,000-2,000+ Agent Scale", () => {
  it("runs 1,000 concurrent hierarchical agents with sharded topic routing, work stealing, $0.000000 budget overshoot, and 0 leaks", async () => {
    const runtime = createDistributedSocietyRuntime({
      societyId: "soc-scale-1000",
      orgName: "Omega Scale Org",
      shardCount: 64,
      mailboxHighWaterMark: 128,
      overflowPolicy: "backpressure",
      maxFanOutPerMessage: 64, // structurally prevents O(N^2) broadcast storms across 1,000 agents
      budgetLimits: {
        maxTotalCostUsd: 10.0,
        maxSquadCostUsd: 1.0,
        maxAgentCostUsd: 0.05
      }
    });

    const squadCount = 40;
    const agentsPerSquad = 25; // 1,000 agents total
    const allAgents: string[] = [];
    const subscriptions = new Map<string, ReturnType<typeof runtime.router.subscribe>>();

    const t0 = performance.now();
    for (let s = 0; s < squadCount; s += 1) {
      const teamId = `team-${Math.floor(s / 8)}`;
      const squadId = `squad-${s}`;
      const spawned = runtime.spawnSquadAgents({ squadId, teamId, count: agentsPerSquad, capacity: 4 });
      for (const agentId of spawned) {
        allAgents.push(agentId);
        subscriptions.set(agentId, runtime.router.subscribe(agentId, `squad:${squadId}`));
      }
    }
    expect(allAgents).toHaveLength(1000);
    expect(runtime.topology.size()).toBe(1000);

    // Enqueue 2,000 skewed tasks (heavily skewed onto squads 0..4 to force cross-squad work stealing).
    for (let i = 0; i < 2000; i += 1) {
      const squadId = `squad-${i % 5}`;
      runtime.taskPool.enqueue({
        id: `task-${i}`,
        squadId,
        stage: "map",
        priority: i % 10 === 0 ? "high" : "normal",
        payload: { index: i }
      });
    }

    // Execute all 2,000 tasks across 1,000 agents with atomic pre-flight budget reservations and sharded squad messages.
    let completed = 0;
    let stolenCount = 0;
    const workers = allAgents.map(async (agentId, idx) => {
      const squadId = `squad-${Math.floor(idx / agentsPerSquad)}`;
      const sub = subscriptions.get(agentId)!;
      for (;;) {
        const claimed = runtime.taskPool.claim(squadId);
        if (claimed === undefined) break;
        if (claimed.stolen) stolenCount += 1;
        const res = runtime.budget.reserve({
          agentId,
          squadId,
          estimatedCostUsd: 0.002,
          estimatedTokens: 100
        });
        expect(res.granted).toBe(true);
        if (res.granted) {
          runtime.scheduler.assign({ id: claimed.task.id, description: `map ${claimed.task.id}` }, { memberId: agentId });
          runtime.scheduler.startAssignment(claimed.task.id);
          await runtime.router.publishAsync({
            topic: `squad:${squadId}`,
            senderId: agentId,
            summary: `completed ${claimed.task.id}`
          });
          sub.drain();
          runtime.scheduler.completeAssignment(claimed.task.id);
          runtime.budget.commit(res.reservationId, { actualCostUsd: 0.0015, actualTokens: 80 });
          runtime.taskPool.markCompleted(claimed.task.id);
          completed += 1;
        }
      }
      sub.drain();
    });
    await Promise.all(workers);
    const elapsedMs = performance.now() - t0;

    expect(completed).toBe(2000);
    expect(stolenCount).toBeGreaterThan(0); // proves cross-squad work-stealing executed
    expect(runtime.router.stats().droppedCount).toBe(0);
    expect(runtime.budget.snapshot().overshootCostUsd).toBe(0);
    expect(runtime.budget.snapshot().committedCostUsd).toBeCloseTo(3.0, 6);
    // 1,000 agents x 2,000 tasks must finish well under 5 seconds (previously O(M*A^2) took minutes!).
    expect(elapsedMs).toBeLessThan(5_000);

    // Clean teardown proves 0 leaks.
    const receipt = await runtime.shutdown();
    expect(receipt.leakedTimers).toBe(0);
    expect(receipt.leakedSandboxes).toBe(0);
    expect(receipt.leakedSubscribers).toBe(0);
    expect(receipt.budgetOvershootUsd).toBe(0);
  });

  it("rejects O(N^2) broadcast fan-out exceeding maxFanOutPerMessage and guarantees 0 dropped messages under backpressure", async () => {
    const router = createSocietyTopicRouter({
      shardCount: 16,
      mailboxHighWaterMark: 4,
      overflowPolicy: "backpressure",
      maxFanOutPerMessage: 10
    });
    const subs = Array.from({ length: 12 }, (_, i) => router.subscribe(`a-${i}`, "global-all"));
    expect(() =>
      router.publish({ topic: "global-all", senderId: "coord", summary: "illegal global broadcast" })
    ).toThrow(/exceeds maxFanOutPerMessage/);
    for (const s of subs) s.unsubscribe();

    // Backpressure test: producer publishes 20 messages into HWM=4 mailbox while consumer drains asynchronously.
    const sub = router.subscribe("slow-consumer", "squad:bp");
    const received: string[] = [];
    const producer = (async () => {
      for (let i = 0; i < 20; i += 1) {
        await router.publishAsync({ topic: "squad:bp", senderId: "fast-producer", summary: `msg-${i}` });
      }
    })();
    const consumer = (async () => {
      while (received.length < 20) {
        const batch = sub.drain(2);
        for (const m of batch) received.push(m.summary);
        if (received.length < 20) await new Promise((r) => setTimeout(r, 1));
      }
    })();
    await Promise.all([producer, consumer]);
    expect(received).toHaveLength(20);
    expect(router.stats().droppedCount).toBe(0);
    expect(router.stats().backpressureWaits).toBeGreaterThan(0);
    router.dispose();
  });

  it("enforces exact $0.000000 budget overshoot across racing micro-dollar reservations", () => {
    const gov = createSocietyBudgetGovernor({ maxTotalCostUsd: 0.01 }); // exact 10,000 micro-USD
    let granted = 0;
    let denied = 0;
    for (let i = 0; i < 50; i += 1) {
      const r = gov.reserve({ agentId: `a-${i}`, estimatedCostUsd: 0.000333 }); // 333 micro-USD -> max 30 fit (9,990 micro-USD)
      if (r.granted) {
        granted += 1;
        gov.commit(r.reservationId, { actualCostUsd: 0.000333 });
      } else {
        denied += 1;
      }
    }
    expect(granted).toBe(30);
    expect(denied).toBe(20);
    const snap = gov.snapshot();
    expect(snap.committedCostUsd).toBe(0.00999);
    expect(snap.overshootCostUsd).toBe(0);
    expect(snap.deniedCount).toBe(20);
  });

  it("balances skewed multi-squad work via WorkStealingTaskPool", () => {
    const pool = createWorkStealingTaskPool();
    for (let i = 0; i < 10; i += 1) {
      pool.enqueue({ id: `w-${i}`, squadId: "squad-hot", stage: "build", priority: "normal", payload: { i } });
    }
    const localClaim = pool.claim("squad-hot");
    expect(localClaim?.stolen).toBe(false);
    const stolenClaim = pool.claim("squad-idle");
    expect(stolenClaim?.stolen).toBe(true);
    expect(stolenClaim?.task.squadId).toBe("squad-hot");
    expect(pool.stats().claimedLocal).toBe(1);
    expect(pool.stats().claimedStolen).toBe(1);
  });
});

describe("Per-Agent Sandboxed Computers & Shared Team Artifact Exchange", () => {
  it("provisions isolated sandbox computers per agent, executes real build/test commands, exchanges SHA-256 artifacts, blocks path escape, and reaps cleanly", async () => {
    const baseDir = makeTempDir("omega-soc-comp-sbx-");
    const artifactRoot = makeTempDir("omega-soc-comp-art-");
    const provider = createLocalSandboxProvider({ baseDir });
    const artifacts = createArtifactFs({ root: artifactRoot });

    const runtime = createDistributedSocietyRuntime({
      societyId: "soc-computers",
      sandboxProvider: provider,
      artifacts,
      maxConcurrentComputers: 4
    });
    runtime.spawnSquadAgents({ squadId: "build-squad", count: 2, role: "engineer" });
    const pool = runtime.computerPool!;

    const compA = await pool.provisionComputer({ agentId: "build-squad-a0", squadId: "build-squad" });
    const compB = await pool.provisionComputer({ agentId: "build-squad-a1", squadId: "build-squad" });
    expect(compA.rootDir).not.toBe(compB.rootDir);
    expect(existsSync(compA.rootDir)).toBe(true);
    expect(existsSync(compB.rootDir)).toBe(true);

    // Agent A writes code & executes a real Node build inside its own isolated computer.
    await pool.writeFile(
      "build-squad-a0",
      "src/compute.mjs",
      "export const sum = (a, b) => a + b;\nconsole.log(JSON.stringify({ built: true, result: sum(19, 23) }));\n"
    );
    await pool.writeFile("build-squad-a0", "private-note.txt", "agent-a-only-secret");
    const buildExec = await pool.execInComputer("build-squad-a0", {
      command: process.execPath,
      args: ["src/compute.mjs"]
    });
    expect(buildExec.exitCode).toBe(0);
    expect(JSON.parse(buildExec.stdout.trim())).toEqual({ built: true, result: 42 });

    // Agent A publishes build output artifact to the content-addressed team blackboard.
    await pool.writeFile("build-squad-a0", "dist/bundle.json", JSON.stringify({ module: "compute", answer: 42 }));
    const published = await pool.publishArtifact({
      agentId: "build-squad-a0",
      relPath: "dist/bundle.json",
      name: "compute-bundle"
    });
    expect(published.ref.sha256).toMatch(/^[a-f0-9]{64}$/u);

    // Isolation check: Agent B CANNOT read Agent A's private file or escape its own workspace.
    await expect(pool.readFile("build-squad-a1", "private-note.txt")).rejects.toThrow();
    await expect(pool.writeFile("build-squad-a1", "../escape.txt", "nope")).rejects.toThrow(/escapes workspace/);

    // Agent B fetches the verified artifact into its OWN isolated computer and runs a real verification test.
    await pool.fetchArtifact("build-squad-a1", published.id, "inputs/bundle.json");
    const verifyExec = await pool.execInComputer("build-squad-a1", {
      command: process.execPath,
      args: [
        "-e",
        "const fs=require('node:fs'); const d=JSON.parse(fs.readFileSync('inputs/bundle.json','utf8')); if(d.answer!==42) process.exit(1); console.log('VERIFIED_OK');"
      ]
    });
    expect(verifyExec.exitCode).toBe(0);
    expect(verifyExec.stdout.trim()).toBe("VERIFIED_OK");

    // Clean teardown removes every workspace directory with 0 leaked sandboxes.
    const receipt = await runtime.shutdown();
    expect(receipt.leakedSandboxes).toBe(0);
    expect(receipt.leakedTimers).toBe(0);
    expect(existsSync(compA.rootDir)).toBe(false);
    expect(existsSync(compB.rootDir)).toBe(false);
  });
});

describe("Multi-User + Multi-Agent Collaboration, Approval Gates, Steer/Rewind & SSE", () => {
  it("supports human participants, blackboard @mentions, fail-closed approval gates, computer inspection, agent/squad steer+pause+rewind, and SSE streaming", async () => {
    const baseDir = makeTempDir("omega-soc-collab-sbx-");
    const artifactRoot = makeTempDir("omega-soc-collab-art-");
    const runtime = createDistributedSocietyRuntime({
      societyId: "soc-collab",
      sandboxProvider: createLocalSandboxProvider({ baseDir }),
      artifacts: createArtifactFs({ root: artifactRoot })
    });
    const agents = runtime.spawnSquadAgents({ squadId: "sq-alpha", count: 3, role: "builder" });
    const [a0, a1] = [agents[0]!, agents[1]!];

    const streamed: SocietyLiveEvent[] = [];
    const unsubscribe = runtime.collaboration.subscribe((ev) => streamed.push(ev));

    // 1. Humans join as first-class participants (operator user + read-only observer).
    const alice = runtime.collaboration.joinHuman({ userId: "user-alice", displayName: "Alice", role: "human", squadIds: ["sq-alpha"] });
    runtime.collaboration.joinHuman({ userId: "user-bob", displayName: "Bob Observer", role: "observer", squadIds: ["sq-alpha"] });
    expect(alice.kind).toBe("human");
    expect(runtime.collaboration.listParticipants().some((p) => p.id === "user-alice" && p.kind === "human")).toBe(true);

    // 2. Human posts message with @mention -> wakes mentioned agent topic only.
    const mentionSub = runtime.router.subscribe(a0, `mention:${a0}`);
    const posted = runtime.collaboration.postMessage({
      authorId: "user-alice",
      authorKind: "human",
      channel: "squad:sq-alpha",
      text: `Please prioritize build pipeline @${a0}`
    });
    expect(posted.mentions).toContain(a0);
    expect(mentionSub.drain()).toHaveLength(1);

    // 3. Human assigns & reassigns task.
    const assigned = runtime.collaboration.assignTask({
      actorUserId: "user-alice",
      workItem: { id: "wi-deploy", description: "Prepare staging release" },
      targetAgentId: a0
    });
    expect(assigned.memberId).toBe(a0);
    const reassigned = runtime.collaboration.reassignTask({
      actorUserId: "user-alice",
      workItemId: "wi-deploy",
      fromAgentId: a0,
      toAgentId: a1,
      reason: "load shift"
    });
    expect(reassigned.memberId).not.toBe(a0);

    // 4. Approval gate: agent requests approval -> agent spoofing & observer BOTH fail closed -> Alice approves!
    const { record: pendingApproval, decision } = runtime.collaboration.requestApproval({
      agentId: a0,
      squadId: "sq-alpha",
      action: "deploy.staging",
      summary: "Promote staging build #42",
      riskLevel: "high",
      timeoutMs: 30_000
    });
    expect(() =>
      runtime.collaboration.decideApproval(pendingApproval.id, { actorUserId: a0, decision: "approved" })
    ).toThrow(/not a registered human participant/);
    try {
      runtime.collaboration.decideApproval(pendingApproval.id, { actorUserId: "user-bob", decision: "approved" });
      expect.unreachable("observer must not approve gated action");
    } catch (err) {
      expect(isSocietySchedulerError(err) && err.code === "UNAUTHORIZED_ACTOR").toBe(true);
    }
    const approved = runtime.collaboration.decideApproval(pendingApproval.id, {
      actorUserId: "user-alice",
      decision: "approved",
      note: "verified tests"
    });
    expect(approved.status).toBe("approved");
    expect((await decision).decidedByUserId).toBe("user-alice");

    // 5. Human inspects agent's sandbox computer & live command logs.
    await runtime.computerPool!.provisionComputer({ agentId: a0, squadId: "sq-alpha" });
    await runtime.computerPool!.execInComputer(a0, { command: process.execPath, args: ["-e", "console.log('hi-human')"] });
    const inspected = runtime.collaboration.inspectAgentComputer("user-alice", a0);
    expect(inspected?.commandCount).toBe(1);
    expect(inspected?.recentLogs[0]?.stdoutTail).toContain("hi-human");

    // 6. Human pauses, steers, rewinds agent AND pauses/resumes/steers whole squad.
    const ckpt1 = runtime.collaboration.recordCheckpoint({ agentId: a0, step: 1, label: "init", state: { phase: 1 } });
    runtime.collaboration.recordCheckpoint({ agentId: a0, step: 2, label: "bad-turn", state: { phase: 2 } });
    runtime.collaboration.pauseAgent("user-alice", a0, "review");
    expect(runtime.collaboration.isAgentPaused(a0)).toBe(true);
    runtime.collaboration.steerAgent("user-alice", a0, "Switch to deterministic reducer");
    const dirs = runtime.collaboration.consumeSteeringDirectives(a0);
    expect(dirs).toHaveLength(1);
    expect(dirs[0]?.directive).toBe("Switch to deterministic reducer");
    const rewind = runtime.collaboration.rewindAgent("user-alice", a0, ckpt1.checkpointId, "revert bad turn");
    expect(rewind.discardedCheckpoints).toBe(1);
    expect(runtime.collaboration.listCheckpoints(a0)).toHaveLength(1);
    runtime.collaboration.resumeAgent("user-alice", a0);
    expect(runtime.collaboration.isAgentPaused(a0)).toBe(false);

    const pausedSquad = runtime.collaboration.pauseSquad("user-alice", "sq-alpha");
    expect(pausedSquad).toHaveLength(3);
    const steeredSquad = runtime.collaboration.steerSquad("user-alice", "sq-alpha", "Freeze schema changes");
    expect(steeredSquad).toHaveLength(3);
    const resumedSquad = runtime.collaboration.resumeSquad("user-alice", "sq-alpha");
    expect(resumedSquad).toHaveLength(3);

    // 7. SSE streaming format & Last-Event-ID replay.
    expect(streamed.length).toBeGreaterThan(8);
    const sse = formatSocietySseEvent(streamed[0]!);
    expect(sse).toContain(`id: ${streamed[0]!.seq}\n`);
    expect(sse).toContain(`event: ${streamed[0]!.type}\n`);
    expect(sse).toContain("data: {");
    const replay = runtime.collaboration.replaySince(streamed[2]!.seq);
    expect(replay.every((e) => e.seq > streamed[2]!.seq)).toBe(true);

    unsubscribe();
    const teardown = await runtime.shutdown();
    expect(teardown.leakedTimers).toBe(0);
    expect(teardown.leakedSandboxes).toBe(0);
  });
});

describe("Distributed SIGKILL Chaos Recovery (Real Multi-Process SQLite WAL)", () => {
  it("recovers 100% of tasks with 0 lost tasks and 0 duplicate side-effects after hard SIGKILL mid-flight", async () => {
    const dir = makeTempDir("omega-soc-sigkill-");
    const queueDb = path.join(dir, "work-queue.sqlite");
    const effectDb = path.join(dir, "side-effects.sqlite");
    const readyDir = path.join(dir, "ready");
    const effectLog = path.join(dir, "committed-effects.jsonl");
    const workerScript = path.join(dir, "chaos-worker.mjs");

    // Enqueue 12 tasks into durable SQLite WAL queue with short 350ms visibility timeout.
    const queueStore = createWorkQueueSqliteEventStore({ databasePath: queueDb, timeoutMs: 15_000 });
    const queue = createWorkQueue({ eventStore: queueStore, leaseVisibilityMs: 350 });
    for (let i = 0; i < 12; i += 1) {
      queue.enqueue({
        idempotencyKey: `soc-chaos:wi-${i}`,
        kind: "society-work",
        tenantId: "soc-chaos",
        payload: { workItemId: `wi-${i}`, stage: "reduce", value: i * 10 },
        maxAttempts: 5
      });
    }
    queue.close();

    // Resolve built @omega/core dist URLs for the real child OS worker processes.
    const coreDistDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../dist");
    const queueModUrl = pathToFileURL(path.join(coreDistDir, "harness-os-process-queue.js")).href;
    const socModUrl = pathToFileURL(path.join(coreDistDir, "harness-os-society-scheduler.js")).href;

    writeFileSync(
      workerScript,
      `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createWorkQueue, createWorkQueueSqliteEventStore } from ${JSON.stringify(queueModUrl)};
import { createSqliteSideEffectLedger } from ${JSON.stringify(socModUrl)};

const mode = process.env.WORKER_MODE; // "kill_before_commit" | "kill_after_commit" | "survivor"
const workerId = process.env.WORKER_ID;
const queueDb = process.env.QUEUE_DB;
const effectDb = process.env.EFFECT_DB;
const readyDir = process.env.READY_DIR;
const effectLog = process.env.EFFECT_LOG;
mkdirSync(readyDir, { recursive: true });

const store = createWorkQueueSqliteEventStore({ databasePath: queueDb, timeoutMs: 15000 });
const q = createWorkQueue({ eventStore: store, leaseVisibilityMs: 350 });
const ledger = createSqliteSideEffectLedger({ databasePath: effectDb, timeoutMs: 15000 });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (mode === "kill_before_commit" || mode === "kill_after_commit") {
  const leased = q.lease(workerId, { kind: "society-work", tenantId: "soc-chaos" });
  if (leased) {
    const workItemId = String(leased.item.payload.workItemId);
    const stage = String(leased.item.payload.stage);
    if (mode === "kill_after_commit") {
      const hash = createHash("sha256").update(workItemId + ":" + stage).digest("hex");
      const committed = ledger.commitOnce({
        societyId: "soc-chaos",
        workItemId,
        stage,
        leaseId: leased.leaseId,
        workerPid: process.pid,
        resultHash: hash,
        payload: { workItemId, executedBy: workerId }
      });
      if (committed.committed) {
        appendFileSync(effectLog, JSON.stringify({ workItemId, stage, workerId, pid: process.pid }) + "\\n");
      }
    }
    writeFileSync(path.join(readyDir, workerId + ".ready"), JSON.stringify({ pid: process.pid, workItemId, leaseId: leased.leaseId }));
    // Hold lease and hang until parent sends SIGKILL!
    await sleep(60000);
  }
} else {
  // Survivor worker drains all remaining + expired-lease tasks cleanly until queue is 100% done.
  let idleTicks = 0;
  while (idleTicks < 25) {
    const leased = q.lease(workerId, { kind: "society-work", tenantId: "soc-chaos" });
    if (!leased) {
      q.refresh();
      const remaining = q.list({ state: "queued" }).length + q.list({ state: "leased" }).length;
      if (remaining === 0) break;
      idleTicks += 1;
      await sleep(60);
      continue;
    }
    idleTicks = 0;
    const workItemId = String(leased.item.payload.workItemId);
    const stage = String(leased.item.payload.stage);
    const hash = createHash("sha256").update(workItemId + ":" + stage).digest("hex");
    const committed = ledger.commitOnce({
      societyId: "soc-chaos",
      workItemId,
      stage,
      leaseId: leased.leaseId,
      workerPid: process.pid,
      resultHash: hash,
      payload: { workItemId, executedBy: workerId }
    });
    if (committed.committed) {
      appendFileSync(effectLog, JSON.stringify({ workItemId, stage, workerId, pid: process.pid }) + "\\n");
    }
    q.complete(leased.leaseId, { result: { workItemId, duplicatePrevented: committed.duplicatePrevented } });
  }
}
ledger.close();
q.close();
`,
      "utf8"
    );

    const spawnWorker = (workerId: string, mode: string) =>
      spawn(process.execPath, [workerScript], {
        env: {
          ...process.env,
          WORKER_ID: workerId,
          WORKER_MODE: mode,
          QUEUE_DB: queueDb,
          EFFECT_DB: effectDb,
          READY_DIR: readyDir,
          EFFECT_LOG: effectLog
        },
        stdio: "pipe"
      });

    // Spawn 2 victim OS processes: one killed BEFORE side-effect commit, one killed AFTER side-effect commit (before queue.complete)!
    const victimBefore = spawnWorker("victim-before", "kill_before_commit");
    const victimAfter = spawnWorker("victim-after", "kill_after_commit");

    const waitReady = async (workerId: string): Promise<{ pid: number; workItemId: string }> => {
      const file = path.join(readyDir, `${workerId}.ready`);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as { pid: number; workItemId: string };
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Worker ${workerId} did not reach ready checkpoint`);
    };

    const [readyBefore, readyAfter] = await Promise.all([waitReady("victim-before"), waitReady("victim-after")]);

    // Hard SIGKILL both live worker OS processes mid-flight!
    const waitExit = (child: ReturnType<typeof spawn>) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
    const exitBeforeP = waitExit(victimBefore);
    const exitAfterP = waitExit(victimAfter);
    process.kill(readyBefore.pid, "SIGKILL");
    process.kill(readyAfter.pid, "SIGKILL");
    const [exitBefore, exitAfter] = await Promise.all([exitBeforeP, exitAfterP]);
    expect(exitBefore.signal).toBe("SIGKILL");
    expect(exitAfter.signal).toBe("SIGKILL");

    // Spawn 3 surviving worker processes to recover expired leases and finish all 12 tasks!
    const survivors = [
      spawnWorker("survivor-1", "survivor"),
      spawnWorker("survivor-2", "survivor"),
      spawnWorker("survivor-3", "survivor")
    ];
    const survivorExits = await Promise.all(survivors.map(waitExit));
    for (const ex of survivorExits) {
      expect(ex.code).toBe(0);
    }

    // Verify 100% task completion, 0 lost tasks, and EXACTLY 12 side effects (0 duplicates)!
    const verifyStore = createWorkQueueSqliteEventStore({ databasePath: queueDb, timeoutMs: 15_000 });
    const verifyQueue = createWorkQueue({ eventStore: verifyStore, leaseVisibilityMs: 350 });
    const doneItems = verifyQueue.list({ state: "done" });
    expect(doneItems).toHaveLength(12);
    expect(verifyQueue.listDead()).toHaveLength(0);
    // Confirm the task killed AFTER commit had duplicatePrevented === true on recovery!
    const afterItem = doneItems.find((it) => it.payload["workItemId"] === readyAfter.workItemId);
    expect(afterItem?.result?.["duplicatePrevented"]).toBe(true);
    verifyQueue.close();

    const verifyLedger = createSqliteSideEffectLedger({ databasePath: effectDb, timeoutMs: 15_000 });
    expect(verifyLedger.count("soc-chaos")).toBe(12);
    verifyLedger.close();

    const logLines = readFileSync(effectLog, "utf8").trim().split("\n").filter(Boolean);
    expect(logLines).toHaveLength(12);
    const uniqueWorkItems = new Set(logLines.map((line) => (JSON.parse(line) as { workItemId: string }).workItemId));
    expect(uniqueWorkItems.size).toBe(12);
  }, 30_000);
});
