import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FileAgentMailboxStore,
  FileOmegaWorkerRecoverySessionStore,
  agentReleaseDelegatedWorkArtifactRecordToEvidence,
  applyOmegaWorkerRecoveryPlan,
  createOmegaWorkerRecoveryPlanFromSessions,
  isOmegaInteractiveWorkerSession,
  omegaDelegatedWorkArtifactRecordToJson,
  omegaWorkerRecoveryPlanToJson,
  omegaWorkerRecoveryExecutionToJson,
  parseOmegaWorkerRecoveryPlan,
  summarizeOmegaWorkerRecoveryPlan,
  summarizeOmegaWorkerRecoveryExecution,
  type JsonObject,
  type OmegaDelegatedWorkArtifactRecord,
  type OmegaInteractiveWorkerSession,
  type OmegaWorkerRecoveryExecution,
  type OmegaWorkerRecoveryMailboxPort,
  type OmegaWorkerRecoveryPlan,
  type OmegaWorkerRecoverySessionPort
} from "@omega/core";
import {
  applyRemoteWorkerRecovery,
  listRemoteDelegatedWorkArtifactRecords,
  planRemoteWorkerRecovery,
  readJsonObjectField,
  type OmegaCliServerAuth
} from "./omega-server-client.js";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";

/**
 * `omega workers apply-recovery` is the operator-facing executor for an
 * {@link OmegaWorkerRecoveryPlan}. It wires durable mailbox + session-transition
 * ports and runs `applyOmegaWorkerRecoveryPlan`, so the orphaned in-flight work of a crashed
 * orchestrator is actually re-queued and each session's recovery decision is recorded — exactly
 * once. Re-running the same plan against the same stores is idempotent: nothing is double
 * delivered and no transition is re-recorded (it is the real orchestrator-restart scenario).
 *
 * Two plan sources:
 *  - `--plan <file>`: read + parse a persisted `omega-worker-recovery-plan/v0` artifact.
 *  - `--sessions <store>`: build the plan from durable interactive-worker-session snapshots in a
 *    delegated-work artifact ledger (the state that survives the crash), via
 *    `createOmegaWorkerRecoveryPlanFromSessions`.
 *
 * The session-transition port is persisted to a small JSON file (`--session-store`) so the
 * idempotency guard survives the orchestrator restart it models. Its idempotency key mirrors the
 * executor's contract: `planId::sessionId::decision`.
 */
export interface WorkersRecoveryCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly env?: NodeJS.ProcessEnv;
}

export async function workersRecoveryCommand(
  args: readonly string[],
  io: WorkersRecoveryCommandIo = { stdout: process.stdout }
): Promise<number> {
  const command = args[0] ?? "help";

  if (command === "help" || command === "--help" || command === "-h") {
    printWorkersRecoveryHelp(io);
    return 0;
  }

  if (command === "recovery-plan" || command === "plan-recovery" || command === "plan") {
    return workersRecoveryPlan(args.slice(1), io);
  }

  if (command !== "apply-recovery" && command !== "recover" && command !== "apply") {
    throw new Error(`Unknown workers command: ${command}. Try: omega workers recovery-plan --sessions .omega/delegated-work.json --out .omega/worker-recovery-plan.json`);
  }

  const rest = args.slice(1);

  const remoteServerUrl = workersRecoveryServerUrlFromArgs(rest);
  if (remoteServerUrl !== undefined) {
    return workersRecoveryApplyRemote(rest, io, remoteServerUrl);
  }

  const plan = await loadRecoveryPlan(rest);

  const mailboxStorePath = valueAfter(rest, "--mailbox-store") ??
    valueAfter(rest, "--mailbox") ??
    valueAfter(rest, "--agent-mailbox-store");
  if (mailboxStorePath === undefined) {
    throw new Error("workers apply-recovery requires --mailbox-store <file> (the durable agent-mailbox ledger holding the orphaned deliveries).");
  }
  const sessionStorePath = valueAfter(rest, "--session-store") ??
    valueAfter(rest, "--recovery-store") ??
    valueAfter(rest, "--transition-store");
  if (sessionStorePath === undefined) {
    throw new Error("workers apply-recovery requires --session-store <file> (the durable recovery-transition ledger).");
  }

  const mailbox: OmegaWorkerRecoveryMailboxPort = new FileAgentMailboxStore(mailboxStorePath);
  const sessions: OmegaWorkerRecoverySessionPort = new FileOmegaWorkerRecoverySessionStore(sessionStorePath);

  const execution = await applyOmegaWorkerRecoveryPlan(plan, {
    mailbox,
    sessions,
    ...(valueAfter(rest, "--now") !== undefined ? { now: valueAfter(rest, "--now")! } : {})
  }, cleanJsonObject({
    executionId: valueAfter(rest, "--execution-id"),
    metadata: jsonObjectArg(rest, "--metadata-json")
  }) as Parameters<typeof applyOmegaWorkerRecoveryPlan>[2]);

  const outPath = valueAfter(rest, "--out");
  if (outPath !== undefined) {
    await writeFileJson(outPath, omegaWorkerRecoveryExecutionToJson(execution));
  }
  const executionRecord = await maybeSaveWorkerRecoveryExecutionRecord(rest, execution);

  writeWorkersRecoveryResponse(plan, execution, rest, io, executionRecord);

  // ready/degraded recovery is a clean execution (degraded is the normal crash-recovery case);
  // a `blocked` plan (no resumable/restartable/needs-input session) is the only non-clean exit.
  return plan.recoveryStatus === "blocked" ? 1 : 0;
}

