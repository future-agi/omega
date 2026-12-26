import { readFile, writeFile } from "node:fs/promises";
import {
  TAU_BENCH_BUILTIN_AGENT,
  TAU_BENCH_BUILTIN_AGENT_LABEL,
  TAU_BENCH_CORE_DOMAINS,
  TAU_BENCH_DOMAINS,
  TAU_BENCH_OMEGA_AGENT,
  TAU_BENCH_OMEGA_AGENT_FLAG,
  createTauBenchReferenceGateResult,
  createTauBenchReferenceRunManifest,
  importTauBenchReferenceRunEvidence,
  type TauBenchDomainName,
  type TauBenchReferenceRunEvidence,
  type TauBenchReferenceRunManifest
} from "@omega/bench";
import type { JsonObject } from "@omega/core";

const TAU_PLAN_VALUE_FLAGS = [
  "--domain",
  "--agent-llm",
  "--user-llm",
  "--agent",
  "--user",
  "--num-trials",
  "--num-tasks",
  "--task-id",
  "--task-split-name",
  "--task-set-name",
  "--max-steps",
  "--max-errors",
  "--max-concurrency",
  "--seed",
  "--timeout",
  "--save-to-prefix",
  "--tau",
  "--tau-executable",
  "--cwd",
  "--working-directory",
  "--env",
  "--extra-arg",
  "--retrieval-config",
  "--audio-native-provider",
  "--audio-native-model",
  "--speech-complexity",
  "--dataset-version",
  "--tau2-checkout",
  "--out"
] as const;

const TAU_IMPORT_VALUE_FLAGS = ["--path", "--manifest", "--dataset-version", "--source-url", "--source-commit", "--out"] as const;
const TAU_GATE_VALUE_FLAGS = [
  "--evidence",
  "--id",
  "--name",
  "--min-success-rate",
  "--min-average-reward",
  "--min-pass-at-k",
  "--min-trials",
  "--min-evaluated-simulations",
  "--max-unresolved-trials",
  "--max-infrastructure-errors",
  "--required-domain",
  "--max-integrity-violations",
  "--metadata",
  "--out"
] as const;

export async function benchTauPlanCommand(args: string[]): Promise<number> {
  const tauExecutable = valueAfter(args, "--tau") ?? valueAfter(args, "--tau-executable");
  const workingDirectory = valueAfter(args, "--cwd") ?? valueAfter(args, "--working-directory");
  const omegaRoute = valueAfter(args, "--agent") === TAU_BENCH_OMEGA_AGENT;
  const domainsGiven = hasFlag(args, "--all-domains") || valuesAfter(args, "--domain").length > 0;
  const manifest = createTauBenchReferenceRunManifest({
    // The Omega route defaults to the domains it covers (telecom), not the three core domains.
    ...(omegaRoute && !domainsGiven ? {} : { domains: tauDomainsFromArgs(args) }),
    ...(valueAfter(args, "--tau2-checkout") !== undefined ? { tau2Checkout: valueAfter(args, "--tau2-checkout")! } : {}),
    agentLlm: requiredValue(args, "--agent-llm"),
    userLlm: requiredValue(args, "--user-llm"),
    ...(valueAfter(args, "--agent") !== undefined ? { agent: valueAfter(args, "--agent")! } : {}),
    ...(valueAfter(args, "--user") !== undefined ? { user: valueAfter(args, "--user")! } : {}),
    ...(optionalPositiveInt(args, "--num-trials") !== undefined ? { numTrials: optionalPositiveInt(args, "--num-trials")! } : {}),
    ...(optionalPositiveInt(args, "--num-tasks") !== undefined ? { numTasks: optionalPositiveInt(args, "--num-tasks")! } : {}),
    taskIds: valuesAfter(args, "--task-id"),
    ...(valueAfter(args, "--task-split-name") !== undefined ? { taskSplitName: valueAfter(args, "--task-split-name")! } : {}),
    ...(valueAfter(args, "--task-set-name") !== undefined ? { taskSetName: valueAfter(args, "--task-set-name")! } : {}),
    ...(optionalPositiveInt(args, "--max-steps") !== undefined ? { maxSteps: optionalPositiveInt(args, "--max-steps")! } : {}),
    ...(optionalPositiveInt(args, "--max-errors") !== undefined ? { maxErrors: optionalPositiveInt(args, "--max-errors")! } : {}),
    ...(optionalPositiveInt(args, "--max-concurrency") !== undefined ? { maxConcurrency: optionalPositiveInt(args, "--max-concurrency")! } : {}),
    ...(optionalInt(args, "--seed") !== undefined ? { seed: optionalInt(args, "--seed")! } : {}),
    ...(optionalNumber(args, "--timeout") !== undefined ? { timeoutSeconds: optionalNumber(args, "--timeout")! } : {}),
    ...(valueAfter(args, "--save-to-prefix") !== undefined ? { saveToPrefix: valueAfter(args, "--save-to-prefix")! } : {}),
    ...(tauExecutable !== undefined ? { tauExecutable } : {}),
    ...(workingDirectory !== undefined ? { workingDirectory } : {}),
    env: valuesAfter(args, "--env"),
    extraArgs: valuesAfter(args, "--extra-arg"),
    ...(valueAfter(args, "--retrieval-config") !== undefined ? { retrievalConfig: valueAfter(args, "--retrieval-config")! } : {}),
    audioNative: hasFlag(args, "--audio-native"),
    ...(valueAfter(args, "--audio-native-provider") !== undefined ? { audioNativeProvider: valueAfter(args, "--audio-native-provider")! } : {}),
    ...(valueAfter(args, "--audio-native-model") !== undefined ? { audioNativeModel: valueAfter(args, "--audio-native-model")! } : {}),
    ...(valueAfter(args, "--speech-complexity") !== undefined ? { speechComplexity: valueAfter(args, "--speech-complexity")! } : {}),
    ...(valueAfter(args, "--dataset-version") !== undefined ? { datasetVersion: valueAfter(args, "--dataset-version")! } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, manifest);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      manifest
    });
    return 0;
  }
  printTauManifest(manifest, out);
  return 0;
}

