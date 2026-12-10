import {
  FileAgentMailboxStore,
  agentMailboxDeliveryToJson,
  agentMailboxSnapshotToJson,
  createOmegaInteractiveWorkerResponderPolicyOptimizationProfile,
  createOmegaInteractiveWorkerSessionFromMailboxSnapshot,
  evaluateOmegaInteractiveWorkerSession,
  isOmegaInteractiveWorkerSession,
  isOmegaInteractiveWorkerSessionEval,
  omegaDelegatedWorkArtifactRecordToJson,
  summarizeAgentMailboxDelivery,
  type AgentMailboxDelivery,
  type AgentMailboxSession,
  type AgentMailboxSnapshot,
  type CreateAgentMailboxDeliveryInput,
  type JsonObject,
  type OmegaInteractiveWorkerSession,
  type OmegaDelegatedWorkArtifactRecord
} from "@omega/core";
import {
  agentMailboxContentFromArgs,
  agentMailboxReference,
  agentMailboxSessionIdFromArgs,
  agentMessageConfidentialityFromCli,
  agentMessageIntentFromCli,
  agentMessagePriorityFromCli,
  printAgentMailboxDelivery
} from "./agent-mailbox-command.js";
import {
  delegatedWorkInteractiveTurnDefaultIntent,
  delegatedWorkInteractiveTurnKindFromCli
} from "./delegated-work-mailbox-events.js";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";

interface DelegatedWorkInteractiveSessionServerAuth {
  readonly enabled: boolean;
  readonly headers: Record<string, string>;
}