async function workersRecoveryPlan(args: readonly string[], io: WorkersRecoveryCommandIo): Promise<number> {
  const remoteServerUrl = workersRecoveryServerUrlFromArgs(args);
  if (remoteServerUrl !== undefined) {
    return workersRecoveryPlanRemote(args, io, remoteServerUrl);
  }
  const plan = await loadRecoveryPlan(args);
  const outPath = valueAfter(args, "--out") ??
    valueAfter(args, "--plan-out") ??
    valueAfter(args, "--recovery-plan-out");

  if (outPath !== undefined) {
    await writeFileJson(outPath, omegaWorkerRecoveryPlanToJson(plan));
  }

  const response = cleanJsonObject({
    action: "workers.recovery-plan",
    ...(outPath !== undefined ? { out: outPath } : {}),
    plan: omegaWorkerRecoveryPlanToJson(plan),
    summary: summarizeOmegaWorkerRecoveryPlan(plan),
    next: workersRecoveryPlanNextCommands(args, outPath)
  });

  if (hasFlag(args, "--json")) {
    io.stdout?.write(`${JSON.stringify(response, null, 2)}\n`);
  } else {
    io.stdout?.write(
      `Worker recovery plan ${plan.planId} (${plan.recoveryStatus}): ` +
      `${plan.byDecision.resume ?? 0} resume, ${plan.byDecision.restart ?? 0} restart, ` +
      `${plan.byDecision.needs_input ?? 0} needs-input, ${plan.byDecision.terminal ?? 0} terminal; ` +
      `${plan.redeliver.length} deliveries to re-deliver.\n`
    );
    if (outPath !== undefined) {
      io.stdout?.write(`Plan: ${outPath}\n`);
    }
    const next = response.next;
    if (isJsonObject(next) && typeof next.applyRecoveryCommand === "string") {
      io.stdout?.write(`Next: ${next.applyRecoveryCommand}\n`);
    }
  }

  return hasFlag(args, "--check") && plan.recoveryStatus === "blocked" ? 1 : 0;
}

