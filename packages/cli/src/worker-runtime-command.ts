import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  LocalSandbox,
  FileOmegaDelegatedWorkerAdapterStore,
  FileOmegaWorkerRuntimeAdmissionStore,
  createOmegaDelegatedWorkerAdapterRecord,
  createOmegaDelegatedWorkerAdapterManifest,
  delegatedWorkerAdapterManifestToJson,
  omegaDelegatedWorkerAdapterRecordToJson,
  createOmegaWorkerRuntimeAdmission,
  createOmegaWorkerRuntimeContract,
  evaluateOmegaWorkerRuntimeSession,
  omegaWorkerRuntimeAdmissionRecordToJson,
  omegaWorkerRuntimeAdmissionToJson,
  omegaWorkerRuntimeContractToDelegatedWorkerAdapterManifestInput,
  omegaWorkerRuntimeContractToJson,
  omegaWorkerRuntimeSessionEvalToJson,
  omegaWorkerRuntimeSessionToJson,
  parseOmegaWorkerRuntimeContract,
  parseOmegaWorkerRuntimeSession,
  runOmegaWorkerRuntimeSession,
  type CreateOmegaWorkerRuntimeContractInput,
  type OmegaDelegatedWorkerAdapterRecord,
  type JsonObject,
  type JsonValue,
  type OmegaWorkerRuntimeAdmission,
  type OmegaWorkerRuntimeAdmissionRecord,
  type OmegaWorkerRuntimeAdmissionRecordFilter,
  type OmegaWorkerRuntimeAdmissionStatus,
  type OmegaWorkerRuntimeContract,
  type OmegaWorkerRuntimeSupervisorAnswerInput,
  type OmegaWorkerRuntimeTaskDelivery
} from "@omega/core";
import {
  getRemoteWorkerRuntimeAdmissionRecord as getRemoteWorkerRuntimeAdmissionRecordFromServer,
  getServerJson as getOmegaServerJson,
  parseRemoteWorkerRuntimeAdmissionRecord,
  saveRemoteWorkerRuntimeAdmissionRecord as saveRemoteWorkerRuntimeAdmissionRecordToServer,
  type OmegaCliServerAuth
} from "./omega-server-client.js";

export interface WorkerRuntimeCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly fetch?: typeof fetch;
}