export interface DelegatedWorkInteractiveSessionCommandDeps {
  readonly interactiveSessionValueFlags: readonly string[];
  readonly interactiveSessionEvalValueFlags: readonly string[];
  readonly interactiveSessionOptimizeValueFlags: readonly string[];
  readonly interactiveSessionSendValueFlags: readonly string[];
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly valuesAfter: (args: string[], flag: string) => string[];
  readonly firstPositionalArg: (args: string[], valueFlags?: readonly string[]) => string | undefined;
  readonly positionalArgs: (args: string[], valueFlags?: readonly string[]) => string[];
  readonly optionalInt: (args: string[], flag: string) => number | undefined;
  readonly optionalFloat: (args: string[], flag: string) => number | undefined;
  readonly hasFlag: (args: string[], flag: string) => boolean;
  readonly jsonObjectArg: (args: string[], flag: string) => JsonObject | undefined;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly writeJson: (value: unknown) => void;
  readonly delegatedWorkStorePath: (args: string[]) => string;
  readonly delegatedWorkMailboxStorePath: (args: string[]) => string;
  readonly normalizeServerUrl: (input: string) => string;
  readonly serverAuthFromArgs: (args: string[]) => DelegatedWorkInteractiveSessionServerAuth;
  readonly getRemoteAgentMailboxSnapshot: (
    serverUrl: string,
    auth: DelegatedWorkInteractiveSessionServerAuth,
    sessionId: string
  ) => Promise<AgentMailboxSnapshot>;
  readonly getRemoteAgentMailboxSession: (
    serverUrl: string,
    auth: DelegatedWorkInteractiveSessionServerAuth,
    sessionId: string
  ) => Promise<AgentMailboxSession>;
  readonly appendRemoteAgentMailboxDelivery: (
    serverUrl: string,
    auth: DelegatedWorkInteractiveSessionServerAuth,
    sessionId: string,
    input: JsonObject
  ) => Promise<AgentMailboxDelivery>;
  readonly getRemoteDelegatedWorkArtifactRecord: (
    serverUrl: string,
    auth: DelegatedWorkInteractiveSessionServerAuth,
    recordId: string
  ) => Promise<OmegaDelegatedWorkArtifactRecord | undefined>;
  readonly listRemoteDelegatedWorkArtifactRecords: (
    serverUrl: string,
    auth: DelegatedWorkInteractiveSessionServerAuth,
    filter?: JsonObject
  ) => Promise<OmegaDelegatedWorkArtifactRecord[]>;
  readonly saveRemoteDelegatedWorkArtifactRecord: (
    serverUrl: string,
    auth: DelegatedWorkInteractiveSessionServerAuth,
    input: JsonObject
  ) => Promise<OmegaDelegatedWorkArtifactRecord>;
  readonly printDelegatedWorkRecord: (input: {
    readonly storePath: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
  readonly printDelegatedWorkRemoteRecord: (input: {
    readonly serverUrl: string;
    readonly record: OmegaDelegatedWorkArtifactRecord;
    readonly json: boolean;
  }) => void;
}

export async function delegatedWorkInteractiveWorkerSessionSaveCommand(
  args: string[],
  deps: DelegatedWorkInteractiveSessionCommandDeps
): Promise<number> {
  const remoteServerUrl = deps.valueAfter(args, "--server") ?? deps.valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkInteractiveWorkerSessionSaveRemote(args, remoteServerUrl, deps);
  }
  const mailboxStorePath = deps.delegatedWorkMailboxStorePath(args);
  const storePath = deps.delegatedWorkStorePath(args);
  const sessionId = agentMailboxSessionIdFromArgs(args, deps.interactiveSessionValueFlags);
  const snapshot = await new FileAgentMailboxStore(mailboxStorePath).snapshot(sessionId);
  const session = delegatedWorkInteractiveWorkerSessionFromSnapshot(args, snapshot, deps, false);
  const record = await withDelegatedWorkArtifactStore(storePath, (store) => store.save({
    ...(deps.valueAfter(args, "--record-id") !== undefined ? { id: deps.valueAfter(args, "--record-id")! } : {}),
    artifact: session,
    source: deps.valueAfter(args, "--source") ?? "omega-cli:delegated-work-interactive-session-save",
    tags: deps.uniqueCliStrings(["interactive-worker-session", "worker-session", sessionId, ...deps.valuesAfter(args, "--tag")]),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-interactive-session-save",
      mailboxSessionId: sessionId
    }
  }));
  if (deps.hasFlag(args, "--json")) {
    deps.writeJson({
      mailboxStorePath,
      storePath,
      snapshot: agentMailboxSnapshotToJson(snapshot),
      record: omegaDelegatedWorkArtifactRecordToJson(record)
    });
  } else {
    deps.printDelegatedWorkRecord({ storePath, record, json: false });
  }
  return deps.hasFlag(args, "--check") && (session.status === "blocked" || session.status === "failed") ? 1 : 0;
}

async function delegatedWorkInteractiveWorkerSessionSaveRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkInteractiveSessionCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const auth = deps.serverAuthFromArgs(args);
  const sessionId = agentMailboxSessionIdFromArgs(args, deps.interactiveSessionValueFlags);
  const snapshot = await deps.getRemoteAgentMailboxSnapshot(serverUrl, auth, sessionId);
  const session = delegatedWorkInteractiveWorkerSessionFromSnapshot(args, snapshot, deps, true);
  const record = await deps.saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth, deps.cleanCliJson({
    ...(deps.valueAfter(args, "--record-id") !== undefined ? { id: deps.valueAfter(args, "--record-id")! } : {}),
    artifact: session,
    source: deps.valueAfter(args, "--source") ?? "omega-cli:delegated-work-interactive-session-save",
    tags: deps.uniqueCliStrings(["interactive-worker-session", "worker-session", sessionId, "server", ...deps.valuesAfter(args, "--tag")]),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-interactive-session-save",
      transport: "server",
      mailboxSessionId: sessionId
    }
  }));
  if (deps.hasFlag(args, "--json")) {
    deps.writeJson({
      serverUrl,
      snapshot: agentMailboxSnapshotToJson(snapshot),
      record: omegaDelegatedWorkArtifactRecordToJson(record)
    });
  } else {
    deps.printDelegatedWorkRemoteRecord({ serverUrl, record, json: false });
  }
  return deps.hasFlag(args, "--check") && (session.status === "blocked" || session.status === "failed") ? 1 : 0;
}

