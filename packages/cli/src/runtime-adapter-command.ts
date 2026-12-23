import { RUNTIME_ADAPTER_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FileOmegaRuntimeAdapterRegistry,
  FileOmegaProofReceiptStore,
  OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
  createEnvironmentOmegaSecretProvider,
  createHttpOmegaSecretProvider,
  createOmegaRuntimeAdapterManifest,
  createOmegaRuntimeAdapterInvocationStatusUpdate,
  createOmegaRuntimeAdapterLifecycle,
  createOmegaRuntimeAdapterReadiness,
  admitOmegaRuntimeAdapterAdmission,
  assertRuntimeAdapterDispatchAllowed,
  dispatchOmegaRuntimeAdapterBridge,
  isRuntimeAdapterDispatchRefusedError,
  pollOmegaRuntimeAdapterInvocationStatus,
  omegaRuntimeAdapterManifestRecordToJson,
  omegaRuntimeAdapterInvocationRecordToJson,
  omegaRuntimeAdapterLifecycleRecordToJson,
  omegaProofReceiptRecordToJson,
  omegaRuntimeAdapterReadinessRecordToJson,
  type CreateOmegaRuntimeAdapterManifestInput,
  type JsonObject,
  type Modality,
  type OmegaRuntimeAdapterCapability,
  type OmegaRuntimeAdapterKind,
  type OmegaRuntimeAdapterInvocationRecord,
  type OmegaRuntimeAdapterManifest,
  type OmegaRuntimeAdapterManifestRecordFilter,
  type OmegaRuntimeAdapterInvocationRecordFilter,
  type OmegaRuntimeAdapterInvocationStatus,
  type OmegaRuntimeAdapterLifecycleRecordFilter,
  type OmegaRuntimeAdapterLifecycleStatus,
  type OmegaRuntimeAdapterProtocol,
  type OmegaRuntimeAdapterReadinessRecordFilter,
  type OmegaSecretProvider,
  type OmegaRuntimeAdapterStatus
} from "@omega/core";

export interface RuntimeAdapterCommandIo {
  readonly stdout: {
    write(chunk: string): unknown;
  };
  /** Refusals are written here; falls back to stdout when a caller supplies none. */
  readonly stderr?: {
    write(chunk: string): unknown;
  };
}

const RUNTIME_ADAPTER_KINDS = ["agent_runtime", "workflow_runtime", "realtime_runtime", "tool_runtime", "hybrid_runtime"] as const;
const RUNTIME_ADAPTER_PROTOCOLS = ["omega", "a2a", "mcp", "ag_ui", "realtime", "openapi", "webhook", "custom"] as const;
const RUNTIME_ADAPTER_CAPABILITIES = [
  "agent_run",
  "workflow_run",
  "workflow_resume",
  "tool_call",
  "streaming",
  "checkpoint",
  "human_handoff",
  "multimodal_input",
  "multimodal_output",
  "memory_read",
  "memory_write",
  "context_lease",
  "trace_export",
  "metric_export",
  "eval_export",
  "secret_binding",
  "sandbox",
  "rollback",
  "drift_monitor"
] as const;
const RUNTIME_ADAPTER_STATUSES = ["ready", "review_required", "blocked"] as const;
const RUNTIME_ADAPTER_INVOCATION_STATUSES = ["proposed", "accepted", "running", "waiting", "succeeded", "failed", "cancelled", "timed_out"] as const;
const RUNTIME_ADAPTER_LIFECYCLE_STATUSES = ["proposed", "accepted", "rejected", "promoted", "retired"] as const;
const MODALITIES = ["text", "image", "audio", "video", "file", "event"] as const;

export async function runtimeAdapterCommand(
  args: readonly string[],
  io: RuntimeAdapterCommandIo = { stdout: process.stdout, stderr: process.stderr }
): Promise<number> {
  const command = args[0] ?? "help";
  const commandArgs = args.slice(1);

  if (command === "help" || command === "--help") {
    printRuntimeAdapterHelp(io);
    return 0;
  }

  if (command === "save" || command === "record") {
    return saveRuntimeAdapterManifest(commandArgs, io);
  }

  if (command === "admit" || command === "admit-kit" || command === "import-kit" || command === "import") {
    return admitRuntimeAdapterProviderKit(commandArgs, io);
  }

  if (command === "list" || command === "ls") {
    return listRuntimeAdapterManifests(commandArgs, io);
  }

  if (command === "get" || command === "show") {
    return getRuntimeAdapterManifest(commandArgs, io);
  }

  if (command === "check" || command === "readiness") {
    return checkRuntimeAdapterReadiness(commandArgs, io);
  }

  if (command === "readiness-list" || command === "readiness-ls") {
    return listRuntimeAdapterReadiness(commandArgs, io);
  }

  if (command === "readiness-get") {
    return getRuntimeAdapterReadiness(commandArgs, io);
  }

  if (command === "readiness-latest" || command === "latest-readiness") {
    return latestRuntimeAdapterReadiness(commandArgs, io);
  }

  if (command === "review" || command === "lifecycle-record") {
    return recordRuntimeAdapterLifecycle(commandArgs, io);
  }

  if (command === "promote" || command === "accept" || command === "reject" || command === "retire") {
    return recordRuntimeAdapterLifecycle(commandArgs, io, lifecycleStatusForAction(command));
  }

  if (command === "lifecycle-list" || command === "lifecycle-ls") {
    return listRuntimeAdapterLifecycle(commandArgs, io);
  }

  if (command === "lifecycle-get") {
    return getRuntimeAdapterLifecycle(commandArgs, io);
  }

  if (command === "lifecycle-latest" || command === "latest-lifecycle") {
    return latestRuntimeAdapterLifecycle(commandArgs, io);
  }

  if (command === "invoke" || command === "dispatch" || command === "run") {
    return invokeRuntimeAdapter(commandArgs, io);
  }

  if (command === "invocation-list" || command === "invocations" || command === "invocation-ls") {
    return listRuntimeAdapterInvocations(commandArgs, io);
  }

  if (command === "invocation-update" || command === "invocation-status" || command === "status-update") {
    return updateRuntimeAdapterInvocation(commandArgs, io);
  }

  if (command === "invocation-poll" || command === "poll-invocation" || command === "status-poll") {
    return pollRuntimeAdapterInvocation(commandArgs, io);
  }

  if (command === "invocation-get") {
    return getRuntimeAdapterInvocation(commandArgs, io);
  }

  if (command === "invocation-latest" || command === "latest-invocation") {
    return latestRuntimeAdapterInvocation(commandArgs, io);
  }

  throw new Error(`Unknown runtime-adapter command: ${command}`);
}

async function saveRuntimeAdapterManifest(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const manifest = await runtimeAdapterManifestFromArgs(args);
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const recordId = valueAfter(args, "--id") ?? valueAfter(args, "--record-id");
  const record = await store.saveManifest({
    manifest,
    ...(recordId !== undefined ? { id: recordId } : {}),
    ...(valueAfter(args, "--source") !== undefined ? { source: valueAfter(args, "--source")! } : {}),
    tags: valuesAfter(args, "--tag"),
    metadata: {
      manifestPath: path.resolve(runtimeAdapterManifestPath(args))
    }
  });

  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.save",
      store: storePath,
      record: omegaRuntimeAdapterManifestRecordToJson(record)
    });
  } else {
    io.stdout.write(`Runtime adapter saved: ${record.id}\n`);
    io.stdout.write(`Adapter: ${record.adapterId}\n`);
    io.stdout.write(`Store: ${storePath}\n`);
  }
  return 0;
}