export async function workerRuntimeCommand(
  args: readonly string[],
  io: WorkerRuntimeCommandIo = { stdout: process.stdout }
): Promise<number> {
  const command = args[0] ?? "help";
  const rest = args.slice(1);

  if (command === "help" || command === "--help") {
    printWorkerRuntimeHelp(io);
    return 0;
  }

  if (command === "manifest" || command === "contract" || command === "create") {
    const contract = await workerRuntimeContractFromArgs(rest);
    await maybeWriteOutput(omegaWorkerRuntimeContractToJson(contract), rest);
    writeWorkerRuntimeResponse({
      action: "worker-runtime.contract",
      contract: omegaWorkerRuntimeContractToJson(contract)
    }, rest, io);
    return 0;
  }

  if (command === "run" || command === "exec") {
    const contract = await workerRuntimeContractFromArgs(rest);
    const task = valueAfter(rest, "--task") ?? valueAfter(rest, "--objective") ?? firstPositional(rest, WORKER_RUNTIME_RUN_VALUE_FLAGS);
    if (task === undefined) {
      throw new Error("Usage: omega worker-runtime run --contract runtime.json --task \"...\" [--sandbox-root .] [--json]");
    }
    const metadata = jsonObjectArg(rest, "--metadata-json");
    const supervisorAnswers = await workerRuntimeSupervisorAnswersFromArgs(rest);
    const session = await runOmegaWorkerRuntimeSession(contract, {
      task,
      sandbox: new LocalSandbox({
        mode: "local",
        root: valueAfter(rest, "--sandbox-root") ?? process.cwd(),
        inheritEnv: true,
        ...(numberArg(rest, "--timeout-ms") !== undefined ? { timeoutMs: numberArg(rest, "--timeout-ms")! } : {})
      }),
      ...(valueAfter(rest, "--session-id") !== undefined ? { sessionId: valueAfter(rest, "--session-id")! } : {}),
      ...(valueAfter(rest, "--cwd") !== undefined ? { cwd: valueAfter(rest, "--cwd")! } : {}),
      ...(numberArg(rest, "--timeout-ms") !== undefined ? { timeoutMs: numberArg(rest, "--timeout-ms")! } : {}),
      ...(valueAfter(rest, "--worker-control-file") !== undefined ? { controlFilePath: valueAfter(rest, "--worker-control-file")! } : {}),
      ...(supervisorAnswers.length > 0 ? { supervisorAnswers } : {}),
      evidenceRefs: valuesAfter(rest, "--evidence-ref"),
      ...(jsonObjectArg(rest, "--metadata-json") !== undefined ? { metadata: jsonObjectArg(rest, "--metadata-json")! } : {})
    });
    await maybeWriteOutput(omegaWorkerRuntimeSessionToJson(session), rest);
    if (valueAfter(rest, "--adapter-out") !== undefined || valueAfter(rest, "--delegated-adapter-out") !== undefined) {
      await writeDelegatedAdapter(contract, valueAfter(rest, "--adapter-out") ?? valueAfter(rest, "--delegated-adapter-out")!);
    }
    writeWorkerRuntimeResponse({
      action: "worker-runtime.run",
      contract: omegaWorkerRuntimeContractToJson(contract),
      session: omegaWorkerRuntimeSessionToJson(session)
    }, rest, io);
    return hasFlag(rest, "--check") && session.status !== "succeeded" ? 1 : 0;
  }

  if (command === "eval" || command === "evaluate" || command === "session-eval") {
    const sessionFile = firstPositional(rest, WORKER_RUNTIME_EVAL_VALUE_FLAGS);
    if (sessionFile === undefined) {
      throw new Error("Usage: omega worker-runtime eval <session.json> [--minimum-score 0.9] [--check] [--json]");
    }
    const session = parseOmegaWorkerRuntimeSession(await readJsonInput(sessionFile, "omega worker-runtime"));
    const evaluation = evaluateOmegaWorkerRuntimeSession(session, cleanJsonObject({
      evalId: valueAfter(rest, "--eval-id") ?? valueAfter(rest, "--id"),
      evaluatedAt: valueAfter(rest, "--evaluated-at"),
      minimumScore: numberArg(rest, "--minimum-score") ?? numberArg(rest, "--min-score"),
      requireResultEvent: hasFlag(rest, "--no-require-result") ? false : undefined,
      requireEvidence: hasFlag(rest, "--no-require-evidence") ? false : undefined,
      requireArtifactEvent: hasFlag(rest, "--require-artifact") ? true : undefined,
      requireControlAnswer: hasFlag(rest, "--require-control-answer") ? true : undefined,
      requireAnsweredQuestions: hasFlag(rest, "--require-answered-questions") ? true : undefined,
      evidenceRefs: valuesAfter(rest, "--evidence-ref"),
      metadata: jsonObjectArg(rest, "--metadata-json")
    }) as unknown as Parameters<typeof evaluateOmegaWorkerRuntimeSession>[1]);
    await maybeWriteOutput(omegaWorkerRuntimeSessionEvalToJson(evaluation), rest);
    writeWorkerRuntimeResponse({
      action: "worker-runtime.eval",
      evaluation: omegaWorkerRuntimeSessionEvalToJson(evaluation)
    }, rest, io);
    return hasFlag(rest, "--check") && evaluation.status === "failed" ? 1 : 0;
  }

  if (command === "admit" || command === "admission" || command === "onboard") {
    const contract = await workerRuntimeContractFromArgs(rest);
    const task = valueAfter(rest, "--task") ?? valueAfter(rest, "--objective") ?? firstPositional(rest, WORKER_RUNTIME_ADMIT_VALUE_FLAGS);
    if (task === undefined) {
      throw new Error("Usage: omega worker-runtime admit --contract runtime.json --task \"...\" [--sandbox-root .] [--out admission.json] [--check] [--json]");
    }
    const metadata = jsonObjectArg(rest, "--metadata-json");
    const supervisorAnswers = await workerRuntimeSupervisorAnswersFromArgs(rest);
    const session = await runOmegaWorkerRuntimeSession(contract, {
      task,
      sandbox: new LocalSandbox({
        mode: "local",
        root: valueAfter(rest, "--sandbox-root") ?? process.cwd(),
        inheritEnv: true,
        ...(numberArg(rest, "--timeout-ms") !== undefined ? { timeoutMs: numberArg(rest, "--timeout-ms")! } : {})
      }),
      ...(valueAfter(rest, "--session-id") !== undefined ? { sessionId: valueAfter(rest, "--session-id")! } : {}),
      ...(valueAfter(rest, "--cwd") !== undefined ? { cwd: valueAfter(rest, "--cwd")! } : {}),
      ...(numberArg(rest, "--timeout-ms") !== undefined ? { timeoutMs: numberArg(rest, "--timeout-ms")! } : {}),
      ...(valueAfter(rest, "--worker-control-file") !== undefined ? { controlFilePath: valueAfter(rest, "--worker-control-file")! } : {}),
      ...(supervisorAnswers.length > 0 ? { supervisorAnswers } : {}),
      evidenceRefs: valuesAfter(rest, "--evidence-ref"),
      ...(metadata !== undefined ? { metadata } : {})
    });
    const evaluation = evaluateOmegaWorkerRuntimeSession(session, cleanJsonObject({
      evalId: valueAfter(rest, "--eval-id"),
      minimumScore: numberArg(rest, "--minimum-score") ?? numberArg(rest, "--min-score"),
      requireResultEvent: hasFlag(rest, "--no-require-result") ? false : undefined,
      requireEvidence: hasFlag(rest, "--no-require-evidence") ? false : undefined,
      requireArtifactEvent: hasFlag(rest, "--require-artifact") ? true : undefined,
      requireControlAnswer: hasFlag(rest, "--require-control-answer") || supervisorAnswers.length > 0 ? true : undefined,
      requireAnsweredQuestions: hasFlag(rest, "--require-answered-questions") || supervisorAnswers.length > 0 ? true : undefined,
      evidenceRefs: valuesAfter(rest, "--eval-evidence-ref"),
      metadata
    }) as unknown as Parameters<typeof evaluateOmegaWorkerRuntimeSession>[1]);
    const admission = createOmegaWorkerRuntimeAdmission({
      ...(valueAfter(rest, "--admission-id") !== undefined ? { admissionId: valueAfter(rest, "--admission-id")! } : {}),
      contract,
      session,
      evaluation,
      ...(metadata !== undefined ? { metadata } : {})
    });
    const admissionRecord = await maybeSaveWorkerRuntimeAdmissionRecord(rest, admission, {
      source: valueAfter(rest, "--source") ?? "worker-runtime-admit",
      allowIdFlag: false
    }, io);
    const adapterRecord = await maybeSaveWorkerRuntimeAdmissionAdapterRecord(rest, admission, admissionRecord?.id, {
      source: valueAfter(rest, "--source") ?? "worker-runtime-admit"
    });
    const sessionOut = valueAfter(rest, "--session-out");
    if (sessionOut !== undefined) {
      await writeFileJson(sessionOut, omegaWorkerRuntimeSessionToJson(session));
    }
    const evalOut = valueAfter(rest, "--eval-out");
    if (evalOut !== undefined) {
      await writeFileJson(evalOut, omegaWorkerRuntimeSessionEvalToJson(evaluation));
    }
    const adapterOut = valueAfter(rest, "--adapter-out") ?? valueAfter(rest, "--delegated-adapter-out");
    if (adapterOut !== undefined) {
      await writeFileJson(adapterOut, delegatedWorkerAdapterManifestToJson(admission.delegatedAdapterManifest));
    }
    await maybeWriteOutput(omegaWorkerRuntimeAdmissionToJson(admission), rest);
    writeWorkerRuntimeResponse({
      action: "worker-runtime.admit",
      admission: omegaWorkerRuntimeAdmissionToJson(admission),
      session: omegaWorkerRuntimeSessionToJson(session),
      evaluation: omegaWorkerRuntimeSessionEvalToJson(evaluation),
      adapterManifest: delegatedWorkerAdapterManifestToJson(admission.delegatedAdapterManifest),
      ...(admissionRecord !== undefined ? { admissionRecord: workerRuntimeAdmissionRecordResponse(admissionRecord, true) } : {}),
      ...(adapterRecord !== undefined ? { adapterRecord: omegaDelegatedWorkerAdapterRecordToJson(adapterRecord) as unknown as JsonObject } : {})
    }, rest, io);
    return hasFlag(rest, "--check") && admission.status === "failed" ? 1 : 0;
  }

  if (command === "admission-save" || command === "save-admission") {
    const admissionFile = firstPositional(rest, WORKER_RUNTIME_ADMISSION_RECORD_VALUE_FLAGS);
    if (admissionFile === undefined) {
      throw new Error("Usage: omega worker-runtime admission-save <admission.json> (--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787) [--json]");
    }
    const admission = await readJsonInput(admissionFile, "omega worker-runtime");
    const record = await saveWorkerRuntimeAdmissionRecord(rest, admission, {
      source: valueAfter(rest, "--source") ?? "worker-runtime-admission-save",
      allowIdFlag: true
    }, io);
    const adapterRecord = await maybeSaveWorkerRuntimeAdmissionAdapterRecord(rest, record.admission, record.id, {
      source: valueAfter(rest, "--source") ?? "worker-runtime-admission-save"
    });
    const response = cleanJsonObject({
      action: "worker-runtime.admission-save",
      record: workerRuntimeAdmissionRecordResponse(record, true),
      adapterRecord: adapterRecord !== undefined ? omegaDelegatedWorkerAdapterRecordToJson(adapterRecord) : undefined
    });
    await maybeWriteOutput(response, rest);
    writeWorkerRuntimeResponse(response, rest, io);
    return 0;
  }

  if (command === "admission-list" || command === "list-admissions") {
    const remoteRecords = await maybeListRemoteWorkerRuntimeAdmissionRecords(rest, io);
    if (remoteRecords !== undefined) {
      const response = cleanJsonObject({
        action: "worker-runtime.admission-list",
        count: remoteRecords.count,
        records: remoteRecords.records
      });
      await maybeWriteOutput(response, rest);
      writeWorkerRuntimeResponse(response, rest, io);
      return 0;
    }
    const store = workerRuntimeAdmissionStoreFromArgs(rest);
    const records = await store.list(workerRuntimeAdmissionRecordFilterFromArgs(rest));
    const response = cleanJsonObject({
      action: "worker-runtime.admission-list",
      count: records.length,
      records: records.map((record) => workerRuntimeAdmissionRecordResponse(record, hasFlag(rest, "--full")))
    });
    await maybeWriteOutput(response, rest);
    writeWorkerRuntimeResponse(response, rest, io);
    return 0;
  }

  if (command === "admission-get" || command === "get-admission") {
    const id = firstPositional(rest, WORKER_RUNTIME_ADMISSION_RECORD_VALUE_FLAGS);
    if (id === undefined) {
      throw new Error("Usage: omega worker-runtime admission-get <record-id> (--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787) [--json]");
    }
    const remoteServerUrl = workerRuntimeAdmissionServerUrlFromArgs(rest);
    const record = remoteServerUrl !== undefined
      ? await maybeGetRemoteWorkerRuntimeAdmissionRecord(rest, id, io)
      : await workerRuntimeAdmissionStoreFromArgs(rest).get(id);
    if (record === undefined) {
      throw new Error(`Worker runtime admission record not found: ${id}`);
    }
    const response = cleanJsonObject({
      action: "worker-runtime.admission-get",
      record: workerRuntimeAdmissionRecordResponse(record, true)
    });
    await maybeWriteOutput(response, rest);
    writeWorkerRuntimeResponse(response, rest, io);
    return 0;
  }

  if (command === "to-delegated-adapter" || command === "adapter" || command === "adapter-manifest") {
    const contract = await workerRuntimeContractFromArgs(rest);
    const adapterInput = omegaWorkerRuntimeContractToDelegatedWorkerAdapterManifestInput(contract, cleanJsonObject({
      ...(valueAfter(rest, "--adapter-id") !== undefined ? { adapterId: valueAfter(rest, "--adapter-id")! } : {}),
      ...(valueAfter(rest, "--adapter-name") !== undefined ? { name: valueAfter(rest, "--adapter-name")! } : {}),
      metadata: jsonObjectArg(rest, "--metadata-json")
    }) as unknown as Parameters<typeof omegaWorkerRuntimeContractToDelegatedWorkerAdapterManifestInput>[1]);
    const manifest = createOmegaDelegatedWorkerAdapterManifest(adapterInput);
    const record = createOmegaDelegatedWorkerAdapterRecord({
      id: valueAfter(rest, "--record-id") ?? manifest.adapterId,
      manifest,
      tags: valuesAfter(rest, "--tag"),
      metadata: {}
    });
    await maybeWriteOutput(record as unknown as JsonObject, rest);
    writeWorkerRuntimeResponse({
      action: "worker-runtime.to-delegated-adapter",
      manifest: delegatedWorkerAdapterManifestToJson(manifest),
      record: record as unknown as JsonObject
    }, rest, io);
    return 0;
  }

  throw new Error(`Unknown worker-runtime command: ${command}`);
}

