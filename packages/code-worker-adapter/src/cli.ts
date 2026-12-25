#!/usr/bin/env node
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  hardenOmegaEntryPoint,
  OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL,
  type OmegaDelegatedWorkerAdapterManifest
} from "@omega/core";
import {
  OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL,
  OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL,
  createOmegaCodeWorkerAdapterKitResult,
  createOmegaCodeWorkerAdapterManifest,
  createOmegaTerminalWorkerProfile,
  isOmegaCodeWorkerAdapterKitResult,
  omegaCodeWorkerAdapterKitResultToJson,
  omegaTerminalWorkerProfileToJson,
  summarizeOmegaTerminalWorkerProfile,
  type CreateOmegaCodeWorkerAdapterKitResultOptions,
  type CreateOmegaCodeWorkerAdapterManifestInput,
  type CreateOmegaTerminalWorkerProfileInput,
  type OmegaCodeWorkerAdapterKitResult
} from "./index.js";

export interface OmegaCodeWorkerAdapterKitCliIo {
  readonly stdout?: { write(chunk: string): unknown };
  readonly stderr?: { write(chunk: string): unknown };
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface OmegaCodeWorkerAdapterKitCliContext {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export type OmegaCodeWorkerAdapterKitExport =
  | CreateOmegaCodeWorkerAdapterKitResultOptions
  | OmegaCodeWorkerAdapterKitResult
  | OmegaDelegatedWorkerAdapterManifest
  | Promise<CreateOmegaCodeWorkerAdapterKitResultOptions | OmegaCodeWorkerAdapterKitResult | OmegaDelegatedWorkerAdapterManifest>
  | ((context: OmegaCodeWorkerAdapterKitCliContext) =>
      CreateOmegaCodeWorkerAdapterKitResultOptions |
      OmegaCodeWorkerAdapterKitResult |
      OmegaDelegatedWorkerAdapterManifest |
      Promise<CreateOmegaCodeWorkerAdapterKitResultOptions | OmegaCodeWorkerAdapterKitResult | OmegaDelegatedWorkerAdapterManifest>);

interface OmegaCodeWorkerAdapterKitCliFiles {
  readonly result?: string;
  readonly manifest?: string;
  readonly summary?: string;
}

interface OmegaTerminalWorkerProfileCliFiles {
  readonly profile?: string;
  readonly runtime?: string;
  readonly manifest?: string;
  readonly summary?: string;
}

export async function codeWorkerAdapterKitCli(
  args: readonly string[],
  io: OmegaCodeWorkerAdapterKitCliIo = {}
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const command = args[0] ?? "help";
  if (command === "help" || command === "--help") {
    printHelp(stdout);
    return 0;
  }
  if (command === "manifest" || command === "create-manifest") {
    const manifest = createOmegaCodeWorkerAdapterManifest(manifestInputFromArgs(args.slice(1)));
    const out = valueAfter(args, "--out") ?? valueAfter(args, "--manifest-out");
    if (out !== undefined) {
      await writeJsonFile(path.resolve(cwd, out), manifest);
    }
    if (hasFlag(args, "--json")) {
      writeJson(stdout, {
        action: "code-worker-adapter-kit.manifest",
        protocol: OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL,
        adapterId: manifest.adapterId,
        ...(out !== undefined ? { files: { manifest: out } } : {}),
        manifest
      });
    } else {
      stdout.write(`Code worker adapter manifest: ${manifest.adapterId}\n`);
      if (out !== undefined) stdout.write(`manifest: ${out}\n`);
    }
    return 0;
  }
  if (command === "terminal-profile" || command === "profile" || command === "terminal-worker-profile") {
    const commandArgs = args.slice(1);
    const profile = createOmegaTerminalWorkerProfile(terminalWorkerProfileInputFromArgs(commandArgs));
    const files = await writeTerminalWorkerProfileFiles(profile, commandArgs, cwd);
    if (hasFlag(args, "--json")) {
      writeJson(stdout, {
        action: "code-worker-adapter-kit.terminal-profile",
        protocol: OMEGA_TERMINAL_WORKER_PROFILE_PROTOCOL,
        profileId: profile.profileId,
        runtimeId: profile.runtimeContract.runtimeId,
        adapterId: profile.adapterManifest.adapterId,
        files,
        profile: omegaTerminalWorkerProfileToJson(profile)
      });
    } else {
      stdout.write(`Terminal worker profile: ${profile.profileId}\n`);
      stdout.write(`Runtime: ${profile.runtimeContract.runtimeId}\n`);
      stdout.write(`Adapter: ${profile.adapterManifest.adapterId}\n`);
      for (const [label, file] of Object.entries(files)) {
        stdout.write(`${label}: ${file}\n`);
      }
    }
    return 0;
  }

  const commandArgs = command === "run" ? args.slice(1) : args;
  const moduleRef = positional(commandArgs)[0];
  if (moduleRef === undefined) {
    throw new Error("Usage: omega-code-worker-adapter-kit run <kit-module|manifest.json> [--json] [--out kit.json]");
  }
  const exportName = valueAfter(commandArgs, "--export") ?? "default";
  const loaded = await loadKitExport(moduleRef, exportName, cwd).catch((error: unknown) => { throw kitFileError(moduleRef, error); });
  const result = await runCodeWorkerAdapterKitExport(loaded, { args: commandArgs, cwd, env });
  const files = await writeKitFiles(result, commandArgs, cwd);
  const exitCode = result.ready || hasFlag(commandArgs, "--allow-failed") ? 0 : 1;

  if (hasFlag(commandArgs, "--json")) {
    writeJson(stdout, {
      action: "code-worker-adapter-kit.run",
      protocol: OMEGA_CODE_WORKER_ADAPTER_KIT_PROTOCOL,
      kitId: result.kitId,
      adapterId: result.adapterId,
      status: result.status,
      ready: result.ready,
      files,
      ...(Object.keys(files).length === 0 || hasFlag(commandArgs, "--include-result") ? { result: omegaCodeWorkerAdapterKitResultToJson(result) } : {})
    });
  } else {
    stdout.write(`Code worker adapter kit: ${result.status}\n`);
    stdout.write(`Adapter: ${result.adapterId}\n`);
    stdout.write(`Ready: ${result.ready ? "yes" : "no"}\n`);
    for (const [label, file] of Object.entries(files)) {
      stdout.write(`${label}: ${file}\n`);
    }
  }
  return exitCode;
}

export async function runCodeWorkerAdapterKitExport(
  exported: OmegaCodeWorkerAdapterKitExport,
  context: OmegaCodeWorkerAdapterKitCliContext
): Promise<OmegaCodeWorkerAdapterKitResult> {
  const value = typeof exported === "function" ? await exported(context) : await exported;
  if (isOmegaCodeWorkerAdapterKitResult(value)) {
    return value;
  }
  const cliOptions = kitOptionsFromArgs(context.args);
  if (isDelegatedWorkerAdapterManifestLike(value)) {
    return createOmegaCodeWorkerAdapterKitResult({
      ...cliOptions,
      manifest: value
    });
  }
  if (isObject(value) && ("manifest" in value || "manifestInput" in value)) {
    return createOmegaCodeWorkerAdapterKitResult(mergeKitOptions(value as CreateOmegaCodeWorkerAdapterKitResultOptions, cliOptions));
  }
  throw new Error("Code worker adapter kit module must export a kit result, kit options, or delegated-worker adapter manifest.");
}

async function loadKitExport(moduleRef: string, exportName: string, cwd: string): Promise<OmegaCodeWorkerAdapterKitExport> {
  if (moduleRef.endsWith(".json")) {
    const parsed = JSON.parse(await readFile(path.resolve(cwd, moduleRef), "utf8")) as unknown;
    return parsed as OmegaCodeWorkerAdapterKitExport;
  }
  const moduleUrl = moduleRef.startsWith("file:") || moduleRef.startsWith("data:")
    ? moduleRef
    : moduleRef.startsWith(".") || moduleRef.startsWith("/") || moduleRef.endsWith(".js") || moduleRef.endsWith(".mjs") || moduleRef.endsWith(".cjs")
      ? pathToFileURL(path.resolve(cwd, moduleRef)).href
      : moduleRef;
  const loaded = await import(moduleUrl) as Record<string, unknown>;
  const exported = exportName === "default" ? loaded.default : loaded[exportName];
  if (exported === undefined) {
    throw new Error(`Code worker adapter kit module ${moduleRef} does not export ${exportName}.`);
  }
  return exported as OmegaCodeWorkerAdapterKitExport;
}

async function writeKitFiles(
  result: OmegaCodeWorkerAdapterKitResult,
  args: readonly string[],
  cwd: string
): Promise<OmegaCodeWorkerAdapterKitCliFiles> {
  const files = {
    result: valueAfter(args, "--out") ?? valueAfter(args, "--result-out"),
    manifest: valueAfter(args, "--manifest-out"),
    summary: valueAfter(args, "--summary-out")
  };
  await Promise.all([
    files.result !== undefined ? writeJsonFile(path.resolve(cwd, files.result), omegaCodeWorkerAdapterKitResultToJson(result)) : undefined,
    files.manifest !== undefined ? writeJsonFile(path.resolve(cwd, files.manifest), result.manifest) : undefined,
    files.summary !== undefined ? writeJsonFile(path.resolve(cwd, files.summary), result.summary) : undefined
  ]);
  return compact({
    ...(files.result !== undefined ? { result: files.result } : {}),
    ...(files.manifest !== undefined ? { manifest: files.manifest } : {}),
    ...(files.summary !== undefined ? { summary: files.summary } : {})
  });
}

async function writeTerminalWorkerProfileFiles(
  profile: ReturnType<typeof createOmegaTerminalWorkerProfile>,
  args: readonly string[],
  cwd: string
): Promise<OmegaTerminalWorkerProfileCliFiles> {
  const files = {
    profile: valueAfter(args, "--out") ?? valueAfter(args, "--profile-out"),
    runtime: valueAfter(args, "--runtime-out") ?? valueAfter(args, "--contract-out"),
    manifest: valueAfter(args, "--manifest-out"),
    summary: valueAfter(args, "--summary-out")
  };
  await Promise.all([
    files.profile !== undefined ? writeJsonFile(path.resolve(cwd, files.profile), omegaTerminalWorkerProfileToJson(profile)) : undefined,
    files.runtime !== undefined ? writeJsonFile(path.resolve(cwd, files.runtime), profile.runtimeContract) : undefined,
    files.manifest !== undefined ? writeJsonFile(path.resolve(cwd, files.manifest), profile.adapterManifest) : undefined,
    files.summary !== undefined ? writeJsonFile(path.resolve(cwd, files.summary), summarizeOmegaTerminalWorkerProfile(profile)) : undefined
  ]);
  return compact({
    ...(files.profile !== undefined ? { profile: files.profile } : {}),
    ...(files.runtime !== undefined ? { runtime: files.runtime } : {}),
    ...(files.manifest !== undefined ? { manifest: files.manifest } : {}),
    ...(files.summary !== undefined ? { summary: files.summary } : {})
  });
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function manifestInputFromArgs(args: readonly string[]): CreateOmegaCodeWorkerAdapterManifestInput {
  const command = valueAfter(args, "--command") ?? positional(args)[0];
  if (command === undefined) {
    throw new Error("Usage: omega-code-worker-adapter-kit manifest --command <worker-cli> [--json] [--out manifest.json]");
  }
  const roles = valuesAfter(args, "--role");
  const capabilityRefs = valuesAfter(args, "--capability");
  const envVarRefs = valuesAfter(args, "--env-ref");
  const secretRefs = valuesAfter(args, "--secret-ref");
  return compact({
    adapterId: valueAfter(args, "--adapter-id"),
    name: valueAfter(args, "--name"),
    command,
    args: valuesAfter(args, "--arg"),
    taskDelivery: valueAfter(args, "--task-delivery") as CreateOmegaCodeWorkerAdapterManifestInput["taskDelivery"],
    taskArgFlag: valueAfter(args, "--task-arg-flag"),
    mode: valueAfter(args, "--mode") as CreateOmegaCodeWorkerAdapterManifestInput["mode"],
    roles: roles.length > 0 ? roles : undefined,
    capabilityRefs: capabilityRefs.length > 0 ? capabilityRefs : undefined,
    envVarRefs: envVarRefs.length > 0 ? envVarRefs : undefined,
    secretRefs: secretRefs.length > 0 ? secretRefs : undefined,
    supportsStreaming: hasFlag(args, "--supports-streaming") ? true : undefined,
    supportsResume: hasFlag(args, "--supports-resume") ? true : undefined,
    supportsReview: hasFlag(args, "--supports-review") ? true : undefined
  }) as unknown as CreateOmegaCodeWorkerAdapterManifestInput;
}

function terminalWorkerProfileInputFromArgs(args: readonly string[]): CreateOmegaTerminalWorkerProfileInput {
  const command = valueAfter(args, "--command") ?? positional(args)[0];
  if (command === undefined) {
    throw new Error("Usage: omega-code-worker-adapter-kit terminal-profile --command <worker-cli> [--json] [--out profile.json]");
  }
  const roles = valuesAfter(args, "--role");
  const capabilityRefs = valuesAfter(args, "--capability");
  const toolRefs = valuesAfter(args, "--tool");
  const envVarRefs = valuesAfter(args, "--env-ref");
  const secretRefs = valuesAfter(args, "--secret-ref");
  const eventPrefixes = valuesAfter(args, "--event-prefix");
  const releaseGates = valuesAfter(args, "--release-gate");
  const requiredEvidence = valuesAfter(args, "--required-evidence");
  return compact({
    profileId: valueAfter(args, "--profile-id"),
    generatedAt: valueAfter(args, "--generated-at"),
    name: valueAfter(args, "--name"),
    command,
    args: valuesAfter(args, "--arg"),
    cwd: valueAfter(args, "--cwd"),
    taskDelivery: valueAfter(args, "--task-delivery") as CreateOmegaTerminalWorkerProfileInput["taskDelivery"],
    taskArgFlag: valueAfter(args, "--task-arg-flag"),
    runtimeId: valueAfter(args, "--runtime-id"),
    adapterId: valueAfter(args, "--adapter-id"),
    roles: roles.length > 0 ? roles : undefined,
    capabilityRefs: capabilityRefs.length > 0 ? capabilityRefs : undefined,
    toolRefs: toolRefs.length > 0 ? toolRefs : undefined,
    envVarRefs: envVarRefs.length > 0 ? envVarRefs : undefined,
    secretRefs: secretRefs.length > 0 ? secretRefs : undefined,
    eventPrefixes: eventPrefixes.length > 0 ? eventPrefixes : undefined,
    controlFileEnvVar: valueAfter(args, "--control-file-env-var"),
    supportsStreaming: hasFlag(args, "--supports-streaming") || hasFlag(args, "--streaming") ? true : undefined,
    supportsControlFile: hasFlag(args, "--supports-control-file") || hasFlag(args, "--control-file") ? true : undefined,
    supportsResume: hasFlag(args, "--supports-resume") || hasFlag(args, "--resume") ? true : undefined,
    commandApprovalRequired: hasFlag(args, "--no-command-approval") ? false : undefined,
    patchRequired: hasFlag(args, "--no-patch-capture") ? false : undefined,
    patchMethod: valueAfter(args, "--patch-method") as CreateOmegaTerminalWorkerProfileInput["patchMethod"],
    patchMaxDiffBytes: integerAfter(args, "--patch-max-diff-bytes"),
    patchMaxFiles: integerAfter(args, "--patch-max-files"),
    transcriptRequired: hasFlag(args, "--no-transcript-compaction") ? false : undefined,
    transcriptKeepRecent: integerAfter(args, "--transcript-keep-recent"),
    transcriptMaxSummaryBytes: integerAfter(args, "--transcript-max-summary-bytes"),
    transcriptCompactEveryTurns: integerAfter(args, "--transcript-compact-every-turns"),
    negotiationRequired: hasFlag(args, "--no-negotiation") ? false : undefined,
    mailboxRequired: hasFlag(args, "--no-mailbox-required") ? false : undefined,
    commitmentRequired: hasFlag(args, "--no-commitment-required") ? false : undefined,
    negotiationMaxRounds: integerAfter(args, "--negotiation-max-rounds"),
    controlChannel: valueAfter(args, "--control-channel") as CreateOmegaTerminalWorkerProfileInput["controlChannel"],
    requiresSupervisorAnswer: hasFlag(args, "--no-supervisor-answer-required") ? false : undefined,
    maxOpenQuestions: integerAfter(args, "--max-open-questions"),
    questionTimeoutMs: integerAfter(args, "--question-timeout-ms"),
    requiredEvidence: requiredEvidence.length > 0 ? requiredEvidence : undefined,
    releaseGates: releaseGates.length > 0 ? releaseGates : undefined
  }) as unknown as CreateOmegaTerminalWorkerProfileInput;
}

function kitOptionsFromArgs(args: readonly string[]): CreateOmegaCodeWorkerAdapterKitResultOptions {
  const evidence = compact({
    adapterRecordId: valueAfter(args, "--adapter-record-id"),
    delegatedWorkRecordIds: valuesAfter(args, "--delegated-work-record-id"),
    delegatedWorkRecordRefs: valuesAfter(args, "--delegated-work-record-ref"),
    workerPoolRecordId: valueAfter(args, "--worker-pool-record-id"),
    workerPoolStatus: valueAfter(args, "--worker-pool-status"),
    workerPoolEvalRecordId: valueAfter(args, "--worker-pool-eval-record-id"),
    workerPoolEvalStatus: valueAfter(args, "--worker-pool-eval-status"),
    proofRefs: valuesAfter(args, "--proof-ref"),
    releaseEvidenceRefs: valuesAfter(args, "--release-evidence-ref")
  });
  return compact({
    kitId: valueAfter(args, "--kit-id"),
    generatedAt: valueAfter(args, "--generated-at"),
    evidence: Object.keys(evidence).length > 0 ? evidence : undefined,
    allowPendingEvidence: hasFlag(args, "--allow-pending-evidence") ? true : undefined,
    redactionSecrets: valuesAfter(args, "--redaction-secret"),
    forbiddenSubstrings: valuesAfter(args, "--forbidden-substring")
  }) as unknown as CreateOmegaCodeWorkerAdapterKitResultOptions;
}

function mergeKitOptions(
  base: CreateOmegaCodeWorkerAdapterKitResultOptions,
  override: CreateOmegaCodeWorkerAdapterKitResultOptions
): CreateOmegaCodeWorkerAdapterKitResultOptions {
  return compact({
    ...base,
    ...override,
    evidence: mergeEvidence(base.evidence, override.evidence),
    redactionSecrets: uniqueStrings([...(base.redactionSecrets ?? []), ...(override.redactionSecrets ?? [])]),
    forbiddenSubstrings: uniqueStrings([...(base.forbiddenSubstrings ?? []), ...(override.forbiddenSubstrings ?? [])])
  }) as unknown as CreateOmegaCodeWorkerAdapterKitResultOptions;
}

function mergeEvidence(
  base: CreateOmegaCodeWorkerAdapterKitResultOptions["evidence"],
  override: CreateOmegaCodeWorkerAdapterKitResultOptions["evidence"]
): CreateOmegaCodeWorkerAdapterKitResultOptions["evidence"] {
  return compact({
    ...base,
    ...override,
    delegatedWorkRecordIds: uniqueStrings([...(base?.delegatedWorkRecordIds ?? []), ...(override?.delegatedWorkRecordIds ?? [])]),
    delegatedWorkRecordRefs: uniqueStrings([...(base?.delegatedWorkRecordRefs ?? []), ...(override?.delegatedWorkRecordRefs ?? [])]),
    proofRefs: uniqueStrings([...(base?.proofRefs ?? []), ...(override?.proofRefs ?? [])]),
    releaseEvidenceRefs: uniqueStrings([...(base?.releaseEvidenceRefs ?? []), ...(override?.releaseEvidenceRefs ?? [])])
  });
}

function isDelegatedWorkerAdapterManifestLike(value: unknown): value is OmegaDelegatedWorkerAdapterManifest {
  return isObject(value) && value.protocol === OMEGA_DELEGATED_WORKER_ADAPTER_MANIFEST_PROTOCOL;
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
  return values;
}

function integerAfter(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`${flag} expects an integer.`);
  }
  return parsed;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function positional(args: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const item = args[index];
    if (item === undefined) continue;
    if (item.startsWith("--")) {
      if (!booleanFlag(item)) index += 1;
    } else {
      values.push(item);
    }
  }
  return values;
}

function booleanFlag(flag: string): boolean {
  return flag === "--json" ||
    flag === "--include-result" ||
    flag === "--allow-failed" ||
    flag === "--allow-pending-evidence" ||
    flag === "--supports-streaming" ||
    flag === "--supports-resume" ||
    flag === "--supports-review" ||
    flag === "--streaming" ||
    flag === "--supports-control-file" ||
    flag === "--control-file" ||
    flag === "--resume" ||
    flag === "--no-command-approval" ||
    flag === "--no-patch-capture" ||
    flag === "--no-transcript-compaction" ||
    flag === "--no-negotiation" ||
    flag === "--no-mailbox-required" ||
    flag === "--no-commitment-required" ||
    flag === "--no-supervisor-answer-required";
}

function writeJson(stdout: { write(chunk: string): unknown }, value: unknown): void {
  stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function uniqueStrings(values: readonly string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean)));
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function printHelp(stdout: { write(chunk: string): unknown }): void {
  stdout.write(`omega-code-worker-adapter-kit

Usage:
  omega-code-worker-adapter-kit manifest --command <worker-cli> [--arg value] [--json] [--out manifest.json]
  omega-code-worker-adapter-kit terminal-profile --command <worker-cli> [--runtime-out runtime.json] [--manifest-out manifest.json] [--json] [--out profile.json]
  omega-code-worker-adapter-kit run <kit-module|manifest.json> [--json] [--out kit.json]
  omega-code-worker-adapter-kit <kit-module|manifest.json> [--delegated-work-record-id id] [--worker-pool-record-id id] [--worker-pool-eval-record-id id]

terminal-profile compiles a long-lived terminal worker profile into an Omega worker-runtime contract plus delegated-worker adapter manifest. The module should export code worker adapter kit options, a function returning those options, a delegated-worker adapter manifest, or a precomputed kit result.
`);
}

if (process.argv[1] !== undefined && await realpath(process.argv[1]).catch(() => undefined) === fileURLToPath(import.meta.url)) {
  // Freeze the built-in prototypes before reading argv (P-POLL ruling 51; OMEGA_ALLOW_INTRINSIC_MUTATION=1 skips it, loudly).
  hardenOmegaEntryPoint({ entry: "omega-code-worker-adapter-kit" });
  codeWorkerAdapterKitCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

/** The JSON parser's own error can repeat text from the kit file. */
function kitFileError(moduleRef: string, error: unknown): unknown {
  return moduleRef.endsWith(".json") && error instanceof SyntaxError ? new SyntaxError(`${moduleRef} is not valid JSON.`) : error;
}
