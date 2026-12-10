import type {
  AgentMailboxSnapshot,
  OmegaDelegatedWorkArtifactKind,
  OmegaDelegatedWorkArtifactRecord,
  OmegaDelegatedWorkArtifactStore
} from "@omega/core";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import {
  getRemoteDelegatedWorkArtifactRecord,
  listRemoteDelegatedWorkArtifactRecords,
  tryGetRemoteAgentMailboxSnapshot
} from "./omega-server-client.js";
import {
  codeWorkerContinuityMailboxSnapshot
} from "./code-worker-continuity.js";
import {
  latestCodeWorkerInteractiveSessionEvalRecord,
  latestCodeWorkerInteractiveSessionRecord,
  latestRemoteCodeWorkerInteractiveSessionEvalRecord,
  latestRemoteCodeWorkerInteractiveSessionRecord,
  listCodeWorkerInteractiveSessionRecords,
  listRemoteCodeWorkerInteractiveSessionRecords
} from "./code-worker-interactive-session.js";
import type { CodeWorkerServerAuth } from "./code-worker-server-access.js";

export interface CodeWorkerContinuityReadModelSource {
  readonly storePath: string;
  readonly mailboxStorePath: string;
  readonly serverUrl?: string | undefined;
  readonly auth?: CodeWorkerServerAuth | undefined;
}

export interface CodeWorkerContinuityRecordReadSource {
  readonly store?: OmegaDelegatedWorkArtifactStore | undefined;
  readonly storePath?: string | undefined;
  readonly serverUrl?: string | undefined;
  readonly auth?: CodeWorkerServerAuth | undefined;
}

export function codeWorkerReadModelTransport(source: CodeWorkerContinuityReadModelSource): "server" | "file" {
  return source.serverUrl !== undefined ? "server" : "file";
}

export function codeWorkerReadModelArtifactStorePath(source: CodeWorkerContinuityReadModelSource): string {
  return source.serverUrl !== undefined ? `${source.serverUrl}/delegated-work-artifacts` : source.storePath;
}

export function codeWorkerReadModelMailboxStorePath(source: CodeWorkerContinuityReadModelSource): string {
  return source.serverUrl !== undefined ? `${source.serverUrl}/agent-mailboxes` : source.mailboxStorePath;
}

export async function codeWorkerReadModelInteractiveSessionRecords(
  source: CodeWorkerContinuityReadModelSource,
  sessionId: string
): Promise<OmegaDelegatedWorkArtifactRecord[]> {
  if (source.serverUrl !== undefined && source.auth !== undefined) {
    return listRemoteCodeWorkerInteractiveSessionRecords(source.serverUrl, source.auth, sessionId);
  }
  return withDelegatedWorkArtifactStore(source.storePath, (store) => listCodeWorkerInteractiveSessionRecords(store));
}

export async function latestCodeWorkerReadModelInteractiveSessionRecord(
  source: CodeWorkerContinuityReadModelSource,
  sessionId: string
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  if (source.serverUrl !== undefined && source.auth !== undefined) {
    return latestRemoteCodeWorkerInteractiveSessionRecord(source.serverUrl, source.auth, sessionId);
  }
  return withDelegatedWorkArtifactStore(source.storePath, (store) => latestCodeWorkerInteractiveSessionRecord(store));
}

export async function latestCodeWorkerReadModelEvalRecord(
  source: CodeWorkerContinuityReadModelSource,
  sessionRecord: OmegaDelegatedWorkArtifactRecord | undefined,
  sessionId: string
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  if (source.serverUrl !== undefined && source.auth !== undefined) {
    return latestRemoteCodeWorkerInteractiveSessionEvalRecord(source.serverUrl, source.auth, sessionRecord, sessionId);
  }
  return withDelegatedWorkArtifactStore(source.storePath, (store) => latestCodeWorkerInteractiveSessionEvalRecord(store, sessionRecord));
}

export async function codeWorkerReadModelMailboxSnapshot(
  source: CodeWorkerContinuityReadModelSource,
  sessionId: string
): Promise<AgentMailboxSnapshot | undefined> {
  if (source.serverUrl !== undefined && source.auth !== undefined) {
    return tryGetRemoteAgentMailboxSnapshot(source.serverUrl, source.auth, sessionId);
  }
  return codeWorkerContinuityMailboxSnapshot(source.mailboxStorePath, sessionId);
}

export async function codeWorkerReadModelRecordById(
  source: CodeWorkerContinuityRecordReadSource,
  recordId: string
): Promise<OmegaDelegatedWorkArtifactRecord | undefined> {
  if (source.serverUrl !== undefined && source.auth !== undefined) {
    return getRemoteDelegatedWorkArtifactRecord(source.serverUrl, source.auth, recordId);
  }
  if (source.store !== undefined) {
    return source.store.get(recordId);
  }
  if (source.storePath !== undefined) {
    return withDelegatedWorkArtifactStore(source.storePath, (store) => store.get(recordId));
  }
  return undefined;
}

export async function codeWorkerReadModelRecordsForSession(
  input: CodeWorkerContinuityRecordReadSource & {
    readonly sessionId: string;
    readonly kind: OmegaDelegatedWorkArtifactKind;
  }
): Promise<OmegaDelegatedWorkArtifactRecord[]> {
  const records = input.serverUrl !== undefined && input.auth !== undefined
    ? await listRemoteDelegatedWorkArtifactRecords(input.serverUrl, input.auth, { kind: input.kind, sessionId: input.sessionId, limit: 100 })
    : input.store !== undefined
      ? await input.store.list({ kind: input.kind, sessionId: input.sessionId })
      : input.storePath !== undefined
        ? await withDelegatedWorkArtifactStore(input.storePath, (store) => store.list({ kind: input.kind, sessionId: input.sessionId }))
        : [];
  return records
    .filter((record) => record.kind === input.kind)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export async function codeWorkerReadModelRecordsForSessionIds(
  input: CodeWorkerContinuityRecordReadSource & {
    readonly sessionIds: readonly string[];
    readonly kind: OmegaDelegatedWorkArtifactKind;
  }
): Promise<OmegaDelegatedWorkArtifactRecord[]> {
  const records = await Promise.all(input.sessionIds.map((sessionId) =>
    codeWorkerReadModelRecordsForSession({
      store: input.store,
      storePath: input.storePath,
      serverUrl: input.serverUrl,
      auth: input.auth,
      sessionId,
      kind: input.kind
    })
  ));
  return dedupeDelegatedWorkRecords(records.flat());
}

export async function codeWorkerReadModelRecordsByIds(
  input: CodeWorkerContinuityRecordReadSource & {
    readonly recordIds: readonly string[];
  }
): Promise<OmegaDelegatedWorkArtifactRecord[]> {
  const records = await Promise.all(input.recordIds.map((recordId) => codeWorkerReadModelRecordById(input, recordId)));
  return dedupeDelegatedWorkRecords(records.filter((record): record is OmegaDelegatedWorkArtifactRecord => record !== undefined));
}

function dedupeDelegatedWorkRecords(records: readonly OmegaDelegatedWorkArtifactRecord[]): OmegaDelegatedWorkArtifactRecord[] {
  const seen = new Set<string>();
  const output: OmegaDelegatedWorkArtifactRecord[] = [];
  for (const record of records) {
    if (seen.has(record.id)) {
      continue;
    }
    seen.add(record.id);
    output.push(record);
  }
  return output;
}