const WORKER_RUNTIME_RUN_VALUE_FLAGS = [
  "--contract",
  "--contract-file",
  "--runtime-file",
  "--id",
  "--runtime-id",
  "--name",
  "--command",
  "--arg",
  "--cwd",
  "--task",
  "--objective",
  "--task-delivery",
  "--task-arg-flag",
  "--event-prefix",
  "--control-file-env-var",
  "--sandbox-root",
  "--timeout-ms",
  "--session-id",
  "--worker-control-file",
  "--worker-control-answer",
  "--worker-control-answer-json",
  "--worker-control-answer-file",
  "--supervisor-answer",
  "--supervisor-answer-json",
  "--supervisor-answer-file",
  "--metadata-json",
  "--evidence-ref",
  "--source",
  "--tag",
  "--admission-store",
  "--admission-record-id",
  "--adapter-store",
  "--adapter-record-id",
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--out",
  "--adapter-out",
  "--delegated-adapter-out"
] as const;

const WORKER_RUNTIME_EVAL_VALUE_FLAGS = [
  "--eval-id",
  "--id",
  "--evaluated-at",
  "--minimum-score",
  "--min-score",
  "--require-control-answer",
  "--require-answered-questions",
  "--metadata-json",
  "--evidence-ref",
  "--out"
] as const;

