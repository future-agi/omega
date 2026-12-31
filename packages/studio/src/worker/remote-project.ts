// The parent's view of a project the worker loaded: one concern. Every entry keeps exactly what it declares
// (graph, agents, tools, schemas, load error); a runnable one gets a fixture whose app sends each run and
// resume to the worker, so the server's execution path (run-execution.ts, runStudioAttempt) is the same as
// in process, and sends Try this call's one model call there too (call-try/try-model.ts). Fingerprints come from the same declarations, so they match an in-process server's.

import type { AgentWorkflowRunOutput, MemoryScopeIdentity, OmegaWorkflowLike } from "@omega/core";
import { entryFingerprint } from "../graph/fingerprint.js";
import { StudioProtocolError, type StudioRunMemory } from "@omega/studio-protocol";
import { MEMORY_UNAVAILABLE } from "../runs/memory-list.js";
import type { MemoryMutation, MemoryMutationResult } from "../runs/memory-write.js";
import type { StudioWorkflowApp } from "../runs/executor.js";
import { projectEntryDisplayMetadata, type StudioEntryBody, type StudioProject, type StudioProjectEntry } from "../project/types.js";
import type { StudioTryCallApp, StudioTryModelReply, StudioTryModelRequest } from "../call-try/try-model.js";
import type { StudioRemoteAttempt } from "./attempts.js";
import type { StudioBridgeStoreRead } from "../memory/bridge-store.js";
import type { BridgeHistoryResult, BridgeThreadStatesOptions, BridgeThreadStatesResult } from "@omega/studio-adapter-bridge";
import type { StudioParentCalls, StudioWorkerEntry, StudioWorkerProject } from "./messages.js";
/** One acknowledged copy: a whole copy, or (with `checkpointId`) a fork, which the host sends as its own worker call. */
type RemoteCopy = (generation: number, request: StudioParentCalls["copyBridgeThread"][0] & { readonly checkpointId?: string }) => Promise<StudioParentCalls["copyBridgeThread"][1]>;
type RemoteForget = (generation: number, request: StudioParentCalls["forgetBridgeThread"][0]) => Promise<StudioParentCalls["forgetBridgeThread"][1]>;
type RemoteMemory = (generation: number, request: StudioParentCalls["listMemory"][0]) => Promise<StudioParentCalls["listMemory"][1]>;
type RemoteHistory = (generation: number, request: StudioParentCalls["readBridgeHistory"][0]) => Promise<StudioParentCalls["readBridgeHistory"][1]>;
type RemotePending = (generation: number, request: StudioParentCalls["readBridgePendingInterrupts"][0]) => Promise<StudioParentCalls["readBridgePendingInterrupts"][1]>;
type RemoteSubgraphs = (generation: number, request: StudioParentCalls["readBridgeSubgraphs"][0]) => Promise<StudioParentCalls["readBridgeSubgraphs"][1]>;
type RemoteSubgraphCheckpoints = (generation: number, request: StudioParentCalls["readBridgeSubgraphCheckpoints"][0]) => Promise<StudioParentCalls["readBridgeSubgraphCheckpoints"][1]>;
type RemoteStore = (generation: number, request: StudioParentCalls["readBridgeStore"][0]) => Promise<StudioParentCalls["readBridgeStore"][1]>;
type RemoteStoreOp = (generation: number, request: StudioParentCalls["bridgeStore"][0]) => Promise<StudioParentCalls["bridgeStore"][1]>;
type RemoteSeed = (generation: number, request: StudioParentCalls["seedBridgeThread"][0]) => Promise<StudioParentCalls["seedBridgeThread"][1]>;

/** Runs one attempt of `entryId` in the current worker, refusing if the entry changed since `generation`. */
export type StudioRemoteExecute = (generation: number, attempt: StudioRemoteAttempt) => Promise<AgentWorkflowRunOutput>;

/** Sends one Try this call request to the current worker (call-try/try-model.ts runs it there). */
export type StudioRemoteTryCall = (request: StudioTryModelRequest) => Promise<StudioTryModelReply>;