function delegatedWorkInteractiveWorkerSessionFromSnapshot(
  args: string[],
  snapshot: AgentMailboxSnapshot,
  deps: DelegatedWorkInteractiveSessionCommandDeps,
  remote: boolean
): ReturnType<typeof createOmegaInteractiveWorkerSessionFromMailboxSnapshot> {
  const sessionId = snapshot.session.id;
  const supervisorId = deps.valueAfter(args, "--supervisor") ??
    deps.valueAfter(args, "--supervisor-id") ??
    deps.valueAfter(args, "--main") ??
    deps.valueAfter(args, "--main-id");
  const workerIds = deps.uniqueCliStrings([...deps.valuesAfter(args, "--worker"), ...deps.valuesAfter(args, "--worker-id")]);
  const reviewerIds = deps.uniqueCliStrings([...deps.valuesAfter(args, "--reviewer"), ...deps.valuesAfter(args, "--reviewer-id")]);
  return createOmegaInteractiveWorkerSessionFromMailboxSnapshot(snapshot, deps.cleanCliJson({
    ...(deps.valueAfter(args, "--receipt-id") !== undefined ? { receiptId: deps.valueAfter(args, "--receipt-id")! } : {}),
    ...(deps.valueAfter(args, "--created-at") !== undefined ? { createdAt: deps.valueAfter(args, "--created-at")! } : {}),
    ...(deps.valueAfter(args, "--captured-at") !== undefined ? { capturedAt: deps.valueAfter(args, "--captured-at")! } : {}),
    ...(supervisorId !== undefined ? { supervisor: agentMailboxReference(supervisorId, deps.valueAfter(args, "--supervisor-kind") ?? "agent") } : {}),
    ...(workerIds.length > 0 ? { workers: workerIds.map((workerId) => agentMailboxReference(workerId, deps.valueAfter(args, "--worker-kind") ?? "subagent")) } : {}),
    ...(reviewerIds.length > 0 ? { reviewers: reviewerIds.map((reviewerId) => agentMailboxReference(reviewerId, deps.valueAfter(args, "--reviewer-kind") ?? "agent")) } : {}),
    ...(deps.valueAfter(args, "--plan-id") !== undefined ? { planId: deps.valueAfter(args, "--plan-id")! } : {}),
    ...(deps.valueAfter(args, "--work-item-id") !== undefined ? { workItemId: deps.valueAfter(args, "--work-item-id")! } : {}),
    evidenceRefs: deps.valuesAfter(args, "--evidence-ref"),
    artifactRefs: deps.valuesAfter(args, "--artifact-ref"),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-interactive-session-save",
      ...(remote ? { transport: "server" } : {}),
      mailboxSessionId: sessionId,
      ...(deps.jsonObjectArg(args, "--metadata-json") ?? {})
    }
  }) as Parameters<typeof createOmegaInteractiveWorkerSessionFromMailboxSnapshot>[1]);
}

export async function delegatedWorkInteractiveWorkerSessionEvalCommand(
  args: string[],
  deps: DelegatedWorkInteractiveSessionCommandDeps
): Promise<number> {
  const remoteServerUrl = deps.valueAfter(args, "--server") ?? deps.valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkInteractiveWorkerSessionEvalRemote(args, remoteServerUrl, deps);
  }
  const storePath = deps.delegatedWorkStorePath(args);
  const recordId = delegatedWorkInteractiveSessionRecordId(args, deps);
  const record = await withDelegatedWorkArtifactStore(storePath, (store) => store.get(recordId));
  if (record === undefined) {
    throw new Error(`Delegated-work interactive worker-session record not found: ${recordId}`);
  }
  const session = delegatedWorkInteractiveSessionArtifact(record);
  const evaluation = delegatedWorkInteractiveSessionEvaluation(args, record, deps, false);
  const evalRecord = await withDelegatedWorkArtifactStore(storePath, (store) => store.save({
    ...((deps.valueAfter(args, "--eval-record-id") ?? deps.valueAfter(args, "--evaluation-record-id")) !== undefined
      ? { id: (deps.valueAfter(args, "--eval-record-id") ?? deps.valueAfter(args, "--evaluation-record-id"))! }
      : {}),
    artifact: evaluation,
    source: deps.valueAfter(args, "--source") ?? "omega-cli:delegated-work-interactive-session-eval",
    tags: deps.uniqueCliStrings(["interactive-worker-session-eval", "worker-session-eval", session.sessionId, ...deps.valuesAfter(args, "--tag")]),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-interactive-session-eval",
      interactiveSessionRecordId: record.id,
      interactiveSessionReceiptId: session.receiptId
    }
  }));
  deps.printDelegatedWorkRecord({ storePath, record: evalRecord, json: deps.hasFlag(args, "--json") });
  return deps.hasFlag(args, "--check") && evaluation.status === "failed" ? 1 : 0;
}

