import {
  FileAgentMailboxStore,
  FileOmegaDelegatedWorkerAdapterStore,
  agentMailboxDeliveryToJson,
  agentMailboxSessionToJson,
  createOmegaDelegatedWorkerSupervisorPoolReceipt,
  evaluateOmegaDelegatedWorkerSupervisorPoolReceipt,
  omegaDelegatedWorkArtifactRecordToJson,
  omegaDelegatedWorkerAdapterRecordToJson,
  type JsonObject,
  type OmegaDelegatedWorkerAdapterManifest
} from "@omega/core";
import {
  createOmegaCodeWorkerAdapterKitResult,
  omegaCodeWorkerAdapterKitResultToJson
} from "@omega/code-worker-adapter";
import { withDelegatedWorkArtifactStore } from "./delegated-work-artifact-store.js";
import { refuseManifestCarryingLiteralSecrets } from "./adapter-manifest-secret-scan.js";
import { forwardedId } from "./cli-arg-forwarding.js";
import { createPrefixedIdentifier } from "./identifiers.js";

export interface DelegatedWorkCodeWorkerAdmitCommandDeps {
  readonly codeWorkerAdmitValueFlags: readonly string[];
  readonly valueAfter: (args: string[], flag: string) => string | undefined;
  readonly valuesAfter: (args: string[], flag: string) => string[];
  readonly firstPositionalArg: (args: string[], valueFlags?: readonly string[]) => string | undefined;
  readonly hasFlag: (args: string[], flag: string) => boolean;
  readonly optionalFloat: (args: string[], flag: string) => number | undefined;
  readonly cleanCliJson: (value: Record<string, unknown>) => JsonObject;
  readonly uniqueCliStrings: (values: readonly string[]) => string[];
  readonly sanitizeCliId: (value: string) => string;
  readonly writeJson: (value: unknown) => void;
  readonly writeJsonFile: (outputPath: string, value: unknown) => Promise<void>;
  readonly subagentTaskFromArgs: (args: string[]) => Promise<string>;
  readonly delegatedWorkerAdapterStorePath: (args: string[]) => string;
  readonly delegatedWorkStorePath: (args: string[]) => string;
  readonly delegatedWorkMailboxStorePath: (args: string[]) => string;
  readonly delegatedWorkCodeWorkerManifestFromArgs: (
    args: string[],
    manifestPath: string | undefined
  ) => Promise<OmegaDelegatedWorkerAdapterManifest>;
  readonly delegatedWorkMailboxRun: (args: string[]) => Promise<number>;
}

/**
 * Throw when the manifest carries any `--redaction-secret` / `--forbidden-substring` value. Same match as the
 * kit's no_forbidden_substrings gate (trimmed, non-empty values against the JSON-serialized manifest); the
 * message never repeats the value.
 */
function refuseManifestCarryingRedactionValues(
  manifest: OmegaDelegatedWorkerAdapterManifest,
  values: readonly string[],
  refusal: string
): void {
  const serialized = JSON.stringify(manifest);
  const leaked = new Set(values.map((value) => value.trim()).filter((value) => value.length > 0 && serialized.includes(value)));
  if (leaked.size > 0) {
    throw new Error(
      `${refusal} (${leaked.size} --redaction-secret/--forbidden-substring value${leaked.size === 1 ? "" : "s"} appear${leaked.size === 1 ? "s" : ""} in the adapter manifest; remove ${leaked.size === 1 ? "it" : "them"} from the manifest).`
    );
  }
}

/** The admit command's own usage, for both of its refusals. */
export const CODE_WORKER_ADMIT_USAGE =
  "Usage: omega delegated-work code-worker-admit <adapter-manifest.json>|--adapter-id <id> (--task \"...\"|--task-file <path|->) [--json]";