export async function benchTauImportCommand(args: string[]): Promise<number> {
  const paths = [...valuesAfter(args, "--path"), ...positionalArgs(args, TAU_IMPORT_VALUE_FLAGS)];
  if (paths.length === 0) {
    throw new Error("Usage: omega bench tau-import <resultsDir|results.json|submission.json...> [--manifest manifest.json] [--out evidence.json] [--json]");
  }
  const manifestPath = valueAfter(args, "--manifest");
  const manifest = manifestPath !== undefined ? parseTauManifest(await readJsonFile(manifestPath), manifestPath) : undefined;
  const evidence = await importTauBenchReferenceRunEvidence({
    paths,
    ...(manifest !== undefined ? { manifest } : {}),
    ...(valueAfter(args, "--dataset-version") !== undefined ? { datasetVersion: valueAfter(args, "--dataset-version")! } : {}),
    ...(valueAfter(args, "--source-url") !== undefined
      ? { sourceRepository: { url: valueAfter(args, "--source-url")!, ...(valueAfter(args, "--source-commit") !== undefined ? { commit: valueAfter(args, "--source-commit")! } : {}) } }
      : valueAfter(args, "--source-commit") !== undefined
        ? { sourceRepository: { url: manifest?.sourceRepository.url ?? "https://github.com/sierra-research/tau2-bench", commit: valueAfter(args, "--source-commit")! } }
        : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, evidence);
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      evidence
    });
    return 0;
  }
  printTauEvidence(evidence, out);
  return 0;
}

export async function benchTauGateCommand(args: string[]): Promise<number> {
  const evidencePath = valueAfter(args, "--evidence") ?? positionalArgs(args, TAU_GATE_VALUE_FLAGS)[0];
  if (evidencePath === undefined) {
    throw new Error("Usage: omega bench tau-gate <evidence.json> [--min-pass-at-k 4:0.5] [--require-core-domains] [--out eval-result.json] [--json]");
  }
  const evidence = parseTauEvidence(await readJsonFile(evidencePath), evidencePath);
  const gate = createTauBenchReferenceGateResult(evidence, {
    ...(valueAfter(args, "--id") !== undefined ? { id: valueAfter(args, "--id")! } : {}),
    ...(valueAfter(args, "--name") !== undefined ? { name: valueAfter(args, "--name")! } : {}),
    ...(optionalNumber(args, "--min-success-rate") !== undefined ? { minSuccessRate: optionalNumber(args, "--min-success-rate")! } : {}),
    ...(optionalNumber(args, "--min-average-reward") !== undefined ? { minAverageReward: optionalNumber(args, "--min-average-reward")! } : {}),
    minPassAtK: minPassAtKFromArgs(args),
    ...(optionalPositiveInt(args, "--min-trials") !== undefined ? { minTrials: optionalPositiveInt(args, "--min-trials")! } : {}),
    ...(optionalPositiveInt(args, "--min-evaluated-simulations") !== undefined ? { minEvaluatedSimulations: optionalPositiveInt(args, "--min-evaluated-simulations")! } : {}),
    ...(optionalNonNegativeInt(args, "--max-unresolved-trials") !== undefined ? { maxUnresolvedTrials: optionalNonNegativeInt(args, "--max-unresolved-trials")! } : {}),
    ...(optionalNonNegativeInt(args, "--max-infrastructure-errors") !== undefined ? { maxInfrastructureErrors: optionalNonNegativeInt(args, "--max-infrastructure-errors")! } : {}),
    requiredDomains: valuesAfter(args, "--required-domain"),
    requireCoreDomains: hasFlag(args, "--require-core-domains"),
    requireDatasetPinned: hasFlag(args, "--require-dataset-pinned"),
    requireConsistentModelConfig: hasFlag(args, "--require-consistent-model-config"),
    ...(optionalNonNegativeInt(args, "--max-integrity-violations") !== undefined ? { maxIntegrityViolations: optionalNonNegativeInt(args, "--max-integrity-violations")! } : {}),
    ...(metadataFromCliArgs(args) !== undefined ? { metadata: metadataFromCliArgs(args)! } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, withOmegaEvidenceIntegrity(gate.evalResult));
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      gate
    });
    return verdictCode(gate.passed ? 0 : 1);
  }
  printTauGate(gate, out);
  return verdictCode(gate.passed ? 0 : 1);
}