async function delegatedWorkInteractiveWorkerSessionEvalRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkInteractiveSessionCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const auth = deps.serverAuthFromArgs(args);
  const recordId = delegatedWorkInteractiveSessionRecordId(args, deps);
  const record = await deps.getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, recordId);
  if (record === undefined) {
    throw new Error(`Hosted delegated-work interactive worker-session record not found: ${recordId}`);
  }
  const session = delegatedWorkInteractiveSessionArtifact(record);
  const evaluation = delegatedWorkInteractiveSessionEvaluation(args, record, deps, true);
  const evalRecord = await deps.saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth, deps.cleanCliJson({
    ...((deps.valueAfter(args, "--eval-record-id") ?? deps.valueAfter(args, "--evaluation-record-id")) !== undefined
      ? { id: (deps.valueAfter(args, "--eval-record-id") ?? deps.valueAfter(args, "--evaluation-record-id"))! }
      : {}),
    artifact: evaluation,
    source: deps.valueAfter(args, "--source") ?? "omega-cli:delegated-work-interactive-session-eval",
    tags: deps.uniqueCliStrings(["interactive-worker-session-eval", "worker-session-eval", session.sessionId, "server", ...deps.valuesAfter(args, "--tag")]),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-interactive-session-eval",
      transport: "server",
      interactiveSessionRecordId: record.id,
      interactiveSessionReceiptId: session.receiptId
    }
  }));
  deps.printDelegatedWorkRemoteRecord({ serverUrl, record: evalRecord, json: deps.hasFlag(args, "--json") });
  return deps.hasFlag(args, "--check") && evaluation.status === "failed" ? 1 : 0;
}

function delegatedWorkInteractiveSessionRecordId(
  args: string[],
  deps: DelegatedWorkInteractiveSessionCommandDeps
): string {
  const recordId = deps.valueAfter(args, "--interactive-session-record-id") ??
    deps.valueAfter(args, "--session-record-id") ??
    deps.valueAfter(args, "--record-id") ??
    deps.valueAfter(args, "--id") ??
    deps.firstPositionalArg(args, deps.interactiveSessionEvalValueFlags);
  if (recordId === undefined) {
    throw new Error("Usage: omega delegated-work interactive-session-eval <interactiveSessionRecordId> [--store .omega/delegated-work.json|--server http://127.0.0.1:8787] [--minimum-score 0.9] [--check] [--json]");
  }
  return recordId;
}