async function workersRecoveryPlanRemote(
  args: readonly string[],
  io: WorkersRecoveryCommandIo,
  serverUrlInput: string
): Promise<number> {
  const serverUrl = normalizeServerUrl(serverUrlInput);
  const auth = workersRecoveryServerAuthFromArgs(args, io);
  const sessionId = valueAfter(args, "--session-id") ?? valueAfter(args, "--mailbox-session-id") ?? valueAfter(args, "--session");
  const limit = Math.max(1, Math.floor(numberArg(args, "--limit") ?? numberArg(args, "--session-limit") ?? 100));
  const records = await listRemoteDelegatedWorkArtifactRecords(serverUrl, auth, {
    kind: "interactive_worker_session",
    ...(sessionId !== undefined ? { sessionId } : {}),
    limit
  });
  const sessionRecords = records.filter((record) => isOmegaInteractiveWorkerSession(record.artifact));
  if (sessionRecords.length === 0) {
    throw new Error(`No hosted interactive worker sessions found at ${serverUrl}${sessionId !== undefined ? ` for session ${sessionId}` : ""}; nothing to recover.`);
  }
  const response = await planRemoteWorkerRecovery(serverUrl, auth, cleanJsonObject({
    interactiveSessions: sessionRecords.map((record) => record.artifact),
    ...(valueAfter(args, "--at") !== undefined ? { at: valueAfter(args, "--at")! } : {}),
    ...(valueAfter(args, "--now") !== undefined ? { at: valueAfter(args, "--now")! } : {}),
    ...(numberArg(args, "--stale-after-ms") !== undefined ? { staleAfterMs: numberArg(args, "--stale-after-ms")! } : {}),
    ...(valueAfter(args, "--plan-id") !== undefined ? { planId: valueAfter(args, "--plan-id")! } : {}),
    metadata: cleanJsonObject({
      source: "omega-cli",
      command: "workers recovery-plan",
      transport: "server",
      serverUrl,
      ...(sessionId !== undefined ? { sessionId } : {}),
      interactiveSessionRecordIds: sessionRecords.map((record) => record.id),
      ...(jsonObjectArg(args, "--metadata-json") ?? {})
    })
  }));
  const plan = parseOmegaWorkerRecoveryPlan(readJsonObjectField(response, "recoveryPlan"));
  const outPath = valueAfter(args, "--out") ??
    valueAfter(args, "--plan-out") ??
    valueAfter(args, "--recovery-plan-out");
  if (outPath !== undefined) {
    await writeFileJson(outPath, omegaWorkerRecoveryPlanToJson(plan));
  }
  const responseJson = cleanJsonObject({
    action: "workers.recovery-plan",
    transport: "server",
    serverUrl,
    source: typeof response.source === "string" ? response.source : undefined,
    ...(sessionId !== undefined ? { sessionId } : {}),
    interactiveSessionRecordIds: sessionRecords.map((record) => record.id),
    ...(outPath !== undefined ? { out: outPath } : {}),
    plan: omegaWorkerRecoveryPlanToJson(plan),
    summary: summarizeOmegaWorkerRecoveryPlan(plan),
    next: workersRemoteRecoveryPlanNextCommands(args, serverUrl, outPath)
  });
  if (hasFlag(args, "--json")) {
    io.stdout?.write(`${JSON.stringify(responseJson, null, 2)}\n`);
  } else {
    io.stdout?.write(
      `Hosted worker recovery plan ${plan.planId} (${plan.recoveryStatus}) from ${serverUrl}: ` +
      `${plan.byDecision.resume ?? 0} resume, ${plan.byDecision.restart ?? 0} restart, ` +
      `${plan.byDecision.needs_input ?? 0} needs-input, ${plan.byDecision.terminal ?? 0} terminal; ` +
      `${plan.redeliver.length} deliveries to re-deliver.\n`
    );
    if (outPath !== undefined) {
      io.stdout?.write(`Plan: ${outPath}\n`);
    }
    const next = responseJson.next;
    if (isJsonObject(next) && typeof next.applyRecoveryCommand === "string") {
      io.stdout?.write(`Next: ${next.applyRecoveryCommand}\n`);
    }
  }
  return hasFlag(args, "--check") && plan.recoveryStatus === "blocked" ? 1 : 0;
}