export async function delegatedWorkCodeWorkerAdmitCommand(
  args: string[],
  deps: DelegatedWorkCodeWorkerAdmitCommandDeps
): Promise<number> {
  const {
    codeWorkerAdmitValueFlags,
    valueAfter,
    valuesAfter,
    firstPositionalArg,
    hasFlag,
    optionalFloat,
    cleanCliJson,
    uniqueCliStrings,
    sanitizeCliId,
    writeJson,
    writeJsonFile,
    subagentTaskFromArgs,
    delegatedWorkerAdapterStorePath,
    delegatedWorkStorePath,
    delegatedWorkMailboxStorePath,
    delegatedWorkCodeWorkerManifestFromArgs,
    delegatedWorkMailboxRun
  } = deps;

  if (valueAfter(args, "--task") === undefined && valueAfter(args, "--task-file") === undefined) {
    throw new Error(CODE_WORKER_ADMIT_USAGE);
  }
  const task = await subagentTaskFromArgs(args);
  const adapterStorePath = delegatedWorkerAdapterStorePath(args);
  const delegatedWorkStorePathValue = delegatedWorkStorePath(args);
  const mailboxStorePath = delegatedWorkMailboxStorePath(args);
  const subagentSessionStorePath = valueAfter(args, "--subagent-session-store") ??
    valueAfter(args, "--session-store") ??
    ".omega/subagent-sessions.json";
  const adapterStore = new FileOmegaDelegatedWorkerAdapterStore(adapterStorePath);
  const mailboxStore = new FileAgentMailboxStore(mailboxStorePath);
  const existingAdapterRecordId = valueAfter(args, "--adapter-id") ?? valueAfter(args, "--worker-adapter-id");
  const manifestPath = existingAdapterRecordId === undefined
    ? valueAfter(args, "--adapter") ??
      valueAfter(args, "--manifest") ??
      valueAfter(args, "--adapter-manifest") ??
      firstPositionalArg(args, codeWorkerAdmitValueFlags)
    : undefined;
  if (existingAdapterRecordId === undefined && manifestPath === undefined && !hasFlag(args, "--stdin")) {
    throw new Error(CODE_WORKER_ADMIT_USAGE);
  }
  // The redaction values the kit's no_forbidden_substrings gate checks at the end. A manifest that carries one
  // is refused HERE, before anything is written or run: the gate would fail it anyway, but only after the
  // adapter record (secret included) had been saved to the adapter store and the worker had run.
  const redactionValues = [...valuesAfter(args, "--redaction-secret"), ...valuesAfter(args, "--forbidden-substring")];
  const manifestInput = existingAdapterRecordId === undefined
    ? await delegatedWorkCodeWorkerManifestFromArgs(args, manifestPath)
    : undefined;
  if (manifestInput !== undefined) {
    refuseManifestCarryingRedactionValues(manifestInput, redactionValues, "Adapter manifest contains a redaction secret; nothing was saved");
    // Without --redaction-secret the check above knows no values, so also refuse what LOOKS like a
    // literal credential (a secret-named flag's value, a secret-named field, a provider-key shape).
    refuseManifestCarryingLiteralSecrets(manifestInput, valuesAfter(args, "--allow-literal"));
  }
  const adapterRecord = existingAdapterRecordId !== undefined
    ? await adapterStore.get(existingAdapterRecordId)
    : await adapterStore.save({
        ...(valueAfter(args, "--adapter-record-id") !== undefined ? { id: valueAfter(args, "--adapter-record-id")! } : {}),
        manifest: manifestInput!,
        source: valueAfter(args, "--adapter-source") ?? valueAfter(args, "--source") ?? "omega-cli:delegated-work-code-worker-admit",
        tags: uniqueCliStrings([
          "code-worker-adapter",
          "code-worker-admission",
          ...valuesAfter(args, "--adapter-tag"),
          ...valuesAfter(args, "--tag")
        ]),
        metadata: {
          source: "omega-cli",
          surface: "delegated-work-code-worker-admit"
        }
      });
  if (adapterRecord === undefined) {
    throw new Error(`Delegated worker adapter record not found: ${existingAdapterRecordId}`);
  }
  const manifest = adapterRecord.manifest;
  if (manifestInput === undefined) {
    refuseManifestCarryingRedactionValues(
      manifest,
      redactionValues,
      `Adapter record ${adapterRecord.id} manifest contains a redaction secret; nothing was saved or run`
    );
  }
  const now = new Date().toISOString();
  const workerId = valueAfter(args, "--worker") ?? valueAfter(args, "--worker-id") ?? valueAfter(args, "--to") ?? "agent:code-worker";
  const mainId = valueAfter(args, "--from") ?? valueAfter(args, "--from-id") ?? valueAfter(args, "--supervisor") ?? "agent:main";
  const taskId = valueAfter(args, "--work-item-id") ?? valueAfter(args, "--task-id") ?? `code-worker-admission-${sanitizeCliId(manifest.adapterId)}`;
  const sessionId = valueAfter(args, "--session-id") ??
    createPrefixedIdentifier(`code_worker_admission_${sanitizeCliId(manifest.adapterId)}`);
  const deliveryId = valueAfter(args, "--delivery-id") ??
    `delivery_${sanitizeCliId(sessionId)}_${sanitizeCliId(taskId)}`;
  const adapterRecordRef = `omega://delegated-worker-adapter-records/${adapterRecord.id}`;
  const session = await mailboxStore.saveSession({
    id: sessionId,
    objective: valueAfter(args, "--objective") ?? `Admit code worker adapter ${manifest.adapterId}.`,
    createdAt: now,
    updatedAt: now,
    taskId,
    participants: [
      { role: "main", endpoint: { id: mainId, kind: "agent" }, required: true },
      { role: "worker", endpoint: { id: workerId, kind: "subagent" }, required: true }
    ],
    evidenceRefs: uniqueCliStrings([adapterRecordRef, ...valuesAfter(args, "--evidence-ref")]),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-code-worker-admit",
      workerAdapterRecordId: adapterRecord.id,
      workerAdapterId: manifest.adapterId
    }
  });
  const delivery = await mailboxStore.appendDelivery({
    id: deliveryId,
    sessionId: session.id,
    createdAt: now,
    message: {
      id: valueAfter(args, "--message-id") ?? `message_${sanitizeCliId(deliveryId)}`,
      from: { id: mainId, kind: "agent" },
      to: { id: workerId, kind: "subagent" },
      intent: "delegation",
      taskId,
      content: task,
      timestamp: now,
      metadata: {
        workerAdapterRecordId: adapterRecord.id,
        workerAdapterId: manifest.adapterId,
        workerAdapterRouteSource: "code_worker_admission"
      }
    },
    requiresAck: true,
    evidenceRefs: uniqueCliStrings([adapterRecordRef, ...valuesAfter(args, "--evidence-ref")]),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-code-worker-admit",
      workerAdapterRecordId: adapterRecord.id,
      workerAdapterId: manifest.adapterId
    }
  });
  const beforeRecords = await withDelegatedWorkArtifactStore(delegatedWorkStorePathValue, (store) => store.list());
  const beforeRecordIds = new Set(beforeRecords.map((record) => record.id));
  const mailboxRunCode = await delegatedWorkMailboxRun([
    session.id,
    "--to",
    forwardedId(workerId),
    "--adapter-id",
    forwardedId(adapterRecord.id),
    "--adapter-store",
    adapterStorePath,
    "--mailbox-store",
    mailboxStorePath,
    "--store",
    delegatedWorkStorePathValue,
    "--subagent-session-store",
    subagentSessionStorePath,
    "--max-deliveries",
    "1",
    "--quiet",
    "--continue-on-failure",
    "--plan-id",
    forwardedId(valueAfter(args, "--plan-id") ?? "code-worker-admission"),
    "--work-item-id",
    forwardedId(taskId),
    "--tag",
    "code-worker-admission",
    "--ack-evidence-ref",
    adapterRecordRef,
    ...valuesAfter(args, "--arg").flatMap((value) => ["--arg", value]),
    ...valuesAfter(args, "--pass-env").flatMap((value) => ["--pass-env", value]),
    ...(hasFlag(args, "--inherit-env") ? ["--inherit-env"] : []),
    ...(valueAfter(args, "--cwd") !== undefined ? ["--cwd", valueAfter(args, "--cwd")!] : []),
    ...(valueAfter(args, "--timeout-ms") !== undefined ? ["--timeout-ms", valueAfter(args, "--timeout-ms")!] : []),
    ...(valueAfter(args, "--task-delivery") !== undefined ? ["--task-delivery", valueAfter(args, "--task-delivery")!] : [])
  ]);
  const afterRecords = await withDelegatedWorkArtifactStore(delegatedWorkStorePathValue, (store) => store.list());
  const workerRecords = afterRecords.filter((record) => !beforeRecordIds.has(record.id) && record.kind === "delegated_work_session");
  const finalSnapshot = await mailboxStore.snapshot(session.id);
  const finalDelivery = finalSnapshot.deliveries.find((item) => item.id === delivery.id) ?? delivery;
  const delegatedWorkRecordIds = workerRecords.map((record) => record.id);
  const poolReceipt = createOmegaDelegatedWorkerSupervisorPoolReceipt(cleanCliJson({
    ...(valueAfter(args, "--receipt-id") !== undefined ? { receiptId: valueAfter(args, "--receipt-id")! } : {}),
    poolId: valueAfter(args, "--pool-id") ?? `code-worker-admission-${sanitizeCliId(manifest.adapterId)}`,
    windowStartedAt: now,
    windowEndedAt: new Date().toISOString(),
    supervisor: { id: mainId, kind: "agent" },
    planId: valueAfter(args, "--plan-id") ?? "code-worker-admission",
    sessionId: session.id,
    workerExecutionMode: "sequential",
    workerConcurrency: 1,
    workers: [
      {
        workerId,
        adapterRecordId: adapterRecord.id,
        roles: [...manifest.roles],
        capabilityRefs: [...manifest.capabilityRefs],
        deliveryIds: [delivery.id],
        delegatedWorkRecordIds,
        attempts: 1,
        processed: delegatedWorkRecordIds.length,
        acknowledged: finalDelivery.acknowledgement !== undefined ? 1 : 0,
        pending: finalDelivery.acknowledgement === undefined ? 1 : 0,
        failed: mailboxRunCode === 0 ? 0 : 1,
        exitCode: mailboxRunCode
      }
    ],
    deliveryIds: [delivery.id],
    delegatedWorkRecordIds,
    evidenceRefs: delegatedWorkRecordIds.map((recordId) => `omega://delegated-work-artifact-records/${recordId}`),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-code-worker-admit",
      workerAdapterRecordId: adapterRecord.id,
      workerAdapterId: manifest.adapterId
    }
  }) as unknown as Parameters<typeof createOmegaDelegatedWorkerSupervisorPoolReceipt>[0]);
  const poolRecord = await withDelegatedWorkArtifactStore(delegatedWorkStorePathValue, (store) => store.save({
    ...(valueAfter(args, "--pool-record-id") !== undefined ? { id: valueAfter(args, "--pool-record-id")! } : {}),
    artifact: poolReceipt,
    source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-code-worker-admit",
    tags: uniqueCliStrings(["code-worker-admission", "worker-supervisor-pool", "worker-pool", ...valuesAfter(args, "--tag")]),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-code-worker-admit",
      workerAdapterRecordId: adapterRecord.id,
      workerAdapterId: manifest.adapterId
    }
  }));
  const minimumScore = optionalFloat(args, "--minimum-score") ?? optionalFloat(args, "--min-score") ?? 0.9;
  const poolEval = evaluateOmegaDelegatedWorkerSupervisorPoolReceipt(poolReceipt, {
    ...(valueAfter(args, "--eval-id") !== undefined ? { evalId: valueAfter(args, "--eval-id")! } : {}),
    supervisorPoolRecordId: poolRecord.id,
    supervisorPoolRecordRef: `omega://delegated-work-artifact-records/${poolRecord.id}`,
    minimumScore,
    evidenceRefs: [`omega://delegated-worker-adapter-records/${adapterRecord.id}`],
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-code-worker-admit",
      workerAdapterRecordId: adapterRecord.id,
      workerAdapterId: manifest.adapterId
    }
  });
  const evalRecord = await withDelegatedWorkArtifactStore(delegatedWorkStorePathValue, (store) => store.save({
    ...(valueAfter(args, "--eval-record-id") !== undefined ? { id: valueAfter(args, "--eval-record-id")! } : {}),
    artifact: poolEval,
    source: valueAfter(args, "--source") ?? "omega-cli:delegated-work-code-worker-admit",
    tags: uniqueCliStrings(["code-worker-admission", "worker-pool-eval", "worker-supervisor-pool", ...valuesAfter(args, "--tag")]),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-code-worker-admit",
      workerAdapterRecordId: adapterRecord.id,
      workerAdapterId: manifest.adapterId,
      workerPoolRecordId: poolRecord.id
    }
  }));
  const kitResult = createOmegaCodeWorkerAdapterKitResult({
    ...(valueAfter(args, "--kit-id") !== undefined ? { kitId: valueAfter(args, "--kit-id")! } : {}),
    manifest,
    evidence: {
      adapterRecordId: adapterRecord.id,
      delegatedWorkRecordIds,
      workerPoolRecordId: poolRecord.id,
      workerPoolStatus: poolRecord.status,
      workerPoolEvalRecordId: evalRecord.id,
      workerPoolEvalStatus: evalRecord.status,
      proofRefs: valuesAfter(args, "--proof-ref"),
      releaseEvidenceRefs: valuesAfter(args, "--release-evidence-ref")
    },
    redactionSecrets: valuesAfter(args, "--redaction-secret"),
    forbiddenSubstrings: valuesAfter(args, "--forbidden-substring"),
    metadata: {
      source: "omega-cli",
      surface: "delegated-work-code-worker-admit",
      sessionId: session.id,
      deliveryId: delivery.id,
      workerAdapterRecordId: adapterRecord.id,
      workerAdapterId: manifest.adapterId
    }
  });
  const kitOut = valueAfter(args, "--kit-out") ?? valueAfter(args, "--out");
  if (kitOut !== undefined) {
    await writeJsonFile(kitOut, omegaCodeWorkerAdapterKitResultToJson(kitResult));
  }
  const result = cleanCliJson({
    adapterStorePath,
    mailboxStorePath,
    delegatedWorkStorePath: delegatedWorkStorePathValue,
    subagentSessionStorePath,
    adapterRecord: omegaDelegatedWorkerAdapterRecordToJson(adapterRecord),
    session: agentMailboxSessionToJson(session),
    delivery: agentMailboxDeliveryToJson(delivery),
    workerRecords: workerRecords.map(omegaDelegatedWorkArtifactRecordToJson),
    poolRecord: omegaDelegatedWorkArtifactRecordToJson(poolRecord),
    poolEvalRecord: omegaDelegatedWorkArtifactRecordToJson(evalRecord),
    kit: omegaCodeWorkerAdapterKitResultToJson(kitResult),
    ...(kitOut !== undefined ? { kitOut } : {})
  });
  if (hasFlag(args, "--json")) {
    writeJson(result);
  } else {
    process.stdout.write(`Code worker adapter admission: ${kitResult.status} adapter=${manifest.adapterId} pool=${poolRecord.status} eval=${evalRecord.status}\n`);
  }
  return kitResult.ready || hasFlag(args, "--allow-failed") ? 0 : 1;
}