function delegatedWorkInteractiveSessionEvaluation(
  args: string[],
  record: OmegaDelegatedWorkArtifactRecord,
  deps: DelegatedWorkInteractiveSessionCommandDeps,
  remote: boolean
): ReturnType<typeof evaluateOmegaInteractiveWorkerSession> {
  const session = delegatedWorkInteractiveSessionArtifact(record);
  const minimumScore = deps.optionalFloat(args, "--minimum-score") ?? deps.optionalFloat(args, "--min-score");
  const recordRef = `omega://delegated-work-artifact-records/${record.id}`;
  return evaluateOmegaInteractiveWorkerSession(session, deps.cleanCliJson({
    ...(deps.valueAfter(args, "--eval-id") !== undefined ? { evalId: deps.valueAfter(args, "--eval-id")! } : {}),
    ...(deps.valueAfter(args, "--evaluated-at") !== undefined ? { evaluatedAt: deps.valueAfter(args, "--evaluated-at")! } : {}),
    interactiveSessionRecordId: record.id,
    interactiveSessionRecordRef: recordRef,
    ...(minimumScore !== undefined ? { minimumScore } : {}),
    evidenceRefs: deps.valuesAfter(args, "--evidence-ref"),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-interactive-session-eval",
      ...(remote ? { transport: "server" } : {}),
      interactiveSessionRecordId: record.id
    }
  }) as Parameters<typeof evaluateOmegaInteractiveWorkerSession>[1]);
}

function delegatedWorkInteractiveSessionArtifact(record: OmegaDelegatedWorkArtifactRecord): OmegaInteractiveWorkerSession {
  if (!isOmegaInteractiveWorkerSession(record.artifact)) {
    throw new Error(`Delegated-work record is ${record.kind}, expected interactive_worker_session: ${record.id}`);
  }
  return record.artifact;
}

export async function delegatedWorkInteractiveWorkerResponderPolicyOptimizeCommand(
  args: string[],
  deps: DelegatedWorkInteractiveSessionCommandDeps
): Promise<number> {
  const remoteServerUrl = deps.valueAfter(args, "--server") ?? deps.valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkInteractiveWorkerResponderPolicyOptimizeRemote(args, remoteServerUrl, deps);
  }
  const storePath = deps.delegatedWorkStorePath(args);
  const { profile, profileRecord } = await withDelegatedWorkArtifactStore(storePath, async (store) => {
    const records = await delegatedWorkInteractiveWorkerResponderPolicyEvalRecords(args, deps, async (recordId) => {
      const record = await store.get(recordId);
      if (record === undefined) {
        throw new Error(`Interactive worker-session eval record not found: ${recordId}`);
      }
      return record;
    }, (filter) => store.list(filter));
    const profile = delegatedWorkInteractiveWorkerResponderPolicyProfile(args, records, deps, false);
    const profileRecord = await store.save({
      artifact: profile,
      ...(deps.valueAfter(args, "--profile-record-id") !== undefined ? { id: deps.valueAfter(args, "--profile-record-id")! } : {}),
      source: deps.valueAfter(args, "--source") ?? "omega-cli:delegated-work-interactive-session-optimize",
      tags: deps.uniqueCliStrings([
        "interactive-session-optimize",
        "responder-policy-optimization",
        "worker-session",
        ...deps.valuesAfter(args, "--tag")
      ]),
      metadata: {
        evalRecordIds: records.map((record) => record.id),
        source: "omega-cli",
        surface: "delegated-work-interactive-session-optimize"
      }
    });
    return { profile, profileRecord };
  });
  deps.printDelegatedWorkRecord({ storePath, record: profileRecord, json: deps.hasFlag(args, "--json") });
  return deps.hasFlag(args, "--check") && profile.status === "blocked" ? 1 : 0;
}