async function admitRuntimeAdapterProviderKit(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const admissionPath = runtimeAdapterAdmissionPath(args);
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const source = valueAfter(args, "--source") ?? "runtime-adapter-admit";
  const extraTags = valuesAfter(args, "--tag");
  const manifestSource = valueAfter(args, "--manifest-source");
  const readinessSource = valueAfter(args, "--readiness-source");
  const lifecycleSource = valueAfter(args, "--lifecycle-source");
  const invocationSource = valueAfter(args, "--invocation-source");
  const proofRecordId = valueAfter(args, "--proof-record-id") ?? valueAfter(args, "--proof-id");
  const releaseEvidenceOut = valueAfter(args, "--release-evidence-out") ?? valueAfter(args, "--release-out");
  const admission = await admitOmegaRuntimeAdapterAdmission(store, await readJsonFile(admissionPath), {
    source,
    tags: extraTags,
    // Validated before the first registry write, so a refused admission leaves
    // the destination store exactly as it found it.
    ...(releaseEvidenceOut !== undefined ? { require: { releaseEvidence: true } } : {}),
    ...(manifestSource !== undefined ? { manifestSource } : {}),
    ...(readinessSource !== undefined ? { readinessSource } : {}),
    ...(lifecycleSource !== undefined ? { lifecycleSource } : {}),
    ...(invocationSource !== undefined ? { invocationSource } : {}),
    ...(!hasFlag(args, "--no-proof-save")
      ? {
          proofStore: new FileOmegaProofReceiptStore(runtimeAdapterProofStorePath(args)),
          ...(proofRecordId !== undefined ? { proofRecordId } : {}),
          proofSource: valueAfter(args, "--proof-source") ?? source,
          proofMetadata: {
            admissionPath: path.resolve(admissionPath),
            runtimeAdapterStore: storePath
          }
        }
      : {})
  });

  if (releaseEvidenceOut !== undefined) {
    await writeJsonFile(releaseEvidenceOut, admission.releaseEvidence!);
  }

  const payload = {
    action: "runtime-adapter.admit",
    inputPath: path.resolve(admissionPath),
    sourceKind: admission.sourceKind,
    store: storePath,
    adapterId: admission.adapterId,
    providerId: admission.providerId,
    status: admission.status,
    ready: admission.ready,
    checkedAt: admission.checkedAt,
    saved: {
      manifests: admission.manifests.map(omegaRuntimeAdapterManifestRecordToJson),
      readiness: admission.readiness.map(omegaRuntimeAdapterReadinessRecordToJson),
      lifecycle: admission.lifecycle.map(omegaRuntimeAdapterLifecycleRecordToJson),
      invocations: admission.invocations.map(omegaRuntimeAdapterInvocationRecordToJson)
    },
    counts: admission.counts,
    ...(releaseEvidenceOut !== undefined ? { releaseEvidenceOut: path.resolve(releaseEvidenceOut) } : {}),
    ...(admission.releaseEvidence !== undefined && (releaseEvidenceOut === undefined || hasFlag(args, "--include-release-evidence"))
      ? { releaseEvidence: admission.releaseEvidence }
      : {}),
    ...(admission.proofRecord !== undefined
      ? {
          proofStore: runtimeAdapterProofStorePath(args),
          proofRecord: omegaProofReceiptRecordToJson(admission.proofRecord)
        }
      : {}),
    ...(admission.summary !== undefined ? { summary: admission.summary } : {})
  };

  if (hasFlag(args, "--json")) {
    writeJson(io, payload);
  } else {
    io.stdout.write(`Runtime adapter admission saved: ${payload.adapterId ?? "unknown"}\n`);
    io.stdout.write(`Store: ${storePath}\n`);
    io.stdout.write(`Manifests: ${admission.counts.manifests}; readiness: ${admission.counts.readiness}; lifecycle: ${admission.counts.lifecycle}; invocations: ${admission.counts.invocations}\n`);
    if (admission.proofRecord !== undefined) {
      io.stdout.write(`Proof receipt: ${admission.proofRecord.id}\n`);
    }
    if (releaseEvidenceOut !== undefined) {
      io.stdout.write(`Release evidence: ${releaseEvidenceOut}\n`);
    }
  }
  return admission.ready === false && !hasFlag(args, "--allow-failed") ? 1 : 0;
}

async function listRuntimeAdapterManifests(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const records = await store.listManifests(runtimeAdapterManifestFilterFromArgs(args));
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.list",
      store: storePath,
      records: records.map(omegaRuntimeAdapterManifestRecordToJson)
    });
  } else {
    io.stdout.write(`Runtime adapters: ${records.length}\n`);
    for (const record of records) {
      io.stdout.write(`- ${record.id} ${record.adapterId} ${record.adapterKind} ${record.createdAt}\n`);
    }
  }
  return 0;
}

async function getRuntimeAdapterManifest(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const id = valueAfter(args, "--id") ?? valueAfter(args, "--adapter-id") ?? positional(args)[0];
  if (id === undefined) {
    throw new Error("Usage: omega runtime-adapter get <recordId|adapterId> [--store .omega/runtime-adapters.json] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const record = await store.getManifest(id);
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, { action: "runtime-adapter.get", store: maskEchoedField(storePath), id: maskEchoedField(id), found: false });
    } else {
      io.stdout.write(`Runtime adapter not found: ${maskEchoedValue(id)}\n`);
    }
    return 1;
  }
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.get",
      store: storePath,
      id,
      found: true,
      record: omegaRuntimeAdapterManifestRecordToJson(record)
    });
  } else {
    io.stdout.write(`${record.adapterId}: ${record.manifest.name} (${record.adapterKind})\n`);
  }
  return 0;
}

async function checkRuntimeAdapterReadiness(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const manifest = await runtimeAdapterManifestForReadiness(args, store);
  const readiness = createOmegaRuntimeAdapterReadiness(manifest, runtimeAdapterReadinessOptionsFromArgs(args));
  const shouldSave = hasFlag(args, "--save") || hasFlag(args, "--record");
  const recordId = valueAfter(args, "--id") ?? valueAfter(args, "--record-id");
  const record = shouldSave
    ? await store.saveReadiness({
        readiness,
        ...(recordId !== undefined ? { id: recordId } : {}),
        ...(valueAfter(args, "--source") !== undefined ? { source: valueAfter(args, "--source")! } : {}),
        tags: valuesAfter(args, "--tag")
      })
    : undefined;
  const payload = {
    action: "runtime-adapter.check",
    store: storePath,
    readiness,
    ...(record !== undefined ? { record: omegaRuntimeAdapterReadinessRecordToJson(record) } : {})
  };
  if (hasFlag(args, "--json")) {
    writeJson(io, payload);
  } else {
    io.stdout.write(`${readiness.ready ? "Runtime adapter ready" : "Runtime adapter not ready"}: ${readiness.summary}\n`);
    if (record !== undefined) {
      io.stdout.write(`Record: ${record.id}\n`);
    }
  }
  return readiness.ready ? 0 : 1;
}

