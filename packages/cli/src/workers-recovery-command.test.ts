import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileAgentMailboxStore,
  FileOmegaDelegatedWorkArtifactStore,
  SqliteOmegaDelegatedWorkArtifactStore,
  createAgentEndpoint,
  createAgentMailboxSession,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  createOmegaWorkerRecoveryPlan,
  createOmegaWorkerRecoveryPlanFromSessions,
  omegaDelegatedWorkArtifactRecordToJson,
  recoveryRedeliveryId,
  type OmegaDelegatedWorkArtifactKind,
  type OmegaDelegatedWorkArtifactRecordCreateInput,
  type OmegaWorkerRecoveryPlan
} from "@omega/core";
import { workersRecoveryCommand } from "./workers-recovery-command.js";

const NOW = "2026-06-02T01:00:00.000Z";
const STALE = "2026-06-02T00:50:00.000Z";
const RECENT = "2026-06-02T00:59:00.000Z";

const main = createAgentEndpoint({ id: "agent:main", kind: "agent", agentId: "main", name: "Main" });
const worker = createAgentEndpoint({ id: "agent:worker", kind: "subagent", agentId: "worker", name: "Worker" });

interface RunResult {
  readonly code: number;
  readonly out: string;
  readonly json: any;
}

async function runWorkersRecovery(args: string[], env?: NodeJS.ProcessEnv): Promise<RunResult> {
  const chunks: string[] = [];
  const code = await workersRecoveryCommand(args, {
    ...(env !== undefined ? { env } : {}),
    stdout: {
      write: (chunk: string | Uint8Array): boolean => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }
    } as Pick<NodeJS.WriteStream, "write">
  });
  const out = chunks.join("");
  return { code, out, json: args.includes("--json") ? (JSON.parse(out) as any) : undefined };
}

async function saveSqliteDelegatedWorkRecord(
  storePath: string,
  input: OmegaDelegatedWorkArtifactRecordCreateInput
) {
  const store = await SqliteOmegaDelegatedWorkArtifactStore.open(storePath);
  try {
    return await store.save(input);
  } finally {
    store.close();
  }
}

async function listSqliteDelegatedWorkRecords(storePath: string, kind: OmegaDelegatedWorkArtifactKind) {
  const store = await SqliteOmegaDelegatedWorkArtifactStore.open(storePath);
  try {
    return await store.list({ kind });
  } finally {
    store.close();
  }
}

/** Seed a durable mailbox holding the orphaned originals the plan re-delivers. */
async function seedMailbox(storePath: string, deliveryIds: readonly string[]): Promise<void> {
  const store = new FileAgentMailboxStore(storePath);
  await store.saveSession(
    createAgentMailboxSession({
      id: "mbx-1",
      objective: "Coordinate a delegated loop.",
      createdAt: "2026-06-02T00:30:00.000Z",
      participants: [
        { endpoint: main, role: "main", required: true },
        { endpoint: worker, role: "worker" }
      ]
    })
  );
  for (const id of deliveryIds) {
    await store.appendDelivery({
      id,
      sessionId: "mbx-1",
      createdAt: "2026-06-02T00:31:00.000Z",
      message: {
        id: `msg-${id}`,
        from: main,
        to: worker,
        intent: "delegation",
        content: `Do the work for ${id}.`,
        timestamp: "2026-06-02T00:31:00.000Z"
      },
      threadId: "thread-1",
      requiresAck: true
    });
  }
}

function stalePlan(deliveryRefs: readonly string[]): OmegaWorkerRecoveryPlan {
  return createOmegaWorkerRecoveryPlan({
    at: NOW,
    staleAfterMs: 300_000,
    sessions: [
      { id: "s-resume", status: "active", lastActivityAt: RECENT },
      {
        id: "s-restart",
        status: "active",
        lastActivityAt: STALE,
        deliveryRefs: [...deliveryRefs],
        workerId: "agent:worker"
      },
      { id: "s-block", status: "blocked", lastActivityAt: RECENT },
      { id: "s-fail", status: "failed", lastActivityAt: RECENT }
    ]
  });
}