async function workersRecoveryApplyRemote(
  args: readonly string[],
  io: WorkersRecoveryCommandIo,
  serverUrlInput: string
): Promise<number> {
  const serverUrl = normalizeServerUrl(serverUrlInput);
  const auth = workersRecoveryServerAuthFromArgs(args, io);
  const plan = await loadRecoveryPlan(args);
  const response = await applyRemoteWorkerRecovery(serverUrl, auth, cleanJsonObject({
    plan: omegaWorkerRecoveryPlanToJson(plan),
    ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {}),
    ...(valueAfter(args, "--execution-id") !== undefined ? { executionId: valueAfter(args, "--execution-id")! } : {}),
    ...(jsonObjectArg(args, "--metadata-json") !== undefined ? { metadata: jsonObjectArg(args, "--metadata-json") } : {}),
    ...(hasFlag(args, "--save-record") || hasFlag(args, "--save-execution-record") ? { saveRecord: true } : {}),
    ...(valueAfter(args, "--execution-record-id") !== undefined ? { executionRecordId: valueAfter(args, "--execution-record-id")! } : {}),
    ...(valueAfter(args, "--record-id") !== undefined ? { recordId: valueAfter(args, "--record-id")! } : {}),
    ...(valueAfter(args, "--artifact-record-id") !== undefined ? { artifactRecordId: valueAfter(args, "--artifact-record-id")! } : {}),
    recordSource: valueAfter(args, "--record-source") ?? "omega-cli:workers-apply-recovery",
    recordTags: valuesAfter(args, "--record-tag")
  }));
  const execution = readJsonObjectField(response, "execution");
  const outPath = valueAfter(args, "--out");
  if (outPath !== undefined) {
    await writeFileJson(outPath, execution);
  }
  const responseJson = cleanJsonObject({
    action: "workers.apply-recovery",
    transport: "server",
    serverUrl,
    planId: plan.planId,
    recoveryStatus: plan.recoveryStatus,
    ...(outPath !== undefined ? { out: outPath } : {}),
    execution,
    ...(isJsonObject(response.summary) ? { summary: response.summary } : {}),
    ...(isJsonObject(response.executionRecord) ? { executionRecord: response.executionRecord } : {}),
    ...(isJsonObject(response.releaseEvidence) ? { releaseEvidence: response.releaseEvidence } : {}),
    ...(isJsonObject(response.executionRecord) && typeof response.executionRecord.id === "string"
      ? { next: workerRecoveryHostedExecutionRecordNextCommands(response.executionRecord.id, serverUrl) }
      : {})
  });
  if (hasFlag(args, "--json")) {
    io.stdout?.write(`${JSON.stringify(responseJson, null, 2)}\n`);
  } else {
    const counts = isJsonObject(execution.counts) ? execution.counts : {};
    io.stdout?.write(
      `Applied hosted recovery plan ${plan.planId} (${plan.recoveryStatus}) on ${serverUrl}: ` +
      `${String(counts.resumed ?? 0)} resumed, ${String(counts.restarted ?? 0)} restarted; ` +
      `re-delivery ${String(counts.redelivered ?? 0)} new / ${String(counts.alreadyRedelivered ?? 0)} already / ${String(counts.missing ?? 0)} missing.\n`
    );
    if (isJsonObject(response.executionRecord) && typeof response.executionRecord.id === "string") {
      io.stdout?.write(`  recovery execution record: ${response.executionRecord.id}\n`);
    }
    if (outPath !== undefined) {
      io.stdout?.write(`  execution: ${outPath}\n`);
    }
  }
  return plan.recoveryStatus === "blocked" ? 1 : 0;
}