async function listRuntimeAdapterReadiness(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const records = await store.listReadiness(runtimeAdapterReadinessFilterFromArgs(args));
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.readiness-list",
      store: storePath,
      records: records.map(omegaRuntimeAdapterReadinessRecordToJson)
    });
  } else {
    io.stdout.write(`Runtime adapter readiness records: ${records.length}\n`);
    for (const record of records) {
      io.stdout.write(`- ${record.id} ${record.adapterId} ${record.status} ${record.checkedAt}\n`);
    }
  }
  return 0;
}

async function getRuntimeAdapterReadiness(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const id = valueAfter(args, "--id") ?? valueAfter(args, "--record-id") ?? positional(args)[0];
  if (id === undefined) {
    throw new Error("Usage: omega runtime-adapter readiness-get <recordId> [--store .omega/runtime-adapters.json] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const record = await store.getReadiness(id);
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, { action: "runtime-adapter.readiness-get", store: maskEchoedField(storePath), id: maskEchoedField(id), found: false });
    } else {
      io.stdout.write(`Runtime adapter readiness not found: ${maskEchoedValue(id)}\n`);
    }
    return 1;
  }
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.readiness-get",
      store: storePath,
      id,
      found: true,
      record: omegaRuntimeAdapterReadinessRecordToJson(record)
    });
  } else {
    io.stdout.write(`${record.adapterId}: ${record.status} (${record.checkedAt})\n`);
  }
  return 0;
}

async function latestRuntimeAdapterReadiness(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const adapterId = valueAfter(args, "--adapter-id") ?? positional(args)[0];
  if (adapterId === undefined) {
    throw new Error("Usage: omega runtime-adapter readiness-latest <adapterId> [--store .omega/runtime-adapters.json] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const record = await store.latestReadiness(adapterId);
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, { action: "runtime-adapter.readiness-latest", store: maskEchoedField(storePath), adapterId: maskEchoedField(adapterId), found: false });
    } else {
      io.stdout.write(`Runtime adapter readiness not found: ${maskEchoedValue(adapterId)}\n`);
    }
    return 1;
  }
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.readiness-latest",
      store: storePath,
      adapterId,
      found: true,
      record: omegaRuntimeAdapterReadinessRecordToJson(record)
    });
  } else {
    io.stdout.write(`${record.adapterId}: ${record.status} (${record.checkedAt})\n`);
  }
  return 0;
}

async function recordRuntimeAdapterLifecycle(
  args: readonly string[],
  io: RuntimeAdapterCommandIo,
  actionStatus?: OmegaRuntimeAdapterLifecycleStatus
): Promise<number> {
  const adapterId = valueAfter(args, "--adapter-id") ?? positional(args)[0];
  if (adapterId === undefined) {
    throw new Error("Usage: omega runtime-adapter review <adapterId> --status proposed|accepted|rejected|promoted|retired [--reason text] [--json]");
  }
  const status = actionStatus ?? runtimeAdapterLifecycleStatusFromValue(valueAfter(args, "--status") ?? positional(args)[1]);
  if (status === undefined) {
    throw new Error("Runtime adapter lifecycle review requires --status proposed|accepted|rejected|promoted|retired.");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const manifest = await store.getManifest(adapterId);
  if (manifest === undefined) {
    throw new Error(`Runtime adapter manifest not found: ${adapterId}`);
  }
  const lifecycle = createOmegaRuntimeAdapterLifecycle(cleanObject({
    adapterId: manifest.adapterId,
    status,
    reviewedAt: valueAfter(args, "--reviewed-at") ?? valueAfter(args, "--at"),
    reviewerId: valueAfter(args, "--reviewer-id") ?? valueAfter(args, "--reviewer") ?? valueAfter(args, "--actor"),
    reason: valueAfter(args, "--reason"),
    readinessRef: valueAfter(args, "--readiness-ref"),
    invocationRefs: valuesAfter(args, "--invocation-ref"),
    evidenceRefs: valuesAfter(args, "--evidence-ref"),
    policyRefs: valuesAfter(args, "--policy-ref"),
    rollbackRef: valueAfter(args, "--rollback-ref"),
    expiresAt: valueAfter(args, "--expires-at"),
    metadata: runtimeAdapterInvocationUpdateMetadataFromArgs(args)
  }) as unknown as Parameters<typeof createOmegaRuntimeAdapterLifecycle>[0]);
  const recordId = valueAfter(args, "--id") ?? valueAfter(args, "--record-id");
  const record = await store.saveLifecycle(cleanObject({
    lifecycle,
    ...(recordId !== undefined ? { id: recordId } : {}),
    source: valueAfter(args, "--source") ?? "cli",
    createdAt: valueAfter(args, "--created-at"),
    tags: valuesAfter(args, "--tag")
  }) as unknown as Parameters<FileOmegaRuntimeAdapterRegistry["saveLifecycle"]>[0]);
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.lifecycle-record",
      store: storePath,
      adapterId: manifest.adapterId,
      record: omegaRuntimeAdapterLifecycleRecordToJson(record)
    });
  } else {
    io.stdout.write(`Runtime adapter lifecycle ${record.status}: ${record.id}\n`);
    io.stdout.write(`Adapter: ${record.adapterId}\n`);
  }
  return 0;
}

async function listRuntimeAdapterLifecycle(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const records = await store.listLifecycle(runtimeAdapterLifecycleFilterFromArgs(args));
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.lifecycle-list",
      store: storePath,
      records: records.map(omegaRuntimeAdapterLifecycleRecordToJson)
    });
  } else {
    io.stdout.write(`Runtime adapter lifecycle records: ${records.length}\n`);
    for (const record of records) {
      io.stdout.write(`- ${record.id} ${record.adapterId} ${record.status} ${record.reviewedAt}\n`);
    }
  }
  return 0;
}

async function getRuntimeAdapterLifecycle(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const id = valueAfter(args, "--id") ?? valueAfter(args, "--record-id") ?? positional(args)[0];
  if (id === undefined) {
    throw new Error("Usage: omega runtime-adapter lifecycle-get <recordId> [--store .omega/runtime-adapters.json] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const record = await store.getLifecycle(id);
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, { action: "runtime-adapter.lifecycle-get", store: maskEchoedField(storePath), id: maskEchoedField(id), found: false });
    } else {
      io.stdout.write(`Runtime adapter lifecycle not found: ${maskEchoedValue(id)}\n`);
    }
    return 1;
  }
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.lifecycle-get",
      store: storePath,
      id,
      found: true,
      record: omegaRuntimeAdapterLifecycleRecordToJson(record)
    });
  } else {
    io.stdout.write(`${record.adapterId}: ${record.status} (${record.reviewedAt})\n`);
  }
  return 0;
}

async function latestRuntimeAdapterLifecycle(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const adapterId = valueAfter(args, "--adapter-id") ?? positional(args)[0];
  if (adapterId === undefined) {
    throw new Error("Usage: omega runtime-adapter lifecycle-latest <adapterId> [--store .omega/runtime-adapters.json] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const record = await store.latestLifecycle(adapterId);
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, { action: "runtime-adapter.lifecycle-latest", store: maskEchoedField(storePath), adapterId: maskEchoedField(adapterId), found: false });
    } else {
      io.stdout.write(`Runtime adapter lifecycle not found: ${maskEchoedValue(adapterId)}\n`);
    }
    return 1;
  }
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.lifecycle-latest",
      store: storePath,
      adapterId,
      found: true,
      record: omegaRuntimeAdapterLifecycleRecordToJson(record)
    });
  } else {
    io.stdout.write(`${record.adapterId}: ${record.status} (${record.reviewedAt})\n`);
  }
  return 0;
}