const WORKER_RUNTIME_ADMIT_VALUE_FLAGS = [
  ...WORKER_RUNTIME_RUN_VALUE_FLAGS,
  "--eval-id",
  "--admission-id",
  "--minimum-score",
  "--min-score",
  "--eval-evidence-ref",
  "--session-out",
  "--eval-out"
] as const;

const WORKER_RUNTIME_ADMISSION_RECORD_VALUE_FLAGS = [
  "--admission-store",
  "--store",
  "--id",
  "--record-id",
  "--admission-record-id",
  "--source",
  "--tag",
  "--runtime-id",
  "--adapter-id",
  "--status",
  "--role",
  "--capability",
  "--min-control-answers",
  "--limit",
  "--adapter-store",
  "--adapter-record-id",
  "--server",
  "--server-url",
  "--server-api-key-env",
  "--metadata-json",
  "--out"
] as const;

async function workerRuntimeContractFromArgs(args: readonly string[]): Promise<OmegaWorkerRuntimeContract> {
  const file = valueAfter(args, "--contract") ??
    valueAfter(args, "--contract-file") ??
    valueAfter(args, "--runtime-file") ??
    firstExistingJsonPositional(args);
  if (file !== undefined) {
    return parseOmegaWorkerRuntimeContract(await readJsonInput(file, "omega worker-runtime"));
  }
  const command = valueAfter(args, "--command");
  if (command === undefined) {
    throw new Error("Worker runtime contract requires --command or --contract <file>.");
  }
  const input: CreateOmegaWorkerRuntimeContractInput = cleanJsonObject({
    runtimeId: valueAfter(args, "--runtime-id") ?? valueAfter(args, "--id"),
    name: valueAfter(args, "--name"),
    mode: hasFlag(args, "--interactive-terminal") ? "interactive_terminal" : valueAfter(args, "--mode"),
    command,
    args: valuesAfter(args, "--arg"),
    cwd: valueAfter(args, "--cwd"),
    taskDelivery: taskDeliveryFromArgs(args),
    taskArgFlag: valueAfter(args, "--task-arg-flag"),
    eventPrefixes: valuesAfter(args, "--event-prefix"),
    controlFileEnvVar: valueAfter(args, "--control-file-env-var"),
    envVarRefs: valuesAfter(args, "--env-ref"),
    secretRefs: valuesAfter(args, "--secret-ref"),
    toolRefs: valuesAfter(args, "--tool"),
    capabilityRefs: valuesAfter(args, "--capability"),
    supportsStreaming: hasFlag(args, "--no-streaming") ? false : undefined,
    supportsControlFile: hasFlag(args, "--no-control-file") ? false : undefined,
    supportsResume: hasFlag(args, "--supports-resume") ? true : undefined,
    metadata: jsonObjectArg(args, "--metadata-json")
  }) as unknown as CreateOmegaWorkerRuntimeContractInput;
  return createOmegaWorkerRuntimeContract(input);
}