function printTauManifest(manifest: TauBenchReferenceRunManifest, out: string | undefined): void {
  process.stdout.write([
    `Tau-bench manifest: ${manifest.id}`,
    `Domains: ${manifest.domains.join(", ")}`,
    `Modality: ${manifest.modality}`,
    `Trials: ${manifest.numTrials}`,
    `Agent: ${tauAgentLabel(manifest)}`,
    manifest.agent !== TAU_BENCH_OMEGA_AGENT ? `To run Omega instead: add ${TAU_BENCH_OMEGA_AGENT_FLAG} (telecom domain; needs a git checkout of omega, see the omega bench reference)` : undefined,
    `Agent LLM: ${manifest.agentLlm}`,
    `User LLM: ${manifest.userLlm}`,
    out !== undefined ? `Manifest written: ${out}` : undefined,
    "",
    "Commands:",
    ...manifest.commands.map((command) => `  ${command.domain}: ${command.command.join(" ")}`),
    "",
    "Integrity:",
    `  Dry plan: ${manifest.integrity.commandIsDryPlan ? "yes" : "no"}`,
    `  Leaderboard candidate: ${manifest.integrity.leaderboardComparableCandidate ? "yes" : "no"}`,
    ...manifest.integrity.antiLeakNotes.map((note) => `  - ${note}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

/** The manifest's agent label; manifests written before the label existed fall back to the agent name. */
function tauAgentLabel(manifest: TauBenchReferenceRunManifest): string {
  if (typeof manifest.agentLabel === "string" && manifest.agentLabel.length > 0) {
    return manifest.agentLabel;
  }
  return manifest.agent === TAU_BENCH_BUILTIN_AGENT ? TAU_BENCH_BUILTIN_AGENT_LABEL : `tau2 agent "${manifest.agent}" (not Omega)`;
}

function printTauEvidence(evidence: TauBenchReferenceRunEvidence, out: string | undefined): void {
  process.stdout.write([
    `Tau-bench evidence: ${evidence.id}`,
    `Domains: ${evidence.summary.domains.join(", ")}`,
    `Source: ${evidence.summary.sourceKind}`,
    `Trials: ${evidence.summary.totalSimulations}`,
    `Evaluated: ${evidence.summary.evaluatedSimulations}`,
    `Success rate: ${evidence.summary.successRate.toFixed(4)}`,
    `Pass^k: ${JSON.stringify(evidence.summary.passAtK)}`,
    out !== undefined ? `Evidence written: ${out}` : undefined,
    "",
    "Integrity:",
    `  Transcripts redacted: ${evidence.integrity.transcriptsRedacted ? "yes" : "no"}`,
    `  Raw messages imported: ${evidence.integrity.rawMessagesImported ? "yes" : "no"}`,
    `  Integrity violations: ${evidence.integrity.integrityViolations}`
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function printTauGate(gate: ReturnType<typeof createTauBenchReferenceGateResult>, out: string | undefined): void {
  process.stdout.write([
    `Tau-bench gate: ${gate.passed ? "passed" : "failed"}`,
    `Eval result: ${gate.evalResult.id}`,
    `Score: ${gate.evalResult.score.toFixed(4)}`,
    out !== undefined ? `Eval result written: ${out}` : undefined,
    gate.reasons.length > 0 ? "" : undefined,
    gate.reasons.length > 0 ? "Reasons:" : undefined,
    ...gate.reasons.map((reason) => `- ${reason}`)
  ].filter((line): line is string => line !== undefined).join("\n") + "\n");
}

function tauDomainsFromArgs(args: readonly string[]): readonly TauBenchDomainName[] {
  if (hasFlag(args, "--all-domains")) {
    return TAU_BENCH_DOMAINS;
  }
  const domains = valuesAfter(args, "--domain");
  if (domains.length === 0) {
    return TAU_BENCH_CORE_DOMAINS;
  }
  return domains.map(tauDomainFromArg);
}

function tauDomainFromArg(value: string): TauBenchDomainName {
  if (!TAU_BENCH_DOMAINS.includes(value as TauBenchDomainName)) {
    throw new Error(`Unsupported tau-bench domain ${value}.`);
  }
  return value as TauBenchDomainName;
}

function minPassAtKFromArgs(args: readonly string[]): Readonly<Record<string, number>> {
  const entries: Array<[string, number]> = [];
  for (const raw of valuesAfter(args, "--min-pass-at-k")) {
    const [k, value] = raw.split(":");
    if (k === undefined || value === undefined || !/^[1-9]\d*$/.test(k)) {
      throw new Error(`Invalid --min-pass-at-k value ${raw}; expected k:score, e.g. 4:0.5.`);
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid --min-pass-at-k score ${value}.`);
    }
    entries.push([k, parsed]);
  }
  return Object.fromEntries(entries);
}