async function invokeRuntimeAdapter(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const adapterId = valueAfter(args, "--adapter-id") ?? positional(args)[0];
  if (adapterId === undefined) {
    throw new Error("Usage: omega runtime-adapter invoke <adapterId> --objective \"...\" [--operation workflow_run] [--input text] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const manifestRecord = await store.getManifest(adapterId);
  if (manifestRecord === undefined) {
    throw new Error(`Runtime adapter manifest not found: ${adapterId}`);
  }
  // Retirement is a dispatch boundary: refuse BEFORE any network call and before
  // any invocation record is written. A refused dispatch is not a failed attempt.
  const lifecycle = await store.latestLifecycle(manifestRecord.adapterId);
  try {
    assertRuntimeAdapterDispatchAllowed({
      adapterId: manifestRecord.adapterId,
      ...(lifecycle !== undefined
        ? { lifecycle: cleanObject({ id: lifecycle.id, status: lifecycle.status, reason: lifecycle.lifecycle.reason, reviewedAt: lifecycle.lifecycle.reviewedAt }) as unknown as { status: typeof lifecycle.status } }
        : {})
    });
  } catch (error) {
    if (!isRuntimeAdapterDispatchRefusedError(error)) {
      throw error;
    }
    if (hasFlag(args, "--json")) {
      writeJson(io, {
        action: "runtime-adapter.invoke",
        store: maskEchoedField(storePath),
        adapterId: maskEchoedField(manifestRecord.adapterId),
        ...error.toReceipt(), reason: maskCaughtErrorText(error, error.message)
      });
    } else {
      (io.stderr ?? io.stdout).write(`${maskCaughtErrorText(error, error.message)}\n`);
    }
    return 1;
  }
  if (!hasFlag(args, "--allow-unready")) {
    const readiness = await store.latestReadiness(manifestRecord.adapterId);
    if (readiness === undefined) {
      throw new Error(`Runtime adapter readiness not found for ${manifestRecord.adapterId}. Run omega runtime-adapter check first or pass --allow-unready.`);
    }
    if (!readiness.ready) {
      throw new Error(`Runtime adapter ${manifestRecord.adapterId} is not ready: ${readiness.status}. Pass --allow-unready to dispatch anyway.`);
    }
  }
  const objective = valueAfter(args, "--objective") ?? valueAfter(args, "--task") ?? positional(args).slice(1).join(" ");
  if (!objective.trim()) {
    throw new Error("Runtime adapter invocation requires --objective.");
  }
  const input = await runtimeAdapterInvocationInputFromArgs(args);
  const headers = runtimeAdapterInvocationHeadersFromArgs(args);
  const dispatch = await dispatchOmegaRuntimeAdapterBridge(manifestRecord.manifest, cleanObject({
    id: valueAfter(args, "--id") ?? valueAfter(args, "--invocation-id"),
    operation: runtimeAdapterCapabilityFromValue(valueAfter(args, "--operation")) ?? defaultInvocationOperation(manifestRecord.manifest),
    objective,
    conversationId: valueAfter(args, "--conversation-id"),
    input,
    expectedEvidence: valuesAfter(args, "--expected-evidence-ref"),
    metadata: cleanObject({
      source: "omega-cli",
      actor: valueAfter(args, "--actor")
    })
  }) as unknown as Parameters<typeof dispatchOmegaRuntimeAdapterBridge>[1], cleanObject({
    endpoint: valueAfter(args, "--endpoint"),
    timeoutMs: optionalNonNegativeInt(valueAfter(args, "--timeout-ms"), "--timeout-ms"),
    headers,
    credentialProvider: runtimeAdapterCredentialProviderFromArgs(args, manifestRecord.manifest)
  }) as unknown as Parameters<typeof dispatchOmegaRuntimeAdapterBridge>[2]);
  if (dispatch.response.blocked === true) {
    // Blocked locally (a required credential did not resolve), so the runtime was never contacted.
    // Saving the bridge's synthetic "failed" invocation would record an attempt that never happened
    // and make invocation-latest report it; record nothing and fail instead (same contract as
    // invocation-poll, F-054).
    const hint = `Runtime adapter invocation was blocked before contacting the runtime: a required credential could not be resolved. Nothing was recorded. Pass --resolve-credentials (environment), --credential-env-prefix <PREFIX>, or --credential-provider-url <url>.`;
    if (hasFlag(args, "--json")) {
      writeJson(io, {
        action: "runtime-adapter.invoke",
        store: maskEchoedField(storePath),
        adapterId: maskEchoedField(manifestRecord.adapterId),
        blocked: true,
        saved: false,
        hint,
        request: dispatch.request,
        response: dispatch.response
      });
    } else {
      (io.stderr ?? io.stdout).write(`${hint}\n`);
    }
    return 1;
  }
  const record = await store.saveInvocation({
    invocation: dispatch.invocation,
    source: valueAfter(args, "--source") ?? "cli",
    tags: valuesAfter(args, "--tag")
  });
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.invoke",
      store: storePath,
      adapterId: manifestRecord.adapterId,
      request: dispatch.request,
      response: dispatch.response,
      record: omegaRuntimeAdapterInvocationRecordToJson(record)
    });
  } else {
    io.stdout.write(`Runtime adapter invocation ${record.status}: ${record.id}\n`);
    io.stdout.write(`Adapter: ${record.adapterId}\n`);
    io.stdout.write(`Operation: ${record.operation}\n`);
  }
  return record.status === "failed" || record.status === "cancelled" || record.status === "timed_out" ? 1 : 0;
}

async function listRuntimeAdapterInvocations(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const records = await store.listInvocations(runtimeAdapterInvocationFilterFromArgs(args));
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.invocation-list",
      store: storePath,
      records: records.map(omegaRuntimeAdapterInvocationRecordToJson)
    });
  } else {
    io.stdout.write(`Runtime adapter invocation records: ${records.length}\n`);
    for (const record of records) {
      io.stdout.write(`- ${record.id} ${record.adapterId} ${record.operation} ${record.status} ${record.startedAt}\n`);
    }
  }
  return 0;
}

