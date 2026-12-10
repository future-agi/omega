// Entry kind `bridge`: an agent that runs in a process of its own and speaks omega-bridge/1. Studio's loader starts the
// process once per worker (startBridge: start it, wait for health, read describe, then tell it to forget threads deleted
// since its last start), and each entry describe lists becomes one entry: `bridgeEntryKind.load` (synchronous, as every
// kind's load is) turns a described entry into its body. The body's workflow is a one-node execution envelope, not a
// prediction of what the agent does; its metadata says `studioAdapter: "bridge"`, which Studio's append-only guards read
// (isBridgeWorkflow). An entry the process could not load is listed with its own load error, never run.

import type { AgentWorkflow, JsonObject } from "@omega/core";
import type { StudioEntryLoadError, StudioEntryLoadErrorCode } from "@omega/studio-protocol";
import { BridgeClient, waitUntilReady } from "./client.js";
import { bridgeApp } from "./events.js";
import { BridgeCommandError, startBridgeProcess, type BridgeCommand, type BridgeDebug, type BridgeProcess } from "./process.js";
import {
  BRIDGE_HEALTH_ROUTE, BridgeProtocolError, boundedLine, bridgeTopology, type BridgeDescribedEntry, type BridgeDescription, type BridgeLoadError
} from "./protocol.js";
import { BridgeThreadStore, bridgeProcessDataDir } from "./thread-state.js";

export const BRIDGE_ENTRY_KIND = "bridge" as const;
/** How long a process has to answer health and describe: below the worker host's 60 s wait for a ready worker. */
export const BRIDGE_START_TIMEOUT_MS = 45_000;

/** One `bridge` key of omega.studio.json, resolved against the project (studio/src/project/manifest.ts). */
export interface BridgeSource extends BridgeCommand {
  /** The id its load error is listed under when the process never describes its entries. */
  readonly id: string;
  /** Where it was declared, for messages (`omega.studio.json#bridge`). */
  readonly module: string;
}

/** What `bridgeEntryKind` loads: one described entry and what its runs need. Made by startBridge, never by a module. */
export interface BridgeEntryValue {
  readonly omegaBridgeEntry: true;
  readonly entry: BridgeDescribedEntry;
  readonly client: BridgeClient;
  readonly threads: BridgeThreadStore;
  readonly hidden: readonly string[];
  readonly lastLine: () => string;
}

export function isBridgeEntryValue(value: unknown): value is BridgeEntryValue {
  if (value === null || typeof value !== "object") return false;
  const own = Object.getOwnPropertyDescriptors(value);
  return own.omegaBridgeEntry?.value === true && typeof own.entry?.value === "object" && own.client?.value instanceof BridgeClient &&
    own.threads?.value instanceof BridgeThreadStore;
}

/** A run of a bridge entry: its workflow's own metadata says so (an own field, never an inherited one). */
export function isBridgeWorkflow(workflow: { readonly metadata?: JsonObject }): boolean {
  const metadata = Object.hasOwn(workflow, "metadata") ? workflow.metadata : undefined;
  return metadata !== undefined && Object.hasOwn(metadata, "studioAdapter") && metadata.studioAdapter === BRIDGE_ENTRY_KIND;
}

/**
 * A run of a native LangGraph bridge entry: its process can roll a running thread run back (cancel action=rollback,
 * multitask rollback), restoring the thread's checkpoints to before it. Any other bridge entry's threads are append-only.
 */
export function isBridgeRollbackWorkflow(workflow: { readonly metadata?: JsonObject }): boolean {
  const metadata = Object.hasOwn(workflow, "metadata") ? workflow.metadata : undefined;
  return isBridgeWorkflow(workflow) && metadata !== undefined && Object.hasOwn(metadata, "bridgeFramework") && metadata.bridgeFramework === "langgraph"
    && Object.hasOwn(metadata, "bridgeState") && metadata.bridgeState === "native";
}