export function remoteProject(description: StudioWorkerProject, generation: number, execute: StudioRemoteExecute, tryCall?: StudioRemoteTryCall, copy?: RemoteCopy, listMemory?: RemoteMemory, forget?: RemoteForget, history?: RemoteHistory, store?: RemoteStore, seed?: RemoteSeed, storeOp?: RemoteStoreOp, subgraphs?: RemoteSubgraphs, subgraphCheckpoints?: RemoteSubgraphCheckpoints, pending?: RemotePending): StudioProject {
  return {
    name: description.name, root: description.root, source: description.source, secretValues: [...description.secretValues],
    ...(description.exactSecretValues === undefined ? {} : { exactSecretValues: [...description.exactSecretValues] }),
    ...(description.skippedConfigs === undefined ? {} : { skippedConfigs: description.skippedConfigs.map((item) => ({ ...item })) }),
    entries: description.entries.map((entry) => remoteEntry(entry, generation, execute, tryCall, copy, listMemory, forget, history, store, seed, storeOp, subgraphs, subgraphCheckpoints, pending))
  };
}

/** Each entry's fingerprint (null while it has a load error). */
export function projectFingerprints(project: StudioProject): Map<string, string | null> {
  return new Map(project.entries.map((entry) => [entry.id, entry.body === undefined ? null : entryFingerprint(entry.kind, entry.body)]));
}