async function updateRuntimeAdapterInvocation(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const id = valueAfter(args, "--id") ?? valueAfter(args, "--record-id") ?? valueAfter(args, "--invocation-id") ?? positional(args)[0];
  if (id === undefined) {
    throw new Error("Usage: omega runtime-adapter invocation-update <recordId|invocationId> --status running|succeeded|failed [--output text] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const matched = await store.getInvocation(id);
  if (matched === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, { action: "runtime-adapter.invocation-update", store: maskEchoedField(storePath), id: maskEchoedField(id), found: false });
    } else {
      io.stdout.write(`Runtime adapter invocation not found: ${maskEchoedValue(id)}\n`);
    }
    return 1;
  }
  const current = await store.getInvocation(matched.invocation.id) ?? matched;
  const status = runtimeAdapterInvocationStatusFromValue(valueAfter(args, "--status"));
  const output = await runtimeAdapterInvocationOutputFromArgs(args);
  const artifactRefs = valuesAfter(args, "--artifact-ref");
  const traceRefs = valuesAfter(args, "--trace-ref");
  const expectedEvidence = valuesAfter(args, "--expected-evidence-ref");
  const completedAt = valueAfter(args, "--completed-at");
  const metadata = runtimeAdapterInvocationUpdateMetadataFromArgs(args);
  if (
    status === undefined
    && output === undefined
    && artifactRefs.length === 0
    && traceRefs.length === 0
    && expectedEvidence.length === 0
    && completedAt === undefined
    && metadata === undefined
  ) {
    throw new Error("Runtime adapter invocation update requires --status, --output, --trace-ref, --artifact-ref, --expected-evidence-ref, --completed-at, or --metadata-json.");
  }
  const invocation = createOmegaRuntimeAdapterInvocationStatusUpdate(current.invocation, cleanObject({
    status,
    output,
    artifactRefs: artifactRefs.length > 0 ? artifactRefs : undefined,
    traceRefs: traceRefs.length > 0 ? traceRefs : undefined,
    expectedEvidence: expectedEvidence.length > 0 ? expectedEvidence : undefined,
    completedAt,
    metadata,
    updatedAt: valueAfter(args, "--updated-at") ?? valueAfter(args, "--at")
  }) as unknown as Parameters<typeof createOmegaRuntimeAdapterInvocationStatusUpdate>[1]);
  const record = await store.saveInvocation(cleanObject({
    invocation,
    source: valueAfter(args, "--source") ?? current.source ?? "cli",
    createdAt: valueAfter(args, "--created-at") ?? valueAfter(args, "--updated-at") ?? valueAfter(args, "--at") ?? runtimeAdapterInvocationUpdatedAt(invocation),
    tags: [
      "status-update",
      ...current.tags.filter((tag) =>
        tag !== "runtime-adapter"
        && tag !== "invocation"
        && tag !== current.adapterId
        && tag !== current.operation
        && !RUNTIME_ADAPTER_INVOCATION_STATUSES.includes(tag as OmegaRuntimeAdapterInvocationStatus)
      ),
      ...valuesAfter(args, "--tag")
    ]
  }) as unknown as Parameters<FileOmegaRuntimeAdapterRegistry["saveInvocation"]>[0]);
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.invocation-update",
      store: storePath,
      id,
      found: true,
      previousRecord: omegaRuntimeAdapterInvocationRecordToJson(current),
      record: omegaRuntimeAdapterInvocationRecordToJson(record)
    });
  } else {
    io.stdout.write(`Runtime adapter invocation updated: ${record.id}\n`);
    io.stdout.write(`Invocation: ${record.invocation.id}\n`);
    io.stdout.write(`Status: ${record.status}\n`);
  }
  return 0;
}

async function pollRuntimeAdapterInvocation(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const id = valueAfter(args, "--id") ?? valueAfter(args, "--record-id") ?? valueAfter(args, "--invocation-id") ?? positional(args)[0];
  if (id === undefined) {
    throw new Error("Usage: omega runtime-adapter invocation-poll <recordId|invocationId> [--status-endpoint https://runtime/status/{invocationId}] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const matched = await store.getInvocation(id);
  if (matched === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, { action: "runtime-adapter.invocation-poll", store: maskEchoedField(storePath), id: maskEchoedField(id), found: false });
    } else {
      io.stdout.write(`Runtime adapter invocation not found: ${maskEchoedValue(id)}\n`);
    }
    return 1;
  }
  const current = await store.getInvocation(matched.invocation.id) ?? matched;
  const manifestRecord = await store.getManifest(current.adapterId);
  if (manifestRecord === undefined) {
    throw new Error(`Runtime adapter manifest not found for invocation ${current.invocation.id}: ${current.adapterId}`);
  }
  const poll = await pollOmegaRuntimeAdapterInvocationStatus(manifestRecord.manifest, current.invocation, cleanObject({
    endpoint: valueAfter(args, "--status-endpoint") ?? valueAfter(args, "--poll-endpoint") ?? valueAfter(args, "--endpoint"),
    method: runtimeAdapterStatusPollMethodFromValue(valueAfter(args, "--method")),
    timeoutMs: optionalNonNegativeInt(valueAfter(args, "--timeout-ms"), "--timeout-ms"),
    headers: runtimeAdapterInvocationHeadersFromArgs(args),
    credentialProvider: runtimeAdapterCredentialProviderFromArgs(args, manifestRecord.manifest)
  }) as unknown as Parameters<typeof pollOmegaRuntimeAdapterInvocationStatus>[2]);
  if (poll.response.blocked === true) {
    // Blocked locally (a required credential did not resolve), so the runtime was never asked. Saving
    // the poll's synthetic "failed" invocation would overwrite the runtime's real status with one it
    // never reported; record nothing and fail instead.
    const hint = `Runtime adapter status poll was blocked before contacting the runtime: a required credential could not be resolved. Nothing was recorded; invocation ${current.invocation.id} keeps status ${current.status}. Pass --resolve-credentials (environment), --credential-env-prefix <PREFIX>, or --credential-provider-url <url>.`;
    if (hasFlag(args, "--json")) {
      writeJson(io, {
        action: "runtime-adapter.invocation-poll",
        store: maskEchoedField(storePath),
        id: maskEchoedField(id),
        found: true,
        blocked: true,
        saved: false,
        hint,
        request: poll.request,
        response: poll.response,
        record: omegaRuntimeAdapterInvocationRecordToJson(current)
      });
    } else {
      (io.stderr ?? io.stdout).write(`${maskEchoedSpan(hint)}\n`);
    }
    return 1;
  }
  const record = await store.saveInvocation(cleanObject({
    invocation: poll.invocation,
    source: valueAfter(args, "--source") ?? current.source ?? "cli",
    createdAt: valueAfter(args, "--created-at") ?? valueAfter(args, "--updated-at") ?? valueAfter(args, "--at") ?? runtimeAdapterInvocationUpdatedAt(poll.invocation),
    tags: [
      "status-poll",
      ...current.tags.filter((tag) =>
        tag !== "runtime-adapter"
        && tag !== "invocation"
        && tag !== current.adapterId
        && tag !== current.operation
        && !RUNTIME_ADAPTER_INVOCATION_STATUSES.includes(tag as OmegaRuntimeAdapterInvocationStatus)
      ),
      ...valuesAfter(args, "--tag")
    ]
  }) as unknown as Parameters<FileOmegaRuntimeAdapterRegistry["saveInvocation"]>[0]);
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.invocation-poll",
      store: storePath,
      id,
      found: true,
      request: poll.request,
      response: poll.response,
      previousRecord: omegaRuntimeAdapterInvocationRecordToJson(current),
      record: omegaRuntimeAdapterInvocationRecordToJson(record)
    });
  } else {
    io.stdout.write(`Runtime adapter invocation polled: ${record.id}\n`);
    io.stdout.write(`Invocation: ${record.invocation.id}\n`);
    io.stdout.write(`Status: ${record.status}\n`);
  }
  return 0;
}