/** Load the plan from a persisted plan file or build it from durable interactive-session snapshots. */
async function loadRecoveryPlan(args: readonly string[]): Promise<OmegaWorkerRecoveryPlan> {
  const planPath = valueAfter(args, "--plan") ??
    valueAfter(args, "--plan-file") ??
    valueAfter(args, "--recovery-plan") ??
    firstExistingJsonPositional(args);
  if (planPath !== undefined) {
    return parseOmegaWorkerRecoveryPlan(await readJsonInput(planPath, "omega workers"));
  }

  const sessionsStorePath = valueAfter(args, "--sessions") ?? valueAfter(args, "--sessions-store");
  if (sessionsStorePath === undefined) {
    throw new Error("workers apply-recovery requires --plan <file> or --sessions <delegated-work store> to source the recovery plan.");
  }
  const records = await withDelegatedWorkArtifactStore(sessionsStorePath, (store) => store.list({ kind: "interactive_worker_session" }));
  const interactiveSessions: OmegaInteractiveWorkerSession[] = [];
  for (const record of records) {
    if (isOmegaInteractiveWorkerSession(record.artifact)) {
      interactiveSessions.push(record.artifact);
    }
  }
  if (interactiveSessions.length === 0) {
    throw new Error(`No interactive worker sessions found in ${sessionsStorePath}; nothing to recover.`);
  }
  return createOmegaWorkerRecoveryPlanFromSessions(interactiveSessions, cleanJsonObject({
    at: valueAfter(args, "--at") ?? valueAfter(args, "--now"),
    staleAfterMs: numberArg(args, "--stale-after-ms"),
    planId: valueAfter(args, "--plan-id"),
    metadata: jsonObjectArg(args, "--metadata-json")
  }) as Parameters<typeof createOmegaWorkerRecoveryPlanFromSessions>[1]);
}

function workersRecoveryPlanNextCommands(args: readonly string[], outPath: string | undefined): JsonObject {
  const sessionsStorePath = valueAfter(args, "--sessions") ?? valueAfter(args, "--sessions-store");
  const mailboxStorePath = valueAfter(args, "--mailbox-store") ??
    valueAfter(args, "--mailbox") ??
    valueAfter(args, "--agent-mailbox-store") ??
    (sessionsStorePath !== undefined ? path.join(path.dirname(path.resolve(sessionsStorePath)), "agent-mailboxes.json") : undefined);
  const sessionStorePath = valueAfter(args, "--session-store") ??
    valueAfter(args, "--recovery-store") ??
    valueAfter(args, "--transition-store") ??
    (sessionsStorePath !== undefined ? path.join(path.dirname(path.resolve(sessionsStorePath)), "worker-recovery-sessions.json") : undefined);
  const planSourceArgs = outPath !== undefined
    ? `--plan ${shellQuote(outPath)}`
    : sessionsStorePath !== undefined
      ? `--sessions ${shellQuote(sessionsStorePath)}`
      : undefined;
  const executionOutPath = valueAfter(args, "--execution-out") ??
    valueAfter(args, "--recovery-execution-out") ??
    (outPath !== undefined
      ? path.join(path.dirname(path.resolve(outPath)), "worker-recovery-execution.json")
      : sessionsStorePath !== undefined
        ? path.join(path.dirname(path.resolve(sessionsStorePath)), "worker-recovery-execution.json")
        : undefined);
  const recordStorePath = valueAfter(args, "--record-store") ??
    valueAfter(args, "--delegated-work-store") ??
    sessionsStorePath;
  const executionOutArgs = executionOutPath !== undefined ? ` --out ${shellQuote(executionOutPath)}` : "";
  const saveRecordArgs = recordStorePath !== undefined ? ` --save-record --record-store ${shellQuote(recordStorePath)}` : "";
  const applyRecoveryCommand = planSourceArgs !== undefined && mailboxStorePath !== undefined && sessionStorePath !== undefined
    ? `omega workers apply-recovery ${planSourceArgs} --mailbox-store ${shellQuote(mailboxStorePath)} --session-store ${shellQuote(sessionStorePath)}${executionOutArgs}${saveRecordArgs} --json`
    : undefined;
  return cleanJsonObject({
    ...(outPath !== undefined ? { recoveryPlanPath: outPath } : {}),
    ...(executionOutPath !== undefined ? { workerRecoveryExecutionPath: executionOutPath } : {}),
    ...(recordStorePath !== undefined ? { recordStorePath } : {}),
    ...(applyRecoveryCommand !== undefined ? { applyRecoveryCommand } : {})
  });
}