function parseTauManifest(value: unknown, label: string): TauBenchReferenceRunManifest {
  const object = asJsonObject(value, label);
  if (object.protocol !== "omega-tau-bench-reference-run-manifest/v0") {
    throw new Error(`Expected tau-bench manifest at ${label}.`);
  }
  return object as unknown as TauBenchReferenceRunManifest;
}

function parseTauEvidence(value: unknown, label: string): TauBenchReferenceRunEvidence {
  const object = asJsonObject(value, label);
  if (object.protocol !== "omega-tau-bench-reference-run-evidence/v0") {
    throw new Error(`Expected tau-bench evidence at ${label}.`);
  }
  return object as unknown as TauBenchReferenceRunEvidence;
}

function asJsonObject(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected object at ${label}.`);
  }
  return value as JsonObject;
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function requiredValue(args: readonly string[], flag: string): string {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    throw new Error(`${flag} is required.`);
  }
  return value;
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
    const arg = args[index];
    const next = args[index + 1];
    if (arg === flag && next !== undefined) {
      values.push(next);
    }
  }
  return values;
}

function positionalArgs(args: readonly string[], valueFlags: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) {
      continue;
    }
    if (arg === "--json" || arg === "--all-domains" || arg === "--audio-native" || arg === "--require-core-domains" || arg === "--require-dataset-pinned" || arg === "--require-consistent-model-config") {
      continue;
    }
    if (valueFlags.includes(arg)) {
      index += 1;
      continue;
    }
    if (!arg.startsWith("--")) {
      values.push(arg);
    }
  }
  return values;
}

function optionalInt(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`${flag} must be an integer.`);
  }
  return parsed;
}

function optionalPositiveInt(args: readonly string[], flag: string): number | undefined {
  const parsed = optionalInt(args, flag);
  if (parsed !== undefined && parsed < 1) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return parsed;
}

function optionalNonNegativeInt(args: readonly string[], flag: string): number | undefined {
  const parsed = optionalInt(args, flag);
  if (parsed !== undefined && parsed < 0) {
    throw new Error(`${flag} must be a non-negative integer.`);
  }
  return parsed;
}

function optionalNumber(args: readonly string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} must be a finite number.`);
  }
  return parsed;
}

function metadataFromCliArgs(args: readonly string[]): JsonObject | undefined {
  const entries = valuesAfter(args, "--metadata");
  if (entries.length === 0) {
    return undefined;
  }
  const metadata: Record<string, unknown> = {};
  for (const entry of entries) {
    const equals = entry.indexOf("=");
    if (equals <= 0) {
      throw new Error(`Invalid --metadata value ${entry}; expected key=value.`);
    }
    metadata[entry.slice(0, equals)] = parseMetadataValue(entry.slice(equals + 1));
  }
  return metadata as JsonObject;
}

function parseMetadataValue(value: string): unknown {
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  const number = Number(value);
  return Number.isFinite(number) && value.trim() !== "" ? number : value;
}

// Known issue #80: a gate's --out eval result is release evidence (omega release create --eval-result), so it
// records a sha256 digest of its content. Imported last (imports are hoisted) so the line numbers above are unchanged.
import { withOmegaEvidenceIntegrity } from "@omega/core";
import { verdictCode } from "./telemetry/exit-reason.js";