async function getRuntimeAdapterInvocation(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const id = valueAfter(args, "--id") ?? valueAfter(args, "--record-id") ?? positional(args)[0];
  if (id === undefined) {
    throw new Error("Usage: omega runtime-adapter invocation-get <recordId> [--store .omega/runtime-adapters.json] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const record = await store.getInvocation(id);
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, { action: "runtime-adapter.invocation-get", store: maskEchoedField(storePath), id: maskEchoedField(id), found: false });
    } else {
      io.stdout.write(`Runtime adapter invocation not found: ${maskEchoedValue(id)}\n`);
    }
    return 1;
  }
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.invocation-get",
      store: storePath,
      id,
      found: true,
      record: omegaRuntimeAdapterInvocationRecordToJson(record)
    });
  } else {
    io.stdout.write(`${record.adapterId}: ${record.operation} ${record.status} (${record.startedAt})\n`);
  }
  return 0;
}

async function latestRuntimeAdapterInvocation(args: readonly string[], io: RuntimeAdapterCommandIo): Promise<number> {
  const adapterId = valueAfter(args, "--adapter-id") ?? positional(args)[0];
  if (adapterId === undefined) {
    throw new Error("Usage: omega runtime-adapter invocation-latest <adapterId> [--store .omega/runtime-adapters.json] [--json]");
  }
  const storePath = runtimeAdapterStorePath(args);
  const store = new FileOmegaRuntimeAdapterRegistry(storePath);
  const record = await store.latestInvocation(adapterId);
  if (record === undefined) {
    if (hasFlag(args, "--json")) {
      writeJson(io, { action: "runtime-adapter.invocation-latest", store: maskEchoedField(storePath), adapterId: maskEchoedField(adapterId), found: false });
    } else {
      io.stdout.write(`Runtime adapter invocation not found: ${maskEchoedValue(adapterId)}\n`);
    }
    return 1;
  }
  if (hasFlag(args, "--json")) {
    writeJson(io, {
      action: "runtime-adapter.invocation-latest",
      store: storePath,
      adapterId,
      found: true,
      record: omegaRuntimeAdapterInvocationRecordToJson(record)
    });
  } else {
    io.stdout.write(`${record.adapterId}: ${record.operation} ${record.status} (${record.startedAt})\n`);
  }
  return 0;
}

function runtimeAdapterAdmissionPath(args: readonly string[]): string {
  const inputPath = valueAfter(args, "--input")
    ?? valueAfter(args, "--file")
    ?? valueAfter(args, "--kit")
    ?? positional(args)[0];
  if (inputPath === undefined) {
    throw new Error("Usage: omega runtime-adapter admit <provider-kit-result.json> [--store .omega/runtime-adapters.json] [--proof-store .omega/proof-receipts.json] [--release-evidence-out release.json] [--json]");
  }
  return inputPath;
}

function runtimeAdapterProofStorePath(args: readonly string[]): string {
  return valueAfter(args, "--proof-store") ?? valueAfter(args, "--proof-receipt-store") ?? ".omega/proof-receipts.json";
}

async function runtimeAdapterManifestForReadiness(
  args: readonly string[],
  store: FileOmegaRuntimeAdapterRegistry
): Promise<OmegaRuntimeAdapterManifest> {
  const manifestPath = optionalRuntimeAdapterManifestPath(args);
  if (manifestPath !== undefined) {
    return runtimeAdapterManifestFromJson(await readJsonFile(manifestPath));
  }
  const adapterId = valueAfter(args, "--adapter-id") ?? positional(args)[0];
  if (adapterId === undefined) {
    throw new Error("Usage: omega runtime-adapter check <manifest.json|adapterId> [--save] [--json]");
  }
  const record = await store.getManifest(adapterId);
  if (record === undefined) {
    throw new Error(`Runtime adapter manifest not found: ${adapterId}`);
  }
  return record.manifest;
}

async function runtimeAdapterManifestFromArgs(args: readonly string[]): Promise<OmegaRuntimeAdapterManifest> {
  return runtimeAdapterManifestFromJson(await readJsonFile(runtimeAdapterManifestPath(args)));
}

function runtimeAdapterManifestFromJson(value: unknown): OmegaRuntimeAdapterManifest {
  const raw = isJsonObject(value) && isJsonObject(value.manifest) ? value.manifest : value;
  if (!isJsonObject(raw)) {
    throw new Error("Runtime adapter manifest must be a JSON object.");
  }
  assertRuntimeAdapterManifestFileDeclares(raw);
  return createOmegaRuntimeAdapterManifest(raw as unknown as CreateOmegaRuntimeAdapterManifestInput);
}

/**
 * The CLI reads a manifest FILE, so it checks what the file declares before the core builder fills
 * defaults. The builder defaults an absent `kind` to hybrid_runtime, `runtimeProtocols` to [custom] and
 * `capabilities` to every capability of the kind (and derives modalities from those), which let a
 * two-field file read "ready" for capabilities it never declared, and a file with no `id` crashed with a
 * TypeError. The builder's defaults stay for programmatic use; `save` and `check <manifest.json>` refuse.
 */
function assertRuntimeAdapterManifestFileDeclares(raw: JsonObject): void {
  const missing: string[] = [];
  if (typeof raw.id !== "string" || raw.id.trim() === "") missing.push("id");
  if (typeof raw.kind !== "string" || raw.kind.trim() === "") missing.push("kind");
  if (!Array.isArray(raw.runtimeProtocols) || raw.runtimeProtocols.length === 0) missing.push("runtimeProtocols");
  if (!Array.isArray(raw.capabilities) || raw.capabilities.length === 0) missing.push("capabilities");
  if (missing.length > 0) {
    throw new Error(
      `Runtime adapter manifest is missing required field(s): ${missing.join(", ")}. ` +
        "Declare them explicitly; save and check do not default them, so a readiness receipt certifies only what the manifest declares."
    );
  }
  if (raw.protocol !== undefined && raw.protocol !== OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL) {
    throw new Error(
      `Runtime adapter manifest protocol must be "${OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL}" when present (got ${JSON.stringify(raw.protocol)}).`
    );
  }
}

function runtimeAdapterReadinessOptionsFromArgs(args: readonly string[]): Parameters<typeof createOmegaRuntimeAdapterReadiness>[1] {
  const options: Mutable<NonNullable<Parameters<typeof createOmegaRuntimeAdapterReadiness>[1]>> = {};
  const checkedAt = valueAfter(args, "--checked-at");
  if (checkedAt !== undefined) options.checkedAt = checkedAt;
  const requiredCapabilities = runtimeAdapterCapabilityValues(args, "--required-capability");
  if (requiredCapabilities.length > 0) options.requiredCapabilities = requiredCapabilities;
  const requiredModalities = modalityValues(args, "--required-modality");
  if (requiredModalities.length > 0) options.requiredModalities = requiredModalities;
  const requiredProtocols = runtimeAdapterProtocolValues(args, "--required-protocol");
  if (requiredProtocols.length > 0) options.requiredProtocols = requiredProtocols;
  const resolvedCredentialRefs = valuesAfter(args, "--resolved-credential-ref");
  if (resolvedCredentialRefs.length > 0) options.resolvedCredentialRefs = resolvedCredentialRefs;
  const resolvedSecretRefs = valuesAfter(args, "--resolved-secret-ref");
  if (resolvedSecretRefs.length > 0) options.resolvedSecretRefs = resolvedSecretRefs;
  const requiredEvidenceRefs = valuesAfter(args, "--required-evidence-ref");
  if (requiredEvidenceRefs.length > 0) options.requiredEvidenceRefs = requiredEvidenceRefs;
  const resolvedEvidenceRefs = valuesAfter(args, "--resolved-evidence-ref");
  if (resolvedEvidenceRefs.length > 0) options.resolvedEvidenceRefs = resolvedEvidenceRefs;
  const rollbackRef = valueAfter(args, "--rollback-ref");
  if (rollbackRef !== undefined) options.rollbackRef = rollbackRef;
  return options;
}