async function delegatedWorkInteractiveWorkerResponderPolicyOptimizeRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkInteractiveSessionCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const auth = deps.serverAuthFromArgs(args);
  const records = await delegatedWorkInteractiveWorkerResponderPolicyEvalRecords(args, deps, async (recordId) => {
    const record = await deps.getRemoteDelegatedWorkArtifactRecord(serverUrl, auth, recordId);
    if (record === undefined) {
      throw new Error(`Hosted interactive worker-session eval record not found: ${recordId}`);
    }
    return record;
  }, (filter) => deps.listRemoteDelegatedWorkArtifactRecords(serverUrl, auth, filter));
  const profile = delegatedWorkInteractiveWorkerResponderPolicyProfile(args, records, deps, true);
  const profileRecord = await deps.saveRemoteDelegatedWorkArtifactRecord(serverUrl, auth, deps.cleanCliJson({
    artifact: profile,
    ...(deps.valueAfter(args, "--profile-record-id") !== undefined ? { id: deps.valueAfter(args, "--profile-record-id")! } : {}),
    source: deps.valueAfter(args, "--source") ?? "omega-cli:delegated-work-interactive-session-optimize",
    tags: deps.uniqueCliStrings([
      "interactive-session-optimize",
      "responder-policy-optimization",
      "worker-session",
      "server",
      ...deps.valuesAfter(args, "--tag")
    ]),
    metadata: {
      evalRecordIds: records.map((record) => record.id),
      source: "omega-cli",
      surface: "delegated-work-interactive-session-optimize",
      transport: "server"
    }
  }));
  deps.printDelegatedWorkRemoteRecord({ serverUrl, record: profileRecord, json: deps.hasFlag(args, "--json") });
  return deps.hasFlag(args, "--check") && profile.status === "blocked" ? 1 : 0;
}

async function delegatedWorkInteractiveWorkerResponderPolicyEvalRecords(
  args: string[],
  deps: DelegatedWorkInteractiveSessionCommandDeps,
  getRecord: (recordId: string) => Promise<OmegaDelegatedWorkArtifactRecord>,
  listRecords: (filter: JsonObject) => Promise<OmegaDelegatedWorkArtifactRecord[]>
): Promise<OmegaDelegatedWorkArtifactRecord[]> {
  const evalRecordIds = deps.uniqueCliStrings([
    ...deps.valuesAfter(args, "--eval-record-id"),
    ...deps.valuesAfter(args, "--interactive-session-eval-record-id"),
    ...deps.positionalArgs(args, deps.interactiveSessionOptimizeValueFlags)
  ]);
  return evalRecordIds.length > 0
    ? Promise.all(evalRecordIds.map(getRecord))
    : listRecords(deps.cleanCliJson({
        kind: "interactive_worker_session_eval",
        ...(deps.valueAfter(args, "--plan-id") !== undefined ? { planId: deps.valueAfter(args, "--plan-id")! } : {}),
        ...(deps.valueAfter(args, "--session-id") !== undefined ? { sessionId: deps.valueAfter(args, "--session-id")! } : {}),
        ...(deps.valueAfter(args, "--status") !== undefined ? { status: deps.valueAfter(args, "--status")! } : {}),
        tags: deps.valuesAfter(args, "--source-tag"),
        ...(deps.optionalInt(args, "--limit") !== undefined ? { limit: deps.optionalInt(args, "--limit")! } : {})
      }));
}

function delegatedWorkInteractiveWorkerResponderPolicyProfile(
  args: string[],
  records: readonly OmegaDelegatedWorkArtifactRecord[],
  deps: DelegatedWorkInteractiveSessionCommandDeps,
  remote: boolean
): ReturnType<typeof createOmegaInteractiveWorkerResponderPolicyOptimizationProfile> {
  const evals = records.map((record) => {
    if (!isOmegaInteractiveWorkerSessionEval(record.artifact)) {
      throw new Error(`Delegated-work record is ${record.kind}, expected interactive_worker_session_eval: ${record.id}`);
    }
    return record.artifact;
  });
  if (evals.length === 0) {
    throw new Error(remote
      ? "No hosted interactive worker-session eval records found for responder-policy optimization."
      : "No interactive worker-session eval records found for responder-policy optimization.");
  }
  return createOmegaInteractiveWorkerResponderPolicyOptimizationProfile(deps.cleanCliJson({
    ...(deps.valueAfter(args, "--profile-id") !== undefined ? { profileId: deps.valueAfter(args, "--profile-id")! } : {}),
    ...(deps.valueAfter(args, "--created-at") !== undefined ? { createdAt: deps.valueAfter(args, "--created-at")! } : {}),
    ...(deps.valueAfter(args, "--plan-id") !== undefined ? { planId: deps.valueAfter(args, "--plan-id")! } : {}),
    ...(deps.valueAfter(args, "--session-id") !== undefined ? { sessionId: deps.valueAfter(args, "--session-id")! } : {}),
    evals,
    evidenceRefs: records.map((record) => `omega://delegated-work-artifact-records/${record.id}`),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-interactive-session-optimize",
      ...(remote ? { transport: "server" } : {}),
      evalRecordIds: records.map((record) => record.id)
    }
  }) as unknown as Parameters<typeof createOmegaInteractiveWorkerResponderPolicyOptimizationProfile>[0]);
}