function workersRemoteRecoveryPlanNextCommands(
  args: readonly string[],
  serverUrl: string,
  outPath: string | undefined
): JsonObject {
  const executionOutPath = valueAfter(args, "--execution-out") ??
    valueAfter(args, "--recovery-execution-out") ??
    (outPath !== undefined ? path.join(path.dirname(path.resolve(outPath)), "worker-recovery-execution.json") : undefined);
  const executionOutArgs = executionOutPath !== undefined ? ` --out ${shellQuote(executionOutPath)}` : "";
  const saveRecordArgs = hasFlag(args, "--save-record") || hasFlag(args, "--save-execution-record")
    ? " --save-record"
    : "";
  const recordId = valueAfter(args, "--execution-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--artifact-record-id");
  const recordIdArgs = recordId !== undefined ? ` --record-id ${shellQuote(recordId)}` : "";
  const recordSourceArgs = valueAfter(args, "--record-source") !== undefined ? ` --record-source ${shellQuote(valueAfter(args, "--record-source")!)}` : "";
  const recordTagArgs = valuesAfter(args, "--record-tag").map((tag) => ` --record-tag ${shellQuote(tag)}`).join("");
  const applyRecoveryCommand = outPath !== undefined
    ? `omega workers apply-recovery ${workersRecoveryServerCommandArgs(args, serverUrl)} --plan ${shellQuote(outPath)}${executionOutArgs}${saveRecordArgs}${recordIdArgs}${recordSourceArgs}${recordTagArgs} --json`
    : undefined;
  return cleanJsonObject({
    ...(outPath !== undefined ? { recoveryPlanPath: outPath } : {}),
    ...(executionOutPath !== undefined ? { workerRecoveryExecutionPath: executionOutPath } : {}),
    serverUrl,
    ...(applyRecoveryCommand !== undefined ? { applyRecoveryCommand } : {})
  });
}

function writeWorkersRecoveryResponse(
  plan: OmegaWorkerRecoveryPlan,
  execution: OmegaWorkerRecoveryExecution,
  args: readonly string[],
  io: WorkersRecoveryCommandIo,
  executionRecord?: OmegaDelegatedWorkArtifactRecord
): void {
  const releaseEvidence = executionRecord !== undefined
    ? agentReleaseDelegatedWorkArtifactRecordToEvidence(executionRecord)
    : undefined;
  const next = executionRecord !== undefined
    ? workerRecoveryExecutionRecordNextCommands(executionRecord.id, workerRecoveryExecutionRecordStorePath(args))
    : undefined;
  if (hasFlag(args, "--json")) {
    io.stdout?.write(`${JSON.stringify({
      action: "workers.apply-recovery",
      planId: plan.planId,
      recoveryStatus: plan.recoveryStatus,
      ...(valueAfter(args, "--out") !== undefined ? { out: valueAfter(args, "--out") } : {}),
      execution: omegaWorkerRecoveryExecutionToJson(execution),
      summary: summarizeOmegaWorkerRecoveryExecution(execution),
      ...(executionRecord !== undefined ? { executionRecord: omegaDelegatedWorkArtifactRecordToJson(executionRecord) } : {}),
      ...(releaseEvidence !== undefined ? { releaseEvidence } : {}),
      ...(next !== undefined ? { next } : {})
    }, null, 2)}\n`);
    return;
  }
  const c = execution.counts;
  io.stdout?.write(
    `Applied recovery plan ${plan.planId} (${plan.recoveryStatus}): ` +
    `${c.resumed} resumed, ${c.restarted} restarted, ${c.needsInput} needs-input, ${c.terminal} terminal; ` +
    `re-delivery ${c.redelivered} new / ${c.alreadyRedelivered} already / ${c.missing} missing; ` +
    `${c.transitionsApplied} transitions applied.\n`
  );
  for (const redelivery of execution.redeliveries) {
    io.stdout?.write(`  delivery ${redelivery.deliveryId}: ${redelivery.outcome}${redelivery.redeliveryId !== undefined ? ` -> ${redelivery.redeliveryId}` : ""}\n`);
  }
  for (const outcome of execution.sessionOutcomes) {
    io.stdout?.write(`  session ${outcome.sessionId}: ${outcome.decision}${outcome.applied ? " (applied)" : " (already applied)"}\n`);
  }
  if (executionRecord !== undefined) {
    io.stdout?.write(`  recovery execution record: ${executionRecord.id}\n`);
    if (next !== undefined && typeof next.releaseGateCommand === "string") {
      io.stdout?.write(`  release gate: ${next.releaseGateCommand}\n`);
    }
  }
  const outPath = valueAfter(args, "--out");
  if (outPath !== undefined) {
    io.stdout?.write(`  execution: ${outPath}\n`);
  }
}