async function workerRuntimeSupervisorAnswersFromArgs(args: readonly string[]): Promise<OmegaWorkerRuntimeSupervisorAnswerInput[]> {
  const answers: OmegaWorkerRuntimeSupervisorAnswerInput[] = [];
  for (const value of [
    ...valuesAfter(args, "--worker-control-answer"),
    ...valuesAfter(args, "--supervisor-answer")
  ]) {
    answers.push({
      content: value,
      source: "static"
    });
  }
  for (const value of [
    ...valuesAfter(args, "--worker-control-answer-json"),
    ...valuesAfter(args, "--supervisor-answer-json")
  ]) {
    answers.push({
      content: JSON.parse(value) as JsonValue,
      source: "json"
    });
  }
  for (const file of [
    ...valuesAfter(args, "--worker-control-answer-file"),
    ...valuesAfter(args, "--supervisor-answer-file")
  ]) {
    answers.push({
      content: await readFile(file, "utf8"),
      source: "file",
      artifactRefs: [file],
      metadata: {
        workerControlAnswerFile: file
      }
    });
  }
  return answers;
}

async function saveWorkerRuntimeAdmissionRecord(
  args: readonly string[],
  admission: OmegaWorkerRuntimeAdmission | unknown,
  options: { readonly source: string; readonly allowIdFlag: boolean },
  io: WorkerRuntimeCommandIo
): Promise<OmegaWorkerRuntimeAdmissionRecord> {
  const serverUrl = workerRuntimeAdmissionServerUrlFromArgs(args);
  if (serverUrl !== undefined) {
    return saveRemoteWorkerRuntimeAdmissionRecordFromArgs(args, admission, options, serverUrl, io);
  }
  const storePath = workerRuntimeAdmissionStorePath(args);
  if (storePath === undefined) {
    throw new Error("Worker runtime admission save requires --admission-store <file> or --server <url>.");
  }
  const store = new FileOmegaWorkerRuntimeAdmissionStore(storePath);
  const recordId = workerRuntimeAdmissionRecordIdFromArgs(args, options.allowIdFlag);
  const metadata = jsonObjectArg(args, "--metadata-json");
  return store.save({
    ...(recordId !== undefined ? { id: recordId } : {}),
    admission,
    source: options.source,
    tags: valuesAfter(args, "--tag"),
    ...(metadata !== undefined ? { metadata } : {})
  });
}

async function maybeSaveWorkerRuntimeAdmissionRecord(
  args: readonly string[],
  admission: OmegaWorkerRuntimeAdmission,
  options: { readonly source: string; readonly allowIdFlag: boolean },
  io: WorkerRuntimeCommandIo
): Promise<OmegaWorkerRuntimeAdmissionRecord | undefined> {
  if (workerRuntimeAdmissionStorePath(args) === undefined && workerRuntimeAdmissionServerUrlFromArgs(args) === undefined) {
    return undefined;
  }
  return saveWorkerRuntimeAdmissionRecord(args, admission, options, io);
}

async function maybeSaveWorkerRuntimeAdmissionAdapterRecord(
  args: readonly string[],
  admission: OmegaWorkerRuntimeAdmission,
  admissionRecordId: string | undefined,
  options: { readonly source: string }
): Promise<OmegaDelegatedWorkerAdapterRecord | undefined> {
  const storePath = valueAfter(args, "--adapter-store");
  if (storePath === undefined) {
    return undefined;
  }
  const store = new FileOmegaDelegatedWorkerAdapterStore(storePath);
  return store.save({
    id: valueAfter(args, "--adapter-record-id") ?? admission.delegatedAdapterManifest.adapterId,
    manifest: admission.delegatedAdapterManifest,
    source: options.source,
    tags: [
      "worker-runtime-admission",
      admission.admissionId,
      ...(admissionRecordId !== undefined ? [`worker-runtime-admission-record:${admissionRecordId}`] : []),
      ...valuesAfter(args, "--tag")
    ],
    metadata: cleanJsonObject({
      admissionId: admission.admissionId,
      runtimeId: admission.runtimeId,
      admissionRecordId
    })
  });
}