function runtimeAdapterManifestFilterFromArgs(args: readonly string[]): OmegaRuntimeAdapterManifestRecordFilter {
  return cleanObject({
    adapterId: valueAfter(args, "--adapter-id"),
    kind: runtimeAdapterKindFromValue(valueAfter(args, "--kind")),
    runtimeProtocol: runtimeAdapterProtocolFromValue(valueAfter(args, "--runtime-protocol") ?? valueAfter(args, "--protocol")),
    capability: runtimeAdapterCapabilityFromValue(valueAfter(args, "--capability")),
    source: valueAfter(args, "--source"),
    tags: valuesAfter(args, "--tag").length > 0 ? valuesAfter(args, "--tag") : undefined,
    limit: optionalNonNegativeInt(valueAfter(args, "--limit"), "--limit")
  }) as unknown as OmegaRuntimeAdapterManifestRecordFilter;
}

function runtimeAdapterReadinessFilterFromArgs(args: readonly string[]): OmegaRuntimeAdapterReadinessRecordFilter {
  return cleanObject({
    adapterId: valueAfter(args, "--adapter-id"),
    status: runtimeAdapterStatusFromValue(valueAfter(args, "--status")),
    ready: optionalBoolean(valueAfter(args, "--ready"), "--ready"),
    source: valueAfter(args, "--source"),
    tags: valuesAfter(args, "--tag").length > 0 ? valuesAfter(args, "--tag") : undefined,
    limit: optionalNonNegativeInt(valueAfter(args, "--limit"), "--limit")
  }) as unknown as OmegaRuntimeAdapterReadinessRecordFilter;
}

function runtimeAdapterInvocationFilterFromArgs(args: readonly string[]): OmegaRuntimeAdapterInvocationRecordFilter {
  return cleanObject({
    invocationId: valueAfter(args, "--invocation-id"),
    adapterId: valueAfter(args, "--adapter-id"),
    operation: runtimeAdapterCapabilityFromValue(valueAfter(args, "--operation")),
    status: runtimeAdapterInvocationStatusFromValue(valueAfter(args, "--status")),
    source: valueAfter(args, "--source"),
    tags: valuesAfter(args, "--tag").length > 0 ? valuesAfter(args, "--tag") : undefined,
    limit: optionalNonNegativeInt(valueAfter(args, "--limit"), "--limit")
  }) as unknown as OmegaRuntimeAdapterInvocationRecordFilter;
}

function runtimeAdapterLifecycleFilterFromArgs(args: readonly string[]): OmegaRuntimeAdapterLifecycleRecordFilter {
  return cleanObject({
    adapterId: valueAfter(args, "--adapter-id"),
    status: runtimeAdapterLifecycleStatusFromValue(valueAfter(args, "--status")),
    source: valueAfter(args, "--source"),
    tags: valuesAfter(args, "--tag").length > 0 ? valuesAfter(args, "--tag") : undefined,
    limit: optionalNonNegativeInt(valueAfter(args, "--limit"), "--limit")
  }) as unknown as OmegaRuntimeAdapterLifecycleRecordFilter;
}

async function runtimeAdapterInvocationInputFromArgs(args: readonly string[]): Promise<string | undefined> {
  const inputFile = valueAfter(args, "--input-file");
  if (inputFile !== undefined) {
    return readFile(inputFile, "utf8");
  }
  return valueAfter(args, "--input");
}

async function runtimeAdapterInvocationOutputFromArgs(args: readonly string[]): Promise<string | undefined> {
  const outputFile = valueAfter(args, "--output-file");
  if (outputFile !== undefined) {
    return readFile(outputFile, "utf8");
  }
  return valueAfter(args, "--output");
}

function runtimeAdapterInvocationUpdateMetadataFromArgs(args: readonly string[]): JsonObject | undefined {
  const value = valueAfter(args, "--metadata-json");
  if (value === undefined) {
    return undefined;
  }
  const parsed = JSON.parse(value) as unknown;
  if (!isJsonObject(parsed)) {
    throw new Error("--metadata-json must parse to a JSON object.");
  }
  return parsed;
}

function runtimeAdapterInvocationUpdatedAt(invocation: { readonly metadata?: JsonObject }): string | undefined {
  const statusUpdate = invocation.metadata?.statusUpdate;
  if (isJsonObject(statusUpdate) && typeof statusUpdate.updatedAt === "string") {
    return statusUpdate.updatedAt;
  }
  return undefined;
}

function runtimeAdapterInvocationHeadersFromArgs(args: readonly string[]): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const value of valuesAfter(args, "--header")) {
    const separator = value.indexOf(":");
    if (separator <= 0) {
      throw new Error("--header must use Name: Value format.");
    }
    headers[value.slice(0, separator).trim()] = value.slice(separator + 1).trim();
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function runtimeAdapterCredentialProviderFromArgs(
  args: readonly string[],
  manifest: OmegaRuntimeAdapterManifest
): OmegaSecretProvider | undefined {
  const providerUrl = valueAfter(args, "--credential-provider-url") ?? valueAfter(args, "--secret-provider-url");
  const providerId = valueAfter(args, "--credential-provider-id") ?? valueAfter(args, "--secret-provider-id") ?? "environment";
  const shouldResolve = hasFlag(args, "--resolve-credentials")
    || providerUrl !== undefined
    || valueAfter(args, "--credential-env-prefix") !== undefined
    || valueAfter(args, "--secret-env-prefix") !== undefined;
  const hasManifestCredentials = (manifest.credentialBindings?.length ?? 0) > 0 || manifest.requiredCredentialRefs.length > 0;
  if (!shouldResolve || !hasManifestCredentials) {
    return undefined;
  }
  if (providerUrl !== undefined) {
    return createHttpOmegaSecretProvider({
      id: providerId,
      endpoint: providerUrl,
      headers: runtimeAdapterCredentialProviderHeadersFromArgs(args)
    });
  }
  return createEnvironmentOmegaSecretProvider({
    id: providerId,
    prefix: valueAfter(args, "--credential-env-prefix") ?? valueAfter(args, "--secret-env-prefix")
  });
}

function runtimeAdapterCredentialProviderHeadersFromArgs(args: readonly string[]): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  const tokenEnv = valueAfter(args, "--credential-provider-token-env") ?? valueAfter(args, "--secret-provider-token-env");
  if (tokenEnv !== undefined && process.env[tokenEnv] !== undefined) {
    headers.authorization = `Bearer ${process.env[tokenEnv]}`;
  }
  for (const value of valuesAfter(args, "--credential-provider-header")) {
    const separator = value.indexOf(":");
    if (separator <= 0) {
      throw new Error("--credential-provider-header must use Name: Value format.");
    }
    headers[value.slice(0, separator).trim().toLowerCase()] = value.slice(separator + 1).trim();
  }
  return Object.keys(headers).length > 0 ? headers : undefined;
}