/** The one-node envelope a described entry runs in. */
export function bridgeWorkflow(entry: BridgeDescribedEntry): AgentWorkflow {
  const graph = entry.framework === "langgraph" ? bridgeTopology(entry.graph) : undefined;
  return {
    id: entry.id, name: entry.label, ...(entry.description === undefined ? {} : { description: entry.description }), version: "1", nodes: [{ id: "agent", kind: "agent", label: entry.label }], edges: [],
    entryNodeIds: ["agent"], outputNodeId: "agent",
    metadata: { studioAdapter: BRIDGE_ENTRY_KIND, bridgeState: entry.state,
      ...(entry.framework === null ? {} : { bridgeFramework: entry.framework }), ...(graph === undefined ? {} : { bridgeGraph: graph }),
      ...(entry.checkpointReplay === undefined ? {} : { bridgeCheckpointReplay: entry.checkpointReplay }),
      ...(entry.subgraphReplay === undefined ? {} : { bridgeSubgraphReplay: entry.subgraphReplay }),
      ...(entry.stateEdit === undefined ? {} : { bridgeStateEdit: entry.stateEdit }),
      ...(entry.pendingInterrupts === undefined ? {} : { bridgePendingInterrupts: entry.pendingInterrupts }),
      ...(entry.stateEditContinue === undefined ? {} : { bridgeStateEditContinue: entry.stateEditContinue }),
      ...(entry.commandInput === undefined ? {} : { bridgeCommandInput: entry.commandInput }) }
  };
}

/** Studio registration (entry-kinds.ts), structurally typed so this package never imports Studio. */
export const bridgeEntryKind = {
  kind: BRIDGE_ENTRY_KIND,
  matches: isBridgeEntryValue,
  load(value: unknown) {
    if (!isBridgeEntryValue(value)) throw new TypeError("Expected an entry described by an omega-bridge/1 process");
    const workflow = bridgeWorkflow(value.entry);
    const app = bridgeApp({ entry: value.entry, client: value.client, threads: value.threads, hidden: value.hidden, lastLine: value.lastLine }, workflow);
    return { workflow, agents: [], tools: [], fixture: { workflow, app } };
  }
};

const STUDIO_LOAD_ERROR_CODES: readonly StudioEntryLoadErrorCode[] = Object.freeze([
  "invalid_entry", "module_not_found", "missing_dependency", "module_failed", "export_not_found", "unsupported_kind", "kind_mismatch",
  "invalid_graph", "env_conflict", "env_unreadable"
] as const);

/** A described entry's load error as Studio lists it: a code Studio knows (else module_failed), one-line text. */
export function bridgeLoadError(error: BridgeLoadError, hidden: readonly string[] = []): StudioEntryLoadError {
  const code = (STUDIO_LOAD_ERROR_CODES as readonly string[]).includes(error.code) ? error.code as StudioEntryLoadErrorCode : "module_failed";
  return { code, message: boundedLine(error.message, hidden), hint: error.hint === null ? null : boundedLine(error.hint, hidden) };
}

export type BridgeStart =
  | { readonly ok: true; readonly process: BridgeProcess; readonly description: BridgeDescription; readonly values: readonly BridgeEntryValue[] }
  | { readonly ok: false; readonly loadError: StudioEntryLoadError };

/**
 * Starts the process `source` names and reads what it serves. Never throws for what the process does: a process that
 * cannot start, exits, does not answer in time or breaks the protocol is one load error, and is stopped.
 */