export async function delegatedWorkInteractiveWorkerSessionSendCommand(
  args: string[],
  deps: DelegatedWorkInteractiveSessionCommandDeps
): Promise<number> {
  const remoteServerUrl = deps.valueAfter(args, "--server") ?? deps.valueAfter(args, "--server-url");
  if (remoteServerUrl !== undefined) {
    return delegatedWorkInteractiveWorkerSessionSendRemote(args, remoteServerUrl, deps);
  }
  const mailboxStorePath = deps.delegatedWorkMailboxStorePath(args);
  const store = new FileAgentMailboxStore(mailboxStorePath);
  const sessionId = agentMailboxSessionIdFromArgs(args, deps.interactiveSessionSendValueFlags);
  const session = await store.getSession(sessionId);
  if (session === undefined) {
    throw new Error(`Agent mailbox session not found: ${sessionId}`);
  }
  const delivery = await store.appendDelivery(await delegatedWorkInteractiveWorkerSessionSendDeliveryInput(args, session, deps));
  if (deps.hasFlag(args, "--json")) {
    deps.writeJson({ mailboxStorePath, delivery: agentMailboxDeliveryToJson(delivery) });
  } else {
    printAgentMailboxDelivery({ storePath: mailboxStorePath, delivery, json: false });
  }
  return 0;
}

async function delegatedWorkInteractiveWorkerSessionSendRemote(
  args: string[],
  serverUrlInput: string,
  deps: DelegatedWorkInteractiveSessionCommandDeps
): Promise<number> {
  const serverUrl = deps.normalizeServerUrl(serverUrlInput);
  const auth = deps.serverAuthFromArgs(args);
  const sessionId = agentMailboxSessionIdFromArgs(args, deps.interactiveSessionSendValueFlags);
  const session = await deps.getRemoteAgentMailboxSession(serverUrl, auth, sessionId);
  const delivery = await deps.appendRemoteAgentMailboxDelivery(
    serverUrl,
    auth,
    sessionId,
    await delegatedWorkInteractiveWorkerSessionSendDeliveryInput(args, session, deps) as unknown as JsonObject
  );
  if (deps.hasFlag(args, "--json")) {
    deps.writeJson({
      serverUrl,
      delivery: agentMailboxDeliveryToJson(delivery),
      summary: summarizeAgentMailboxDelivery(delivery)
    });
  } else {
    const summary = summarizeAgentMailboxDelivery(delivery);
    process.stdout.write([
      `Mailbox delivery: ${delivery.id}`,
      `Session: ${delivery.sessionId}`,
      `Status: ${delivery.status}`,
      `Route: ${summary.fromId} -> ${summary.toId}`,
      `Intent: ${delivery.message.intent}`,
      `Summary: ${summary.contentSummary}`,
      `Server: ${serverUrl}`
    ].join("\n") + "\n");
  }
  return 0;
}