function workerRuntimeAdmissionStoreFromArgs(args: readonly string[]): FileOmegaWorkerRuntimeAdmissionStore {
  const storePath = workerRuntimeAdmissionStorePath(args);
  if (storePath === undefined) {
    throw new Error("Worker runtime admission command requires --admission-store <file> or --server <url>.");
  }
  return new FileOmegaWorkerRuntimeAdmissionStore(storePath);
}

function workerRuntimeAdmissionStorePath(args: readonly string[]): string | undefined {
  return valueAfter(args, "--admission-store") ?? valueAfter(args, "--store");
}

function workerRuntimeAdmissionRecordIdFromArgs(args: readonly string[], allowIdFlag: boolean): string | undefined {
  return valueAfter(args, "--admission-record-id") ??
    valueAfter(args, "--record-id") ??
    (allowIdFlag ? valueAfter(args, "--id") : undefined);
}

function workerRuntimeAdmissionRecordFilterFromArgs(args: readonly string[]): OmegaWorkerRuntimeAdmissionRecordFilter {
  return cleanJsonObject({
    runtimeId: valueAfter(args, "--runtime-id"),
    adapterId: valueAfter(args, "--adapter-id"),
    status: workerRuntimeAdmissionStatusFromArgs(args),
    ready: hasFlag(args, "--ready") ? true : hasFlag(args, "--not-ready") ? false : undefined,
    controlReady: hasFlag(args, "--control-ready") || hasFlag(args, "--collaborative") || hasFlag(args, "--requires-control-answer")
      ? true
      : hasFlag(args, "--control-unproven") ? false : undefined,
    minControlAnswers: numberArg(args, "--min-control-answers"),
    source: valueAfter(args, "--source"),
    roles: valuesAfter(args, "--role"),
    capabilities: valuesAfter(args, "--capability"),
    tags: valuesAfter(args, "--tag"),
    limit: numberArg(args, "--limit")
  }) as unknown as OmegaWorkerRuntimeAdmissionRecordFilter;
}

interface RemoteWorkerRuntimeAdmissionRecordList {
  readonly count: number;
  readonly records: readonly OmegaWorkerRuntimeAdmissionRecord[];
}

async function saveRemoteWorkerRuntimeAdmissionRecordFromArgs(
  args: readonly string[],
  admission: OmegaWorkerRuntimeAdmission | unknown,
  options: { readonly source: string; readonly allowIdFlag: boolean },
  serverUrl: string,
  io: WorkerRuntimeCommandIo
): Promise<OmegaWorkerRuntimeAdmissionRecord> {
  const metadata = jsonObjectArg(args, "--metadata-json");
  const recordId = workerRuntimeAdmissionRecordIdFromArgs(args, options.allowIdFlag);
  return saveRemoteWorkerRuntimeAdmissionRecordToServer(
    serverUrl,
    workerRuntimeAdmissionServerAuthFromArgs(args),
    cleanJsonObject({
      ...(recordId !== undefined ? { id: recordId } : {}),
      admission,
      source: options.source,
      tags: valuesAfter(args, "--tag"),
      ...(metadata !== undefined ? { metadata } : {})
    }),
    fetchForIo(io)
  );
}

async function maybeListRemoteWorkerRuntimeAdmissionRecords(
  args: readonly string[],
  io: WorkerRuntimeCommandIo
): Promise<RemoteWorkerRuntimeAdmissionRecordList | undefined> {
  const serverUrl = workerRuntimeAdmissionServerUrlFromArgs(args);
  if (serverUrl === undefined) {
    return undefined;
  }
  const query = workerRuntimeAdmissionRecordSearchParamsFromArgs(args);
  const pathname = `/worker-runtime-admissions${query.toString() ? `?${query.toString()}` : ""}`;
  const response = await getOmegaServerJson(serverUrl, pathname, workerRuntimeAdmissionServerAuthFromArgs(args), fetchForIo(io));
  const records = response.records;
  if (!Array.isArray(records)) {
    throw new Error("Omega server /worker-runtime-admissions returned a non-array records field.");
  }
  return {
    count: typeof response.count === "number" ? response.count : records.length,
    records: records.map((record) => parseRemoteWorkerRuntimeAdmissionRecord(record, "/worker-runtime-admissions"))
  };
}

async function maybeGetRemoteWorkerRuntimeAdmissionRecord(
  args: readonly string[],
  recordId: string,
  io: WorkerRuntimeCommandIo
): Promise<OmegaWorkerRuntimeAdmissionRecord | undefined> {
  const serverUrl = workerRuntimeAdmissionServerUrlFromArgs(args);
  if (serverUrl === undefined) {
    return undefined;
  }
  return getRemoteWorkerRuntimeAdmissionRecordFromServer(
    serverUrl,
    workerRuntimeAdmissionServerAuthFromArgs(args),
    recordId,
    fetchForIo(io)
  );
}