export async function startBridge(options: {
  readonly source: BridgeSource;
  readonly root: string;
  /** thread-state.ts bridgeDataRoot. */
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The launch snapshot the host's trace relay reads its credential and destination from (BridgeProcessOptions.relayEnvironment). */
  readonly relayEnvironment?: Readonly<Record<string, string | undefined>>;
  /** Host configuration for the provisioning step and the platform's proxy settings (postgres-host.ts bridgeHostConfiguration); required, so a caller decides it; undefined only where there is no platform. Never given to the process whole. */
  readonly hostConfiguration: Readonly<Record<string, string | undefined>> | undefined;
  readonly timeoutMs?: number;
  readonly output?: (text: string, pipe?: "stdout" | "stderr") => void;
  readonly outputClosed?: () => void;
  /** `omega dev --debug-port`: the child starts debugpy on 127.0.0.1. With `wait` the start has no deadline (a person is attaching). */
  readonly debug?: BridgeDebug;
}): Promise<BridgeStart> {
  const { source } = options;
  const failed = (message: string, hint: string | null = null): BridgeStart => ({
    ok: false, loadError: { code: "module_failed", message: `${source.module}: ${message}`, hint }
  });
  let started: BridgeProcess;
  try {
    started = await startBridgeProcess({
      command: source, root: options.root, dataDir: bridgeProcessDataDir(options.dataRoot), environment: options.environment,
      ...(options.relayEnvironment === undefined ? {} : { relayEnvironment: options.relayEnvironment }),
      hostConfiguration: options.hostConfiguration,
      ...(options.output === undefined ? {} : { output: options.output }),
      ...(options.outputClosed === undefined ? {} : { outputClosed: options.outputClosed }),
      ...(options.debug === undefined ? {} : { debug: options.debug })
    });
  } catch (error) {
    if (error instanceof BridgeCommandError) return failed(error.message);
    return failed(`its process did not start (${boundedLine(error instanceof Error ? error.message : String(error), [], 120)}).`);
  }
  const ended = (): string => {
    const exit = started.exit();
    const how = exit === undefined ? "did not answer" : exit.signal !== null ? `was stopped by ${exit.signal}` : `exited with code ${String(exit.code)}`;
    const last = started.lastLine();
    return `its process ${how} before it answered.${last === "" ? "" : ` Last line: ${last}`}`;
  };
  const client = new BridgeClient(started.connection);
  const timeoutMs = options.timeoutMs ?? BRIDGE_START_TIMEOUT_MS;
  const waiting = options.debug?.wait === true;
  if (waiting) options.output?.(`Python bridge ${source.module} waits for a debugger on 127.0.0.1:${String(options.debug?.port)} before it serves (no start deadline).\n`, "stderr");
  const ready = await waitUntilReady(client, { timeoutMs: waiting ? Number.POSITIVE_INFINITY : timeoutMs, exited: () => started.exit() !== undefined });
  if (!ready) {
    started.stop();
    return failed(started.exit() === undefined ? `its process did not answer ${BRIDGE_HEALTH_ROUTE} within ${String(Math.round(timeoutMs / 1000))} s.` : ended(),
      "It must listen on 127.0.0.1:$OMEGA_BRIDGE_PORT and answer GET /omega-bridge/v1/health with 200 once it is ready.");
  }
  let description: BridgeDescription;
  try { description = await client.describe(timeoutMs); }
  catch (error) {
    started.stop();
    if (error instanceof BridgeProtocolError) return failed(`its describe does not follow omega-bridge/1: ${error.message}`);
    return started.exit() === undefined ? failed("its describe did not answer.") : failed(ended());
  }
  const values = description.entries.map((entry): BridgeEntryValue => Object.freeze({
    omegaBridgeEntry: true as const, entry, client, threads: new BridgeThreadStore(options.dataRoot, entry.id),
    hidden: started.hidden(), lastLine: () => started.lastLine()
  }));
  // Reconcile only each marker's owning entry; only a completed forgotten acknowledgement retires cleanup work.
  for (const value of values) {
    for (const threadId of value.threads.forgotten()) {
      if (await client.forget(threadId, value.entry.id)) {
        try { value.threads.forgot(threadId); }
        catch { /* A busy lock or failed fence migration leaves retry work for the next start. */ }
      }
    }
  }
  return { ok: true, process: started, description, values };
}