async function delegatedWorkInteractiveWorkerSessionSendDeliveryInput(
  args: string[],
  session: AgentMailboxSession,
  deps: DelegatedWorkInteractiveSessionCommandDeps
): Promise<CreateAgentMailboxDeliveryInput> {
  const fromId = deps.valueAfter(args, "--from") ?? deps.valueAfter(args, "--from-id");
  const toId = deps.valueAfter(args, "--to") ??
    deps.valueAfter(args, "--to-id") ??
    deps.valueAfter(args, "--worker") ??
    deps.valueAfter(args, "--worker-id");
  if (fromId === undefined || toId === undefined) {
    throw new Error("omega delegated-work worker-session-send requires --from <id> and --to <id>.");
  }
  const kind = delegatedWorkInteractiveTurnKindFromCli(
    deps.valueAfter(args, "--kind") ??
    deps.valueAfter(args, "--turn-kind") ??
    deps.valueAfter(args, "--event-kind")
  );
  const content = await agentMailboxContentFromArgs(args);
  const messageMetadata = deps.cleanCliJson({
    ...(deps.jsonObjectArg(args, "--message-metadata-json") ?? deps.jsonObjectArg(args, "--metadata-json") ?? {}),
    workerTurnKind: kind,
    source: "omega-cli",
    surface: "delegated-work-interactive-session-send"
  });
  return {
    ...(deps.valueAfter(args, "--delivery-id") !== undefined ? { id: deps.valueAfter(args, "--delivery-id")! } : {}),
    sessionId: session.id,
    message: {
      ...(deps.valueAfter(args, "--message-id") !== undefined ? { id: deps.valueAfter(args, "--message-id")! } : {}),
      ...(deps.valueAfter(args, "--conversation-id") !== undefined || session.conversationId !== undefined
        ? { conversationId: deps.valueAfter(args, "--conversation-id") ?? session.conversationId }
        : {}),
      ...(deps.valueAfter(args, "--task-id") !== undefined || session.taskId !== undefined
        ? { taskId: deps.valueAfter(args, "--task-id") ?? session.taskId }
        : {}),
      from: agentMailboxReference(fromId, deps.valueAfter(args, "--from-kind")),
      to: agentMailboxReference(toId, deps.valueAfter(args, "--to-kind")),
      intent: agentMessageIntentFromCli(deps.valueAfter(args, "--intent") ?? delegatedWorkInteractiveTurnDefaultIntent(kind)),
      content,
      ...(deps.valueAfter(args, "--priority") !== undefined ? { priority: agentMessagePriorityFromCli(deps.valueAfter(args, "--priority")!) } : {}),
      ...(deps.valueAfter(args, "--confidentiality") !== undefined ? { confidentiality: agentMessageConfidentialityFromCli(deps.valueAfter(args, "--confidentiality")!) } : {}),
      contextRefs: deps.valuesAfter(args, "--context-ref"),
      memoryRefs: deps.valuesAfter(args, "--memory-ref"),
      artifactRefs: deps.valuesAfter(args, "--artifact-ref"),
      traceRefs: deps.valuesAfter(args, "--trace-ref"),
      ...(deps.valueAfter(args, "--timestamp") !== undefined || deps.valueAfter(args, "--created-at") !== undefined
        ? { timestamp: deps.valueAfter(args, "--timestamp") ?? deps.valueAfter(args, "--created-at")! }
        : {}),
      metadata: messageMetadata
    },
    ...(deps.valueAfter(args, "--created-at") !== undefined ? { createdAt: deps.valueAfter(args, "--created-at")! } : {}),
    ...(deps.valueAfter(args, "--available-at") !== undefined ? { availableAt: deps.valueAfter(args, "--available-at")! } : {}),
    ...(deps.valueAfter(args, "--expires-at") !== undefined ? { expiresAt: deps.valueAfter(args, "--expires-at")! } : {}),
    ...(deps.valueAfter(args, "--parent-delivery-id") !== undefined ? { parentDeliveryId: deps.valueAfter(args, "--parent-delivery-id")! } : {}),
    ...(deps.valueAfter(args, "--thread-id") !== undefined ? { threadId: deps.valueAfter(args, "--thread-id")! } : {}),
    requiresAck: !deps.hasFlag(args, "--no-ack"),
    ...(deps.valueAfter(args, "--expected-response-by") !== undefined ? { expectedResponseBy: deps.valueAfter(args, "--expected-response-by")! } : {}),
    evidenceRefs: deps.valuesAfter(args, "--evidence-ref"),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-interactive-session-send",
      workerTurnKind: kind
    }
  } as CreateAgentMailboxDeliveryInput;
}