async function maybeSaveWorkerRecoveryExecutionRecord(
  args: readonly string[],
  execution: OmegaWorkerRecoveryExecution
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  const recordId = valueAfter(args, "--execution-record-id") ??
    valueAfter(args, "--record-id") ??
    valueAfter(args, "--artifact-record-id");
  const shouldSave = hasFlag(args, "--save-record") ||
    hasFlag(args, "--save-execution-record") ||
    recordId !== undefined;
  if (!shouldSave) {
    return undefined;
  }
  const recordStorePath = workerRecoveryExecutionRecordStorePath(args);
  return withDelegatedWorkArtifactStore(recordStorePath, (store) => store.save({
    ...(recordId !== undefined ? { id: recordId } : {}),
    artifact: execution,
    source: valueAfter(args, "--record-source") ?? "omega-cli:workers-apply-recovery",
    tags: [
      "worker-recovery",
      "recovery-execution",
      execution.planId,
      ...valuesAfter(args, "--record-tag")
    ],
    metadata: cleanJsonObject({
      source: "omega-cli",
      command: "workers apply-recovery",
      planId: execution.planId,
      executionId: execution.executionId
    })
  }));
}

function workerRecoveryExecutionRecordStorePath(args: readonly string[]): string {
  return valueAfter(args, "--record-store") ??
    valueAfter(args, "--execution-record-store") ??
    valueAfter(args, "--delegated-work-store") ??
    valueAfter(args, "--artifact-store") ??
    valueAfter(args, "--sessions") ??
    valueAfter(args, "--sessions-store") ??
    path.join(process.cwd(), ".omega", "delegated-work.json");
}

function workerRecoveryExecutionRecordNextCommands(recordId: string, recordStorePath: string): JsonObject {
  return cleanJsonObject({
    releaseGateCommand: `omega release create --spec omega.agent.json --delegated-work-record-id ${shellQuote(recordId)} --delegated-work-store ${shellQuote(recordStorePath)} --require-delegated-work-ready --json`
  });
}

function workerRecoveryHostedExecutionRecordNextCommands(recordId: string, serverUrl: string): JsonObject {
  return cleanJsonObject({
    releaseGateCommand: `omega release create --spec omega.agent.json --delegated-work-record-id ${shellQuote(recordId)} --delegated-work-server ${shellQuote(serverUrl)} --require-delegated-work-ready --json`
  });
}

function printWorkersRecoveryHelp(io: WorkersRecoveryCommandIo): void {
  io.stdout?.write(`Usage:
  omega workers recovery-plan (--sessions .omega/delegated-work.json | --plan plan.json) [--at <iso>|--now <iso>] [--stale-after-ms N] [--plan-id id] [--mailbox-store .omega/agent-mailboxes.json] [--session-store .omega/worker-recovery-sessions.json] [--out plan.json] [--check] [--json]
  omega workers apply-recovery (--plan plan.json | --sessions .omega/delegated-work.json) --mailbox-store .omega/agent-mailboxes.json --session-store .omega/worker-recovery-sessions.json [--now 2026-06-02T01:00:00.000Z] [--out execution.json] [--save-record --record-store .omega/delegated-work.json] [--json]
  omega workers recovery-plan --server http://127.0.0.1:8787 [--session-id mailbox-session] [--limit 100] [--at <iso>|--now <iso>] [--stale-after-ms N] [--plan-id id] [--out plan.json] [--check] [--json]
  omega workers apply-recovery --server http://127.0.0.1:8787 --plan plan.json [--out execution.json] [--save-record --record-id id] [--json]

recovery-plan builds or inspects an omega-worker-recovery-plan/v0 without mutating mailbox state. It
can write the plan and returns the exact apply-recovery command when mailbox/session stores are known.
With --server, recovery-plan reads hosted interactive-worker-session evidence from delegated-work
records, posts it to the hosted recovery planner, and can write the exact plan for hosted apply.
--at (alias --now) sets the planning instant, --stale-after-ms the idle time after which an active
or ready session is presumed orphaned and restarted (300000 ms by default for a plan built from
--sessions), and --plan-id the plan's id. They shape a plan built from --sessions or by the hosted
planner; a --plan file is read as-is.

apply-recovery executes an omega-worker-recovery-plan/v0 against durable stores: it re-delivers the
orphaned in-flight work of restarted sessions EXACTLY once (idempotent under re-apply), records each
session's recovery decision through a durable transition ledger, and prints the
omega-worker-recovery-execution/v0 receipt (counts + per-item outcomes). Exit 0 on a clean
ready/degraded recovery; exit 1 when the plan is blocked (nothing recoverable). --save-record
stores the execution receipt as delegated-work evidence and returns release-compatible evidence.
With --server, apply-recovery posts the exact persisted plan to hosted mailbox/recovery stores and can
save the execution receipt as hosted delegated-work release evidence.
`);
}