function defaultInvocationOperation(manifest: OmegaRuntimeAdapterManifest): OmegaRuntimeAdapterCapability {
  if (manifest.capabilities.includes("workflow_run")) return "workflow_run";
  if (manifest.capabilities.includes("agent_run")) return "agent_run";
  if (manifest.capabilities.includes("tool_call")) return "tool_call";
  return manifest.capabilities[0] ?? "agent_run";
}

function runtimeAdapterStorePath(args: readonly string[]): string {
  return valueAfter(args, "--store") ?? valueAfter(args, "--runtime-adapter-store") ?? ".omega/runtime-adapters.json";
}

function runtimeAdapterManifestPath(args: readonly string[]): string {
  const manifestPath = optionalRuntimeAdapterManifestPath(args);
  if (manifestPath === undefined) {
    throw new Error("Usage: omega runtime-adapter save <manifest.json> [--store .omega/runtime-adapters.json] [--json]");
  }
  return manifestPath;
}

function optionalRuntimeAdapterManifestPath(args: readonly string[]): string | undefined {
  return valueAfter(args, "--manifest")
    ?? valueAfter(args, "--file")
    ?? valueAfter(args, "--input")
    ?? positional(args).find((arg) => arg.endsWith(".json"));
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return readJsonInput(filePath, "omega runtime-adapter");
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  const resolved = path.resolve(filePath);
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function runtimeAdapterCapabilityValues(args: readonly string[], flag: string): OmegaRuntimeAdapterCapability[] {
  return valuesAfter(args, flag).map((value) => requiredRuntimeAdapterCapability(value));
}

function runtimeAdapterProtocolValues(args: readonly string[], flag: string): OmegaRuntimeAdapterProtocol[] {
  return valuesAfter(args, flag).map((value) => requiredRuntimeAdapterProtocol(value));
}

function modalityValues(args: readonly string[], flag: string): Modality[] {
  return valuesAfter(args, flag).map((value) => requiredModality(value));
}

function runtimeAdapterKindFromValue(value: string | undefined): OmegaRuntimeAdapterKind | undefined {
  if (value === undefined) return undefined;
  if (RUNTIME_ADAPTER_KINDS.includes(value as OmegaRuntimeAdapterKind)) return value as OmegaRuntimeAdapterKind;
  throw new Error(`Unsupported runtime adapter kind: ${value}`);
}

function runtimeAdapterProtocolFromValue(value: string | undefined): OmegaRuntimeAdapterProtocol | undefined {
  if (value === undefined) return undefined;
  return requiredRuntimeAdapterProtocol(value);
}

function requiredRuntimeAdapterProtocol(value: string): OmegaRuntimeAdapterProtocol {
  if (RUNTIME_ADAPTER_PROTOCOLS.includes(value as OmegaRuntimeAdapterProtocol)) return value as OmegaRuntimeAdapterProtocol;
  throw new Error(`Unsupported runtime adapter protocol: ${value}`);
}

function runtimeAdapterCapabilityFromValue(value: string | undefined): OmegaRuntimeAdapterCapability | undefined {
  if (value === undefined) return undefined;
  return requiredRuntimeAdapterCapability(value);
}

function requiredRuntimeAdapterCapability(value: string): OmegaRuntimeAdapterCapability {
  if (RUNTIME_ADAPTER_CAPABILITIES.includes(value as OmegaRuntimeAdapterCapability)) return value as OmegaRuntimeAdapterCapability;
  throw new Error(`Unsupported runtime adapter capability: ${value}`);
}

function runtimeAdapterStatusFromValue(value: string | undefined): OmegaRuntimeAdapterStatus | undefined {
  if (value === undefined) return undefined;
  if (RUNTIME_ADAPTER_STATUSES.includes(value as OmegaRuntimeAdapterStatus)) return value as OmegaRuntimeAdapterStatus;
  throw new Error(`Unsupported runtime adapter status: ${value}`);
}

function runtimeAdapterInvocationStatusFromValue(value: string | undefined): OmegaRuntimeAdapterInvocationStatus | undefined {
  if (value === undefined) return undefined;
  if (RUNTIME_ADAPTER_INVOCATION_STATUSES.includes(value as OmegaRuntimeAdapterInvocationStatus)) return value as OmegaRuntimeAdapterInvocationStatus;
  throw new Error(`Unsupported runtime adapter invocation status: ${value}`);
}

function runtimeAdapterLifecycleStatusFromValue(value: string | undefined): OmegaRuntimeAdapterLifecycleStatus | undefined {
  if (value === undefined) return undefined;
  if (RUNTIME_ADAPTER_LIFECYCLE_STATUSES.includes(value as OmegaRuntimeAdapterLifecycleStatus)) return value as OmegaRuntimeAdapterLifecycleStatus;
  throw new Error(`Unsupported runtime adapter lifecycle status: ${value}`);
}

function lifecycleStatusForAction(command: string): OmegaRuntimeAdapterLifecycleStatus {
  if (command === "promote") return "promoted";
  if (command === "accept") return "accepted";
  if (command === "reject") return "rejected";
  if (command === "retire") return "retired";
  throw new Error(`Unsupported runtime adapter lifecycle action: ${command}`);
}

function runtimeAdapterStatusPollMethodFromValue(value: string | undefined): "GET" | "POST" | undefined {
  if (value === undefined) return undefined;
  const normalized = value.toUpperCase();
  if (normalized === "GET" || normalized === "POST") return normalized;
  throw new Error(`Unsupported runtime adapter status poll method: ${value}`);
}

function requiredModality(value: string): Modality {
  if ((MODALITIES as readonly string[]).includes(value)) return value as Modality;
  throw new Error(`Unsupported modality: ${value}`);
}

function optionalNonNegativeInt(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${flag} must be a non-negative integer.`);
  }
  return parsed;
}

function optionalBoolean(value: string | undefined, flag: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === "true" || value === "1" || value === "yes") return true;
  if (value === "false" || value === "0" || value === "no") return false;
  throw new Error(`${flag} must be true or false.`);
}

function positional(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      index += 1;
      continue;
    }
    result.push(arg);
  }
  return result;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function writeJson(io: RuntimeAdapterCommandIo, value: unknown): void {
  io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printRuntimeAdapterHelp(io: RuntimeAdapterCommandIo): void {
  io.stdout.write(`omega runtime-adapter

Commands:
${renderFamilyHelp(RUNTIME_ADAPTER_COMMANDS)}

Runtime adapter records keep external agent, workflow, realtime, UI, and tool runtimes behind Omega-owned manifests, readiness receipts, invocations, traces, evals, rollback, and release gates.
save and check <manifest.json> require the manifest to declare id, kind, runtimeProtocols and capabilities; they are never defaulted, so readiness certifies only declared capabilities. protocol is optional and must be ${OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL} when present.
invoke and invocation-poll resolve the manifest's credentials only with --resolve-credentials, --credential-env-prefix or --credential-provider-url; when a required credential does not resolve they exit 1, contact nothing and record nothing.
`);
}

function cleanObject(value: Record<string, unknown>): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type Mutable<T> = {
  -readonly [Key in keyof T]: T[Key];
};

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedField, maskEchoedSpan, maskEchoedValue } from "./environment-variable-name.js";

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