function workerRuntimeAdmissionRecordSearchParamsFromArgs(args: readonly string[]): URLSearchParams {
  const params = new URLSearchParams();
  addSearchParam(params, "runtimeId", valueAfter(args, "--runtime-id"));
  addSearchParam(params, "adapterId", valueAfter(args, "--adapter-id"));
  addSearchParam(params, "status", workerRuntimeAdmissionStatusFromArgs(args));
  if (hasFlag(args, "--ready")) {
    params.set("ready", "true");
  } else if (hasFlag(args, "--not-ready")) {
    params.set("ready", "false");
  }
  if (hasFlag(args, "--control-ready")) {
    params.set("controlReady", "true");
  }
  if (hasFlag(args, "--collaborative")) {
    params.set("collaborative", "true");
  }
  if (hasFlag(args, "--requires-control-answer")) {
    params.set("requiresControlAnswer", "true");
  }
  if (hasFlag(args, "--control-unproven")) {
    params.set("controlUnproven", "true");
  }
  addSearchParam(params, "minControlAnswers", numberArg(args, "--min-control-answers"));
  addSearchParam(params, "source", valueAfter(args, "--source"));
  for (const role of valuesAfter(args, "--role")) {
    params.append("role", role);
  }
  for (const capability of valuesAfter(args, "--capability")) {
    params.append("capability", capability);
  }
  for (const tag of valuesAfter(args, "--tag")) {
    params.append("tag", tag);
  }
  addSearchParam(params, "limit", numberArg(args, "--limit"));
  params.set("full", "true");
  return params;
}

function addSearchParam(params: URLSearchParams, key: string, value: string | number | undefined): void {
  if (value !== undefined) {
    params.set(key, String(value));
  }
}

function workerRuntimeAdmissionServerUrlFromArgs(args: readonly string[]): string | undefined {
  const value = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  return value === undefined ? undefined : value.replace(/\/+$/, "");
}

function workerRuntimeAdmissionServerAuthFromArgs(args: readonly string[]): OmegaCliServerAuth {
  const envName = valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return { enabled: false, headers: {} };
  }
  const apiKey = process.env[envName]?.trim();
  if (!apiKey) {
    throw new Error(`Environment variable ${environmentVariableNameForMessage(envName)} is required by --server-api-key-env.`);
  }
  return {
    enabled: true,
    headers: {
      authorization: `Bearer ${apiKey}`
    }
  };
}

function fetchForIo(io: WorkerRuntimeCommandIo): typeof fetch {
  return localOnlyFetch(io.fetch ?? fetch, "A remote Omega server");
}

function workerRuntimeAdmissionStatusFromArgs(args: readonly string[]): OmegaWorkerRuntimeAdmissionStatus | undefined {
  const value = valueAfter(args, "--status");
  if (value === "passed" || value === "warning" || value === "failed") {
    return value;
  }
  return undefined;
}

function workerRuntimeAdmissionRecordResponse(
  record: OmegaWorkerRuntimeAdmissionRecord,
  full: boolean
): JsonObject {
  const value = omegaWorkerRuntimeAdmissionRecordToJson(record) as unknown as JsonObject;
  if (full) {
    return value;
  }
  return cleanJsonObject({
    id: record.id,
    admissionId: record.admissionId,
    runtimeId: record.runtimeId,
    adapterId: record.adapterId,
    status: record.status,
    ready: record.ready,
    createdAt: record.createdAt,
    generatedAt: record.generatedAt,
    fingerprint: record.fingerprint,
    source: record.source,
    tags: [...record.tags],
    sessionId: record.sessionId,
    evalId: record.evalId,
    evalScore: record.evalScore,
    evalStatus: record.evalStatus,
    roles: [...record.roles],
    capabilityRefs: [...record.capabilityRefs],
    command: record.command,
    summary: record.summary,
    metadata: record.metadata
  });
}

async function writeDelegatedAdapter(contract: OmegaWorkerRuntimeContract, outputPath: string): Promise<void> {
  const manifest = createOmegaDelegatedWorkerAdapterManifest(
    omegaWorkerRuntimeContractToDelegatedWorkerAdapterManifestInput(contract)
  );
  await writeFileJson(outputPath, delegatedWorkerAdapterManifestToJson(manifest));
}

async function maybeWriteOutput(value: JsonObject, args: readonly string[]): Promise<void> {
  const output = valueAfter(args, "--out");
  if (output !== undefined) {
    await writeFileJson(output, value);
  }
}