function remoteEntry(entry: StudioWorkerEntry, generation: number, execute: StudioRemoteExecute, tryCall?: StudioRemoteTryCall, copy?: RemoteCopy, listMemory?: RemoteMemory, forget?: RemoteForget, history?: RemoteHistory, store?: RemoteStore, seed?: RemoteSeed, storeOp?: RemoteStoreOp, subgraphs?: RemoteSubgraphs, subgraphCheckpoints?: RemoteSubgraphCheckpoints, pending?: RemotePending): StudioProjectEntry {
  const base = {
    id: entry.id, kind: entry.kind, label: entry.label, source: entry.source,
    ...projectEntryDisplayMetadata(entry),
    ...(entry.inputSchema === undefined ? {} : { inputSchema: entry.inputSchema }),
    ...(entry.presetDeclarations === undefined ? {} : { presetDeclarations: entry.presetDeclarations }),
    ...(entry.graphSchemas === undefined ? {} : { graphSchemas: entry.graphSchemas })
  };
  if (entry.body === undefined) return { ...base, ...(entry.loadError === undefined ? {} : { loadError: entry.loadError }) };
  const journal = { ...(entry.toolJournal === undefined ? {} : { toolJournal: entry.toolJournal }), ...(entry.toolJournalInMemory === undefined ? {} : { toolJournalInMemory: entry.toolJournalInMemory }) };
  const { runnable, ...declared } = entry.body;
  const app = { ...remoteApp(entry.id, generation, execute, tryCall),
    ...(listMemory === undefined ? {} : {
      listMemory: async (identity: MemoryScopeIdentity, search?: StudioParentCalls["listMemory"][0]["search"]): Promise<StudioRunMemory> => {
        const result = await listMemory(generation, { entryId: entry.id, identity, ...(search === undefined ? {} : { search }) });
        return Object.hasOwn(result, "available") ? result as StudioRunMemory : MEMORY_UNAVAILABLE;
      },
      writeMemory: async (identity: MemoryScopeIdentity, mutation: MemoryMutation): Promise<MemoryMutationResult> => {
        const result = await listMemory(generation, { entryId: entry.id, identity, mutation });
        if (Object.hasOwn(result, "available")) throw new StudioProtocolError("memory_unavailable", "This entry does not expose its memory store here.", 409);
        return result as MemoryMutationResult;
      }
    }),
    studioConfiguredModels: entry.configuredModels ?? [],
    ...(entry.kind !== "bridge" || forget === undefined ? {} : { forgetBridgeThread: (threadId: string) => forget(generation, { entryId: entry.id, threadId }) }),
    ...(entry.kind !== "bridge" || history === undefined ? {} : { readBridgeHistory: (threadId: string, limit: number, checkpointNs?: string) =>
      history(generation, { entryId: entry.id, threadId, limit, ...(checkpointNs === undefined ? {} : { checkpointNs }) }) as Promise<BridgeHistoryResult>,
    readBridgeThreadStates: (threadId: string, limit: number, options: BridgeThreadStatesOptions = {}) =>
      history(generation, { entryId: entry.id, threadId, limit, snapshot: options }) as Promise<BridgeThreadStatesResult> }),
    ...(entry.kind !== "bridge" || subgraphs === undefined ? {} : { readBridgeSubgraphs: (threadId: string, checkpointId: string, depth: number) =>
      subgraphs(generation, { entryId: entry.id, threadId, checkpointId, depth }) }),
    ...(entry.kind !== "bridge" || subgraphCheckpoints === undefined ? {} : { readBridgeSubgraphCheckpoints: (threadId: string, rootCheckpointId: string) =>
      subgraphCheckpoints(generation, { entryId: entry.id, threadId, rootCheckpointId }) }),
    ...(entry.kind !== "bridge" || pending === undefined ? {} : { readBridgePendingInterrupts: (threadId: string) =>
      pending(generation, { entryId: entry.id, threadId }) }),
    ...(entry.kind !== "bridge" || store === undefined ? {} : { readBridgeStore: (read: StudioBridgeStoreRead) => store(generation, { entryId: entry.id, read }) }),
    ...(entry.kind !== "bridge" || seed === undefined ? {} : { seedBridgeThread: (threadId: string, supersteps: StudioParentCalls["seedBridgeThread"][0]["supersteps"]) =>
      seed(generation, { entryId: entry.id, threadId, supersteps }) }),
    ...(entry.kind !== "bridge" || storeOp === undefined ? {} : { bridgeStore: (request: StudioParentCalls["bridgeStore"][0]["request"]) =>
      storeOp(generation, { entryId: entry.id, request }) }),
    ...(entry.kind !== "bridge" || copy === undefined ? {} : { copyBridgeThread: (sourceThreadId: string, targetThreadId: string) =>
      copy(generation, { entryId: entry.id, sourceThreadId, targetThreadId }) }),
    ...(entry.kind !== "bridge" || copy === undefined ? {} : { forkBridgeThread: (sourceThreadId: string, targetThreadId: string, checkpointId: string) =>
      copy(generation, { entryId: entry.id, sourceThreadId, targetThreadId, checkpointId }) }) };
  const body: StudioEntryBody = declared.workflow !== undefined && runnable
    ? { ...declared, fixture: { workflow: declared.workflow, app } }
    : declared;
  return { ...base, ...journal, body };
}

/** An app whose runs and resumes execute in the worker; the workflow object it is given is not used (its `studioCalls` is). */
function remoteApp(entryId: string, generation: number, execute: StudioRemoteExecute, tryCall?: StudioRemoteTryCall): StudioWorkflowApp & StudioTryCallApp {
  return {
    ...(tryCall === undefined ? {} : { tryModelCall: tryCall }),
    runWorkflow: (_workflow: OmegaWorkflowLike, input, options = {}) => execute(generation, { entryId, input, options }),
    resumeWorkflow: (_workflow: OmegaWorkflowLike, input, options) => {
      const { checkpoint, previousSteps = [], previousCheckpoints = [checkpoint], pauseAtStart, allowUnfingerprintedCheckpoint } = options;
      const runId = Object.hasOwn(options, "runId") ? options.runId : undefined;
      return execute(generation, { entryId, input, options, from: { checkpoint, previousSteps, previousCheckpoints,
        ...(runId === undefined ? {} : { runId }), ...(pauseAtStart === true ? { pauseAtStart } : {}),
        ...(allowUnfingerprintedCheckpoint === true ? { allowUnfingerprintedCheckpoint } : {}) } });
    }
  };
}