describe("omega workers apply-recovery CLI", () => {
  it("builds a non-mutating recovery plan from durable sessions and writes an apply handoff", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-plan-cli-"));
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const sessionStore = path.join(tmp, "worker-recovery-sessions.json");
      const delegatedStore = path.join(tmp, "delegated-work.sqlite");
      const planPath = path.join(tmp, "recovery-plan.json");
      const executionPath = path.join(tmp, "worker-recovery-execution.json");

      await seedMailbox(mailboxStore, ["d-1"]);
      const snapshot = await new FileAgentMailboxStore(mailboxStore).snapshot("mbx-1");
      const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
        capturedAt: STALE,
        status: "active"
      });
      await saveSqliteDelegatedWorkRecord(delegatedStore, { artifact: session });

      const result = await runWorkersRecovery([
        "recovery-plan",
        "--sessions",
        delegatedStore,
        "--mailbox-store",
        mailboxStore,
        "--session-store",
        sessionStore,
        "--at",
        NOW,
        "--stale-after-ms",
        "1",
        "--plan-id",
        "planned-recovery",
        "--out",
        planPath,
        "--check",
        "--json"
      ]);

      expect(result.code).toBe(0);
      expect(result.json).toMatchObject({
        action: "workers.recovery-plan",
        out: planPath,
        plan: {
          protocol: "omega-worker-recovery-plan/v0",
          planId: "planned-recovery",
          recoveryStatus: "degraded",
          restart: ["mbx-1"],
          redeliver: ["d-1"]
        },
        next: {
          recoveryPlanPath: planPath,
          workerRecoveryExecutionPath: executionPath,
          recordStorePath: delegatedStore,
          applyRecoveryCommand: expect.stringContaining(`--plan ${planPath}`)
        }
      });
      expect(result.json.next.applyRecoveryCommand).toContain(`--mailbox-store ${mailboxStore}`);
      expect(result.json.next.applyRecoveryCommand).toContain(`--session-store ${sessionStore}`);
      expect(result.json.next.applyRecoveryCommand).toContain(`--out ${executionPath}`);
      expect(result.json.next.applyRecoveryCommand).toContain("--save-record");
      expect(result.json.next.applyRecoveryCommand).toContain(`--record-store ${delegatedStore}`);
      expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-recovery-plan/v0",
        planId: "planned-recovery",
        recoveryStatus: "degraded"
      });
      // Planning must not re-deliver or record recovery transitions.
      expect((await new FileAgentMailboxStore(mailboxStore).listDeliveries({ sessionId: "mbx-1" })).length).toBe(1);
      await expect(readFile(sessionStore, "utf8")).rejects.toThrow(/ENOENT|no such file/i);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("builds a hosted recovery plan from server interactive-session records", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-hosted-plan-"));
    const server = createServer();
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const delegatedStore = new FileOmegaDelegatedWorkArtifactStore(path.join(tmp, "delegated-work.json"));
      const planPath = path.join(tmp, "hosted-recovery-plan.json");
      const executionPath = path.join(tmp, "hosted-recovery-execution.json");
      const apiKeyEnv = "OMEGA_WORKERS_RECOVERY_TOKEN";
      const apiKey = "hosted-workers-recovery-secret";

      await seedMailbox(mailboxStore, ["d-1"]);
      const snapshot = await new FileAgentMailboxStore(mailboxStore).snapshot("mbx-1");
      const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
        capturedAt: STALE,
        status: "active"
      });
      const sessionRecord = await delegatedStore.save({
        id: "hosted-recovery-session-record",
        artifact: session,
        source: "test:hosted-workers-recovery"
      });
      let listQuery = "";
      let planBody: any;
      let authHeader = "";
      server.on("request", async (req, res) => {
        try {
          authHeader = String(req.headers.authorization ?? "");
          if (authHeader !== `Bearer ${apiKey}`) {
            sendJson(res, 401, { error: "unauthorized" });
            return;
          }
          const url = new URL(req.url ?? "/", "http://localhost");
          if (req.method === "GET" && url.pathname === "/delegated-work-artifacts") {
            listQuery = url.search;
            sendJson(res, 200, {
              delegatedWorkArtifacts: [omegaDelegatedWorkArtifactRecordToJson(sessionRecord)]
            });
            return;
          }
          if (req.method === "POST" && url.pathname === "/workers/recovery-plan") {
            planBody = await readBodyJson(req);
            const plan = createOmegaWorkerRecoveryPlanFromSessions(planBody.interactiveSessions, {
              at: planBody.at,
              staleAfterMs: planBody.staleAfterMs,
              planId: planBody.planId,
              metadata: planBody.metadata
            });
            sendJson(res, 200, { recoveryPlan: plan, source: "interactive_worker_sessions" });
            return;
          }
          sendJson(res, 404, { error: "not found" });
        } catch (error) {
          sendJson(res, 500, { error: String(error) });
        }
      });
      const serverUrl = await listen(server);

      const result = await runWorkersRecovery([
        "recovery-plan",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--session-id",
        "mbx-1",
        "--at",
        NOW,
        "--stale-after-ms",
        "1",
        "--plan-id",
        "hosted-recovery-plan",
        "--out",
        planPath,
        "--execution-out",
        executionPath,
        "--save-record",
        "--record-id",
        "hosted-recovery-execution-record",
        "--check",
        "--json"
      ], { [apiKeyEnv]: apiKey } as NodeJS.ProcessEnv);

      expect(result.code).toBe(0);
      expect(authHeader).toBe(`Bearer ${apiKey}`);
      expect(listQuery).toContain("kind=interactive_worker_session");
      expect(listQuery).toContain("sessionId=mbx-1");
      expect(planBody).toMatchObject({
        planId: "hosted-recovery-plan",
        staleAfterMs: 1,
        metadata: expect.objectContaining({
          command: "workers recovery-plan",
          transport: "server",
          serverUrl,
          sessionId: "mbx-1",
          interactiveSessionRecordIds: ["hosted-recovery-session-record"]
        })
      });
      expect(result.json).toMatchObject({
        action: "workers.recovery-plan",
        transport: "server",
        serverUrl,
        source: "interactive_worker_sessions",
        interactiveSessionRecordIds: ["hosted-recovery-session-record"],
        out: planPath,
        plan: {
          protocol: "omega-worker-recovery-plan/v0",
          planId: "hosted-recovery-plan",
          recoveryStatus: "degraded",
          restart: ["mbx-1"],
          redeliver: ["d-1"]
        },
        next: {
          recoveryPlanPath: planPath,
          workerRecoveryExecutionPath: executionPath,
          serverUrl,
          applyRecoveryCommand: expect.stringContaining(`--server ${serverUrl}`)
        }
      });
      expect(result.json.next.applyRecoveryCommand).toContain(`--server-api-key-env ${apiKeyEnv}`);
      expect(result.json.next.applyRecoveryCommand).toContain(`--plan ${planPath}`);
      expect(result.json.next.applyRecoveryCommand).toContain(`--out ${executionPath}`);
      expect(result.json.next.applyRecoveryCommand).toContain("--save-record");
      expect(result.json.next.applyRecoveryCommand).toContain("--record-id hosted-recovery-execution-record");
      expect(result.out).not.toContain(apiKey);
      expect(JSON.parse(await readFile(planPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-recovery-plan/v0",
        planId: "hosted-recovery-plan",
        recoveryStatus: "degraded"
      });
    } finally {
      server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("exits 1 under --check for a blocked recovery plan before mutating stores", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-plan-blocked-"));
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const sessionStore = path.join(tmp, "worker-recovery-sessions.json");
      const delegatedStore = path.join(tmp, "delegated-work.json");

      await seedMailbox(mailboxStore, ["d-1"]);
      const snapshot = await new FileAgentMailboxStore(mailboxStore).snapshot("mbx-1");
      const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
        capturedAt: RECENT,
        status: "failed"
      });
      await new FileOmegaDelegatedWorkArtifactStore(delegatedStore).save({ artifact: session });

      const result = await runWorkersRecovery([
        "recovery-plan",
        "--sessions",
        delegatedStore,
        "--mailbox-store",
        mailboxStore,
        "--session-store",
        sessionStore,
        "--at",
        NOW,
        "--check",
        "--json"
      ]);

      expect(result.code).toBe(1);
      expect(result.json.plan).toMatchObject({
        protocol: "omega-worker-recovery-plan/v0",
        recoveryStatus: "blocked",
        terminal: ["mbx-1"]
      });
      expect((await new FileAgentMailboxStore(mailboxStore).listDeliveries({ sessionId: "mbx-1" })).length).toBe(1);
      await expect(readFile(sessionStore, "utf8")).rejects.toThrow(/ENOENT|no such file/i);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("applies a recovery-plan file, re-delivers orphaned work, records decisions, and exits 0", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-cli-"));
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const sessionStore = path.join(tmp, "worker-recovery-sessions.json");
      const recordStore = path.join(tmp, "delegated-work.sqlite");
      const planPath = path.join(tmp, "recovery-plan.json");
      const outPath = path.join(tmp, "execution.json");

      await seedMailbox(mailboxStore, ["d-1", "d-2"]);
      const plan = stalePlan(["d-1", "d-2"]);
      await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");

      const result = await runWorkersRecovery([
        "apply-recovery",
        "--plan",
        planPath,
        "--mailbox-store",
        mailboxStore,
        "--session-store",
        sessionStore,
        "--out",
        outPath,
        "--save-record",
        "--record-store",
        recordStore,
        "--record-id",
        "recovery-execution-record",
        "--json"
      ]);

      expect(result.code).toBe(0);
      expect(result.json.recoveryStatus).toBe("degraded");
      expect(result.json.out).toBe(outPath);
      expect(result.json.execution.counts).toMatchObject({
        resumed: 1,
        restarted: 1,
        needsInput: 1,
        terminal: 1,
        transitionsApplied: 4,
        redelivered: 2,
        alreadyRedelivered: 0,
        missing: 0
      });
      expect(result.json.executionRecord).toMatchObject({
        id: "recovery-execution-record",
        kind: "worker_recovery_execution",
        status: "applied",
        planId: plan.planId
      });
      expect(result.json.releaseEvidence).toMatchObject({
        kind: "delegated_work_artifact",
        passed: true,
        metadata: expect.objectContaining({
          recordId: "recovery-execution-record",
          artifactKind: "worker_recovery_execution",
          status: "applied"
        })
      });
      expect(result.json.next.releaseGateCommand).toContain("--delegated-work-record-id recovery-execution-record");
      expect(result.json.next.releaseGateCommand).toContain(`--delegated-work-store ${recordStore}`);
      expect(JSON.parse(await readFile(outPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-recovery-execution/v0",
        planId: plan.planId,
        counts: expect.objectContaining({
          redelivered: 2,
          transitionsApplied: 4
        })
      });

      // The orphaned work was actually re-queued under deterministic plan-scoped ids.
      const reopened = new FileAgentMailboxStore(mailboxStore);
      const expectedD1 = recoveryRedeliveryId(plan.fingerprint, "d-1");
      const requeued = await reopened.getDelivery(expectedD1);
      expect(requeued).toBeDefined();
      expect(requeued?.status).toBe("queued");
      expect(requeued?.parentDeliveryId).toBe("d-1");
      await expect(listSqliteDelegatedWorkRecords(recordStore, "worker_recovery_execution")).resolves.toEqual([
        expect.objectContaining({
          id: "recovery-execution-record",
          artifactId: result.json.execution.executionId,
          status: "applied"
        })
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("applies a hosted recovery plan and returns hosted release evidence", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-hosted-apply-"));
    const server = createServer();
    try {
      const planPath = path.join(tmp, "hosted-plan.json");
      const outPath = path.join(tmp, "hosted-execution.json");
      const apiKeyEnv = "OMEGA_WORKERS_RECOVERY_APPLY_TOKEN";
      const apiKey = "hosted-workers-recovery-apply-secret";
      const plan = stalePlan(["d-1"]);
      await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");

      let applyBody: any;
      let authHeader = "";
      server.on("request", async (req, res) => {
        try {
          authHeader = String(req.headers.authorization ?? "");
          if (authHeader !== `Bearer ${apiKey}`) {
            sendJson(res, 401, { error: "unauthorized" });
            return;
          }
          const url = new URL(req.url ?? "/", "http://localhost");
          if (req.method === "POST" && url.pathname === "/workers/apply-recovery") {
            applyBody = await readBodyJson(req);
            sendJson(res, 200, {
              execution: {
                protocol: "omega-worker-recovery-execution/v0",
                executionId: "hosted-recovery-execution",
                planId: applyBody.plan.planId,
                status: "applied",
                counts: {
                  resumed: 1,
                  restarted: 1,
                  needsInput: 1,
                  terminal: 1,
                  transitionsApplied: 4,
                  redelivered: 1,
                  alreadyRedelivered: 0,
                  missing: 0
                },
                redeliveries: [],
                sessionOutcomes: []
              },
              summary: {
                executionId: "hosted-recovery-execution",
                planId: applyBody.plan.planId,
                complete: true
              },
              executionRecord: {
                id: "hosted-recovery-execution-record",
                kind: "worker_recovery_execution",
                status: "applied",
                artifactId: "hosted-recovery-execution",
                planId: applyBody.plan.planId
              },
              releaseEvidence: {
                kind: "delegated_work_artifact",
                passed: true,
                metadata: {
                  recordId: "hosted-recovery-execution-record",
                  artifactKind: "worker_recovery_execution",
                  status: "applied"
                }
              }
            });
            return;
          }
          sendJson(res, 404, { error: "not found" });
        } catch (error) {
          sendJson(res, 500, { error: String(error) });
        }
      });
      const serverUrl = await listen(server);

      const result = await runWorkersRecovery([
        "apply-recovery",
        "--server",
        serverUrl,
        "--server-api-key-env",
        apiKeyEnv,
        "--plan",
        planPath,
        "--out",
        outPath,
        "--save-record",
        "--record-id",
        "hosted-recovery-execution-record",
        "--record-source",
        "test:hosted-recovery",
        "--record-tag",
        "hosted",
        "--json"
      ], { [apiKeyEnv]: apiKey } as NodeJS.ProcessEnv);

      expect(result.code).toBe(0);
      expect(authHeader).toBe(`Bearer ${apiKey}`);
      expect(applyBody).toMatchObject({
        saveRecord: true,
        recordId: "hosted-recovery-execution-record",
        recordSource: "test:hosted-recovery",
        recordTags: ["hosted"],
        plan: {
          protocol: "omega-worker-recovery-plan/v0",
          planId: plan.planId
        }
      });
      expect(result.json).toMatchObject({
        action: "workers.apply-recovery",
        transport: "server",
        serverUrl,
        planId: plan.planId,
        recoveryStatus: "degraded",
        out: outPath,
        execution: {
          protocol: "omega-worker-recovery-execution/v0",
          executionId: "hosted-recovery-execution",
          counts: expect.objectContaining({
            redelivered: 1,
            transitionsApplied: 4
          })
        },
        executionRecord: {
          id: "hosted-recovery-execution-record",
          kind: "worker_recovery_execution",
          status: "applied"
        },
        releaseEvidence: {
          kind: "delegated_work_artifact",
          passed: true
        },
        next: {
          releaseGateCommand: expect.stringContaining(`--delegated-work-server ${serverUrl}`)
        }
      });
      expect(result.json.next.releaseGateCommand).toContain("--delegated-work-record-id hosted-recovery-execution-record");
      expect(result.out).not.toContain(apiKey);
      expect(JSON.parse(await readFile(outPath, "utf8"))).toMatchObject({
        protocol: "omega-worker-recovery-execution/v0",
        executionId: "hosted-recovery-execution",
        planId: plan.planId
      });
    } finally {
      server.close();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("is idempotent across an orchestrator restart: re-running the same plan does not double-deliver", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-idem-"));
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const sessionStore = path.join(tmp, "worker-recovery-sessions.json");
      const planPath = path.join(tmp, "recovery-plan.json");

      await seedMailbox(mailboxStore, ["d-1", "d-2"]);
      const plan = stalePlan(["d-1", "d-2"]);
      await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");

      const cliArgs = [
        "apply-recovery",
        "--plan",
        planPath,
        "--mailbox-store",
        mailboxStore,
        "--session-store",
        sessionStore,
        "--json"
      ];

      const first = await runWorkersRecovery(cliArgs);
      expect(first.code).toBe(0);
      expect(first.json.execution.counts).toMatchObject({
        redelivered: 2,
        alreadyRedelivered: 0,
        transitionsApplied: 4
      });

      const deliveriesAfterFirst = await new FileAgentMailboxStore(mailboxStore).listDeliveries({ sessionId: "mbx-1" });
      // 2 originals + 2 re-deliveries.
      expect(deliveriesAfterFirst.length).toBe(4);

      // Simulate a second orchestrator restart re-running the SAME plan against the SAME stores.
      const second = await runWorkersRecovery(cliArgs);
      expect(second.code).toBe(0);
      expect(second.json.execution.counts).toMatchObject({
        redelivered: 0,
        alreadyRedelivered: 2,
        restarted: 1,
        transitionsApplied: 0
      });

      // No new deliveries appeared on the second apply — orphaned work delivered exactly once.
      const deliveriesAfterSecond = await new FileAgentMailboxStore(mailboxStore).listDeliveries({ sessionId: "mbx-1" });
      expect(deliveriesAfterSecond.length).toBe(deliveriesAfterFirst.length);

      // A third apply still appends nothing new.
      const third = await runWorkersRecovery(cliArgs);
      expect(third.code).toBe(0);
      expect(third.json.execution.counts).toMatchObject({ redelivered: 0, alreadyRedelivered: 2 });
      const deliveriesAfterThird = await new FileAgentMailboxStore(mailboxStore).listDeliveries({ sessionId: "mbx-1" });
      expect(deliveriesAfterThird.length).toBe(deliveriesAfterFirst.length);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("records a missing outcome when an orphaned original is absent from the mailbox", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-missing-"));
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const sessionStore = path.join(tmp, "worker-recovery-sessions.json");
      const planPath = path.join(tmp, "recovery-plan.json");

      await seedMailbox(mailboxStore, []);
      const plan = stalePlan(["ghost"]);
      await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");

      const result = await runWorkersRecovery([
        "apply-recovery",
        "--plan",
        planPath,
        "--mailbox-store",
        mailboxStore,
        "--session-store",
        sessionStore,
        "--json"
      ]);

      expect(result.code).toBe(0);
      expect(result.json.execution.counts).toMatchObject({ redelivered: 0, missing: 1, restarted: 1 });
      expect(result.json.execution.redeliveries[0]).toMatchObject({ deliveryId: "ghost", outcome: "missing" });
      // Nothing appended for the missing original.
      expect((await new FileAgentMailboxStore(mailboxStore).listDeliveries({ sessionId: "mbx-1" })).length).toBe(0);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("exits 1 for a blocked plan (no recoverable session)", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-blocked-"));
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const sessionStore = path.join(tmp, "worker-recovery-sessions.json");
      const planPath = path.join(tmp, "recovery-plan.json");

      await seedMailbox(mailboxStore, []);
      // Only a failed session -> terminal -> recoveryStatus "blocked".
      const plan = createOmegaWorkerRecoveryPlan({
        at: NOW,
        sessions: [{ id: "s-fail", status: "failed", lastActivityAt: RECENT }]
      });
      expect(plan.recoveryStatus).toBe("blocked");
      await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");

      const result = await runWorkersRecovery([
        "apply-recovery",
        "--plan",
        planPath,
        "--mailbox-store",
        mailboxStore,
        "--session-store",
        sessionStore,
        "--json"
      ]);
      expect(result.code).toBe(1);
      expect(result.json.recoveryStatus).toBe("blocked");
      expect(result.json.execution.counts).toMatchObject({ terminal: 1, redelivered: 0 });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints a human-readable summary without --json", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-human-"));
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const sessionStore = path.join(tmp, "worker-recovery-sessions.json");
      const planPath = path.join(tmp, "recovery-plan.json");

      await seedMailbox(mailboxStore, ["d-1"]);
      const plan = stalePlan(["d-1"]);
      await writeFile(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");

      const result = await runWorkersRecovery([
        "apply-recovery",
        "--plan",
        planPath,
        "--mailbox-store",
        mailboxStore,
        "--session-store",
        sessionStore
      ]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("Applied recovery plan");
      expect(result.out).toContain("1 resumed, 1 restarted");
      expect(result.out).toContain("session s-restart: restart (applied)");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("builds the plan from durable interactive-worker-session snapshots via --sessions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-sessions-ok-"));
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const sessionStore = path.join(tmp, "worker-recovery-sessions.json");
      const delegatedStore = path.join(tmp, "delegated-work.json");

      // Persist a real interactive-worker-session built from a mailbox snapshot.
      await seedMailbox(mailboxStore, ["d-1"]);
      const snapshot = await new FileAgentMailboxStore(mailboxStore).snapshot("mbx-1");
      const session = createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, {
        capturedAt: STALE,
        status: "active"
      });
      await new FileOmegaDelegatedWorkArtifactStore(delegatedStore).save({ artifact: session });

      // Pin --at far enough past STALE (+ tiny staleness) so the session classifies as restart,
      // and pin --plan-id so the built plan is deterministic.
      const result = await runWorkersRecovery([
        "apply-recovery",
        "--sessions",
        delegatedStore,
        "--mailbox-store",
        mailboxStore,
        "--session-store",
        sessionStore,
        "--at",
        NOW,
        "--stale-after-ms",
        "1",
        "--plan-id",
        "plan-from-sessions",
        "--json"
      ]);

      expect(result.code).toBe(0);
      expect(result.json.planId).toBe("plan-from-sessions");
      // The session was stale -> restart -> its in-flight delivery (d-1) re-delivered.
      expect(result.json.execution.counts.restarted).toBe(1);
      expect(result.json.execution.counts.redelivered).toBe(1);
      expect((await new FileAgentMailboxStore(mailboxStore).listDeliveries({ sessionId: "mbx-1" })).length).toBe(2);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects a --sessions store with no interactive worker sessions", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-workers-recovery-sessions-"));
    try {
      const mailboxStore = path.join(tmp, "agent-mailboxes.json");
      const sessionStore = path.join(tmp, "worker-recovery-sessions.json");
      const delegatedStore = path.join(tmp, "delegated-work.json");
      await writeFile(delegatedStore, `${JSON.stringify({ version: 1, records: [] }, null, 2)}\n`, "utf8");

      await expect(
        runWorkersRecovery([
          "apply-recovery",
          "--sessions",
          delegatedStore,
          "--mailbox-store",
          mailboxStore,
          "--session-store",
          sessionStore,
          "--json"
        ])
      ).rejects.toThrow(/No interactive worker sessions/);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints help and exits 0", async () => {
    const result = await runWorkersRecovery(["help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("workers apply-recovery");
  });

  // W-055: both recovery-plan paths read --at/--now, --stale-after-ms and --plan-id (the tests above
  // pin them for --sessions and --server), but neither recovery-plan usage line named them.
  it("help names --at/--now, --stale-after-ms and --plan-id on both recovery-plan lines", async () => {
    const result = await runWorkersRecovery(["--help"]);
    expect(result.code).toBe(0);
    const planLines = result.out.split("\n").filter((line) => line.trim().startsWith("omega workers recovery-plan "));
    expect(planLines).toHaveLength(2);
    for (const line of planLines) {
      for (const flag of ["[--at <iso>|--now <iso>]", "[--stale-after-ms N]", "[--plan-id id]"]) {
        expect(line).toContain(flag);
      }
    }
    expect(result.out).toMatch(/a --plan file is read as-is/);
  });
});

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

async function readBodyJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.length > 0 ? JSON.parse(raw) : {};
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(`${JSON.stringify(body)}\n`);
}