async function writeFileJson(filePath: string, value: JsonObject): Promise<void> {
  await mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeWorkerRuntimeResponse(value: JsonObject, args: readonly string[], io: WorkerRuntimeCommandIo): void {
  if (hasFlag(args, "--json")) {
    io.stdout?.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }
  const session = isJsonObject(value.session) ? value.session : undefined;
  const contract = isJsonObject(value.contract) ? value.contract : undefined;
  const admission = isJsonObject(value.admission) ? value.admission : undefined;
  if (admission !== undefined) {
    io.stdout?.write(`Worker runtime admission: ${String(admission.admissionId ?? "")} ${String(admission.status ?? "")}\n`);
    return;
  }
  if (session !== undefined) {
    io.stdout?.write(`Worker runtime session: ${String(session.sessionId ?? "")} ${String(session.status ?? "")}\n`);
    return;
  }
  if (contract !== undefined) {
    io.stdout?.write(`Worker runtime contract: ${String(contract.runtimeId ?? "")}\n`);
    return;
  }
  const evaluation = isJsonObject(value.evaluation) ? value.evaluation : undefined;
  if (evaluation !== undefined) {
    io.stdout?.write(formatWorkerRuntimeEvalText(evaluation));
    return;
  }
  if (Array.isArray(value.records)) {
    const ids = value.records.map((record) => isJsonObject(record) ? String(record.id ?? "") : "").filter((id) => id.length > 0);
    io.stdout?.write(`Worker runtime admission records: ${String(value.count ?? ids.length)}\n${ids.map((id) => `- ${id}\n`).join("")}`);
    return;
  }
  const record = isJsonObject(value.record) ? value.record : undefined;
  if (record !== undefined && isJsonObject(value.manifest)) {
    const out = valueAfter(args, "--out");
    io.stdout?.write(`Delegated worker adapter: ${String(value.manifest.adapterId ?? record.id ?? "")}\n${out !== undefined ? `Written: ${out}\n` : ""}`);
    return;
  }
  if (record !== undefined) {
    io.stdout?.write(`Worker runtime admission record: ${String(record.id ?? "")} ${String(record.status ?? "")}${record.ready === true ? " (ready)" : ""}\n`);
    return;
  }
  io.stdout?.write(`${String(value.action ?? "worker-runtime")}\n`);
}

/** Text rendering of a session eval: its verdict, score, and which gates failed or warned. */
function formatWorkerRuntimeEvalText(evaluation: JsonObject): string {
  const findings = Array.isArray(evaluation.findings) ? evaluation.findings.filter(isJsonObject) : [];
  const idsWithSeverity = (severity: string): string[] =>
    findings.filter((finding) => finding.severity === severity).map((finding) => String(finding.id ?? finding.metric ?? ""));
  const failed = idsWithSeverity("blocking");
  const warnings = idsWithSeverity("warning");
  const minimum = typeof evaluation.minimumScore === "number" ? ` (minimum ${evaluation.minimumScore})` : "";
  return [
    `Worker runtime eval: ${String(evaluation.evalId ?? "")} ${String(evaluation.status ?? "")} score ${String(evaluation.score ?? "")}${minimum}`,
    ...(failed.length > 0 ? [`Failed gates: ${failed.join(", ")}`] : []),
    ...(warnings.length > 0 ? [`Warnings: ${warnings.join(", ")}`] : [])
  ].join("\n") + "\n";
}

function printWorkerRuntimeHelp(io: WorkerRuntimeCommandIo): void {
  io.stdout?.write(`Usage:
  omega worker-runtime manifest --command <cmd> [--arg value ...] [--out runtime.json] [--json]
  omega worker-runtime run --contract runtime.json --task "..." [--worker-control-answer "..."] [--sandbox-root .] [--out session.json] [--adapter-out adapter.json] [--check] [--json]
  omega worker-runtime eval <session.json> [--minimum-score 0.9] [--require-control-answer] [--out eval.json] [--check] [--json]
  omega worker-runtime admit --contract runtime.json --task "..." [--worker-control-answer "..."] [--require-control-answer] [--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787] [--adapter-store .omega/delegated-worker-adapters.json] [--session-out session.json] [--eval-out eval.json] [--adapter-out adapter.json] [--out admission.json] [--check] [--json]
  omega worker-runtime admission-save admission.json (--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787) [--adapter-store .omega/delegated-worker-adapters.json] [--json]
  omega worker-runtime admission-list (--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787) [--ready] [--control-ready] [--role implementer] [--capability code_edit] [--json]
  omega worker-runtime admission-get <record-id> (--admission-store .omega/worker-runtime-admissions.json|--server http://127.0.0.1:8787) [--json]
  omega worker-runtime to-delegated-adapter --contract runtime.json [--out adapter.json] [--json]

worker-runtime defines product-neutral executable worker contracts. It normalizes terminal process output into omega-worker-runtime-session/v0 and omega-worker-runtime-event/v0 evidence, can answer emitted question events through omega-worker-control-channel/v0 control-file records during onboarding, scores sessions with omega-worker-runtime-session-eval/v0, admits proven runtimes with omega-worker-runtime-admission/v0, persists reusable admission records locally or through a hosted Omega Server roster, then can lower the same contract into an omega-delegated-worker-adapter-manifest/v0 for mailbox and worker-pool use.
`);
}

function taskDeliveryFromArgs(args: readonly string[]): OmegaWorkerRuntimeTaskDelivery | undefined {
  const value = valueAfter(args, "--task-delivery");
  if (value === "stdin" || value === "args" || value === "none") {
    return value;
  }
  return undefined;
}

function firstExistingJsonPositional(args: readonly string[]): string | undefined {
  const first = firstPositional(args, WORKER_RUNTIME_RUN_VALUE_FLAGS);
  return first !== undefined && first.endsWith(".json") ? first : undefined;
}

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
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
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

function cleanJsonObject(value: Record<string, unknown>): JsonObject {
  return JSON.parse(JSON.stringify(value, (_key, item) => item === undefined ? undefined : item)) as JsonObject;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage } from "./environment-variable-name.js";

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";
import { localOnlyFetch } from "@omega/core";