async function writeFileJson(filePath: string, value: JsonObject): Promise<void> {
  await mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function firstExistingJsonPositional(args: readonly string[]): string | undefined {
  const first = firstPositional(args, WORKERS_RECOVERY_VALUE_FLAGS);
  return first !== undefined && first.endsWith(".json") ? first : undefined;
}

const WORKERS_RECOVERY_VALUE_FLAGS = [
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--session-id",
  "--mailbox-session-id",
  "--session",
  "--limit",
  "--session-limit",
  "--plan",
  "--plan-file",
  "--recovery-plan",
  "--sessions",
  "--sessions-store",
  "--mailbox-store",
  "--mailbox",
  "--agent-mailbox-store",
  "--session-store",
  "--recovery-store",
  "--transition-store",
  "--now",
  "--at",
  "--stale-after-ms",
  "--plan-id",
  "--execution-id",
  "--execution-record-id",
  "--record-id",
  "--artifact-record-id",
  "--record-store",
  "--execution-record-store",
  "--delegated-work-store",
  "--artifact-store",
  "--record-source",
  "--record-tag",
  "--metadata-json",
  "--plan-out",
  "--recovery-plan-out",
  "--out"
] as const;

function firstPositional(args: readonly string[], valueFlags: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (valueFlags.includes(value)) {
      index += 1;
      continue;
    }
    if (!value.startsWith("-")) {
      return value;
    }
  }
  return undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) {
    return undefined;
  }
  const value = args[index + 1];
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== flag) {
      continue;
    }
    const value = args[index + 1];
    if (value !== undefined && !value.startsWith("--")) {
      values.push(value);
    }
  }
  return values;
}

function numberArg(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function workersRecoveryServerUrlFromArgs(args: readonly string[]): string | undefined {
  const value = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  return value !== undefined ? normalizeServerUrl(value) : undefined;
}

function workersRecoveryServerCommandArgs(args: readonly string[], serverUrl: string): string {
  const apiKeyEnv = valueAfter(args, "--server-api-key-env");
  return `--server ${shellQuote(serverUrl)}${apiKeyEnv !== undefined ? ` --server-api-key-env ${shellQuote(apiKeyEnv)}` : ""}`;
}

function workersRecoveryServerAuthFromArgs(args: readonly string[], io: WorkersRecoveryCommandIo): OmegaCliServerAuth {
  const envName = valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = (io.env ?? process.env)[envName]?.trim();
  if (!apiKey) {
    throw new Error(`Environment variable ${environmentVariableNameForMessage(envName)} is required by --server-api-key-env.`);
  }
  return { enabled: true, headers: { authorization: `Bearer ${apiKey}` } };
}

function normalizeServerUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function jsonObjectArg(args: readonly string[], flag: string): JsonObject | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(value) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error(`${flag} must be a JSON object.`);
  }
  return parsed;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value, (_key, item) => (item === undefined ? undefined : item))) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage } from "./environment-variable-name.js";

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
