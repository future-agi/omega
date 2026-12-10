import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES,
  parseTerminalBenchOfficialCampaignExactParityProofArtifact,
  parseTerminalBenchOfficialCampaignPlan,
  type TerminalBenchOfficialCampaignPlan,
  type TerminalBenchOfficialCampaignScaleStage
} from "./official-campaign-plan.js";
import {
  createTerminalBenchOfficialCampaignReceipt,
  parseTerminalBenchOfficialCampaignReceipt
} from "./official-campaign-receipt.js";
import { createTerminalBenchOfficialCampaignHarborExecutor } from "./official-campaign-harbor.js";
import {
  parseTerminalBenchOfficialRunManifestArtifact
} from "./official-results.js";
import {
  FileTerminalBenchOfficialCampaignStateStore,
  runTerminalBenchOfficialCampaign,
  type TerminalBenchOfficialCampaignTrialExecutor
} from "./official-campaign-runner.js";
import {
  assertTerminalBenchOfficialCampaignStagePlanGate,
  createTerminalBenchOfficialCampaignStagePlan
} from "./official-campaign-stages.js";

export interface TerminalBenchOfficialCampaignCommandDependencies {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  /** Trusted embedding-provided fingerprint of its installed alpha-parity runtime. */
  readonly runtimeAgentParityFingerprint?: string;
  readonly createHarborExecutor?: (options: {
    readonly inheritOutput: boolean;
    readonly resumeDeadOwner: boolean;
    readonly runtimeAgentParityFingerprint?: string;
  }) => TerminalBenchOfficialCampaignTrialExecutor;
}

/** Validated, non-authorizing inputs used by the CLI credential boundary. */
export interface TerminalBenchOfficialCampaignPreparedExecution {
  readonly plan: TerminalBenchOfficialCampaignPlan;
  readonly openAiOAuthUsed: boolean;
  readonly statePath: string;
  readonly receiptPath: string;
  readonly json: boolean;
  readonly resumeDeadOwner: boolean;
}

/**
 * Package-level CLI command surface. `run` is dry-run by default; Harbor is
 * only invoked after an explicit `--execute`, so planning/tests cannot spend.
 */
export async function runTerminalBenchOfficialCampaignCommand(
  args: readonly string[],
  dependencies: TerminalBenchOfficialCampaignCommandDependencies = {}
): Promise<number> {
  const stdout = dependencies.stdout ?? ((text) => process.stdout.write(text));
  const stderr = dependencies.stderr ?? ((text) => process.stderr.write(text));
  try {
    const command = args[0] ?? "help";
    if (command === "help" || command === "--help" || command === "-h") {
      if (args.length > 1) {
        throw new Error(`Unexpected argument for help: ${args[1]}.`);
      }
      stdout(usage());
      return 0;
    }
    if (command === "plan") {
      const commandArgs = args.slice(1);
      assertCampaignFlags(commandArgs, "plan", {
        values: [
          "--stage",
          "--campaign-id",
          "--manifest",
          "--parity-proof",
          "--concurrency",
          "--out",
          "--previous-receipt"
        ],
        booleans: ["--json"]
      });
      await planCommand(commandArgs, stdout);
      return 0;
    }
    if (command === "run") {
      const commandArgs = args.slice(1);
      assertCampaignFlags(commandArgs, "run", {
        values: [
          "--plan",
          "--parity-proof",
          "--previous-receipt",
          "--state",
          "--receipt-out"
        ],
        booleans: ["--execute", "--json", "--resume-dead-owner"]
      });
      return await runCommand(commandArgs, stdout, dependencies);
    }
    if (command === "unlock") {
      const commandArgs = args.slice(1);
      assertCampaignFlags(commandArgs, "unlock", {
        values: ["--state"],
        booleans: ["--force", "--json"]
      });
      await unlockCommand(commandArgs, stdout);
      return 0;
    }
    throw new Error(`Unknown official campaign command: ${command}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`Official campaign command failed: ${message}\n`);
    return 1;
  }
}

/**
 * Parses and gates an explicit campaign execution without launching it. This
 * carries no execution authority; the public bench command still refuses an
 * OAuth claim, while the CLI validates its credential before using the result.
 */
export async function prepareTerminalBenchOfficialCampaignExecution(
  args: readonly string[]
): Promise<TerminalBenchOfficialCampaignPreparedExecution> {
  if (args[0] !== "run") {
    throw new Error("Official campaign execution preparation requires the run command.");
  }
  const commandArgs = args.slice(1);
  assertCampaignFlags(commandArgs, "run", {
    values: ["--plan", "--parity-proof", "--previous-receipt", "--state", "--receipt-out"],
    booleans: ["--execute", "--json", "--resume-dead-owner"]
  });
  if (!hasFlag(commandArgs, "--execute")) {
    throw new Error("Official campaign execution preparation requires --execute.");
  }
  const loaded = await loadRunCommand(commandArgs);
  return {
    plan: loaded.plan,
    openAiOAuthUsed: loaded.exactParityProof.openAiOAuthUsed,
    statePath: requiredFlag(commandArgs, "--state"),
    receiptPath: requiredFlag(commandArgs, "--receipt-out"),
    json: hasFlag(commandArgs, "--json"),
    resumeDeadOwner: hasFlag(commandArgs, "--resume-dead-owner")
  };
}

async function planCommand(args: readonly string[], stdout: (text: string) => void): Promise<void> {
  const manifestPath = requiredFlag(args, "--manifest");
  const proofPath = requiredFlag(args, "--parity-proof");
  const outputPath = requiredFlag(args, "--out");
  const stage = scaleStageFlag(requiredFlag(args, "--stage"));
  const concurrency = positiveIntegerFlag(requiredFlag(args, "--concurrency"), "--concurrency");
  const manifest = parseTerminalBenchOfficialRunManifestArtifact(await readJson(manifestPath), manifestPath);
  const exactParityProof = parseTerminalBenchOfficialCampaignExactParityProofArtifact(
    await readJson(proofPath),
    proofPath,
    manifest
  );
  const previousReceiptPath = valueAfter(args, "--previous-receipt");
  const previousCampaignReceipt = previousReceiptPath === undefined
    ? undefined
    : parseTerminalBenchOfficialCampaignReceipt(await readJson(previousReceiptPath), previousReceiptPath);
  const plan = createTerminalBenchOfficialCampaignStagePlan({
    campaignId: requiredFlag(args, "--campaign-id"),
    manifest,
    stage,
    concurrency,
    exactParityProof,
    ...(previousCampaignReceipt !== undefined ? { previousCampaignReceipt } : {})
  });
  await writeJson(outputPath, plan);
  stdout(render({
    command: "plan",
    planId: plan.id,
    stage: plan.scaleStage,
    trials: plan.totalTrials,
    concurrency: plan.concurrency,
    output: outputPath,
    launched: false
  }, hasFlag(args, "--json")));
}

async function runCommand(
  args: readonly string[],
  stdout: (text: string) => void,
  dependencies: TerminalBenchOfficialCampaignCommandDependencies
): Promise<number> {
  const loaded = await loadRunCommand(args);
  const { plan, exactParityProof } = loaded;

  if (!hasFlag(args, "--execute")) {
    const result = await runTerminalBenchOfficialCampaign({ plan, mode: "dry-run" });
    stdout(render({
      command: "run",
      planId: plan.id,
      stage: plan.scaleStage,
      launched: false,
      summary: result.summary
    }, hasFlag(args, "--json")));
    return 0;
  }

  if (exactParityProof.openAiOAuthUsed) {
    throw new Error(
      "This exact-parity proof claims OpenAI OAuth. Release execution must use " +
      "`omega bench official-campaign run --execute --omega-codex-oauth` so Omega can bind the credential."
    );
  }

  const statePath = requiredFlag(args, "--state");
  const receiptPath = requiredFlag(args, "--receipt-out");
  const runtimeAgentParityFingerprint = dependencies.runtimeAgentParityFingerprint;
  const resumeDeadOwner = hasFlag(args, "--resume-dead-owner");
  const executor = dependencies.createHarborExecutor?.({
    inheritOutput: !hasFlag(args, "--json"),
    resumeDeadOwner,
    ...(runtimeAgentParityFingerprint !== undefined ? { runtimeAgentParityFingerprint } : {})
  }) ?? createTerminalBenchOfficialCampaignHarborExecutor({
    inheritOutput: !hasFlag(args, "--json"),
    resumeDeadOwner,
    ...(runtimeAgentParityFingerprint !== undefined ? { runtimeAgentParityFingerprint } : {})
  });
  const result = await runTerminalBenchOfficialCampaign({
    plan,
    mode: "official",
    store: new FileTerminalBenchOfficialCampaignStateStore(statePath),
    executor
  });
  let campaignReceiptId: string | undefined;
  if (result.state !== undefined && result.summary.failedTrials === 0 && result.summary.remainingTrials === 0) {
    const receipt = createTerminalBenchOfficialCampaignReceipt({
      plan,
      state: result.state,
      summary: result.summary
    });
    await writeJson(receiptPath, receipt);
    campaignReceiptId = receipt.id;
  }
  stdout(render({
    command: "run",
    planId: plan.id,
    stage: plan.scaleStage,
    launched: result.summary.launchedThisRun > 0,
    state: statePath,
    ...(campaignReceiptId !== undefined ? { receipt: receiptPath, campaignReceiptId } : {}),
    summary: result.summary
  }, hasFlag(args, "--json")));
  return result.summary.failedTrials === 0 && result.summary.remainingTrials === 0 ? 0 : 1;
}

async function loadRunCommand(args: readonly string[]) {
  const planPath = requiredFlag(args, "--plan");
  const proofPath = requiredFlag(args, "--parity-proof");
  const plan = parseTerminalBenchOfficialCampaignPlan(await readJson(planPath), planPath);
  const exactParityProof = parseTerminalBenchOfficialCampaignExactParityProofArtifact(
    await readJson(proofPath),
    proofPath,
    plan.baseManifest
  );
  const previousReceiptPath = valueAfter(args, "--previous-receipt");
  const previousCampaignReceipt = previousReceiptPath === undefined
    ? undefined
    : parseTerminalBenchOfficialCampaignReceipt(await readJson(previousReceiptPath), previousReceiptPath);
  assertTerminalBenchOfficialCampaignStagePlanGate({
    plan,
    exactParityProof,
    ...(previousCampaignReceipt !== undefined ? { previousCampaignReceipt } : {})
  });
  return { plan, exactParityProof };
}

async function unlockCommand(args: readonly string[], stdout: (text: string) => void): Promise<void> {
  if (!hasFlag(args, "--force")) {
    throw new Error("unlock requires --force because it removes another process's stale resume lease.");
  }
  const statePath = requiredFlag(args, "--state");
  await new FileTerminalBenchOfficialCampaignStateStore(statePath).forceUnlock();
  stdout(render({ command: "unlock", state: statePath, unlocked: true }, hasFlag(args, "--json")));
}

function scaleStageFlag(value: string): TerminalBenchOfficialCampaignScaleStage {
  const parsed = Number(value);
  if (TERMINAL_BENCH_OFFICIAL_CAMPAIGN_SCALE_STAGES.some((stage) => stage === parsed)) {
    return parsed as TerminalBenchOfficialCampaignScaleStage;
  }
  throw new Error("--stage must be 1, 10, 100, 1000, or 10000.");
}

function positiveIntegerFlag(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return parsed;
}

function requiredFlag(args: readonly string[], flag: string): string {
  const value = valueAfter(args, flag);
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`Missing required ${flag}.`);
  }
  return value;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function assertCampaignFlags(
  args: readonly string[],
  command: "plan" | "run" | "unlock",
  allowed: {
    readonly values: readonly string[];
    readonly booleans: readonly string[];
  }
): void {
  const valueFlags = new Set(allowed.values);
  const booleanFlags = new Set(allowed.booleans);
  const seen = new Set<string>();

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    const acceptsValue = valueFlags.has(argument);
    if (!acceptsValue && !booleanFlags.has(argument)) {
      const label = argument.startsWith("-") ? "flag" : "argument";
      throw new Error(`${label === "flag" ? "Unknown flag" : "Unexpected argument"} for ${command}: ${argument}.`);
    }
    if (seen.has(argument)) {
      throw new Error(`Duplicate flag for ${command}: ${argument}.`);
    }
    seen.add(argument);

    if (acceptsValue) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for ${argument}.`);
      }
      index += 1;
    }
  }
}

async function readJson(filePath: string): Promise<unknown> {
  return JSON.parse(await readFile(filePath, "utf8")) as unknown;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`
  );
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temporaryPath, filePath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

function render(value: Record<string, unknown>, json: boolean): string {
  if (json) {
    return `${JSON.stringify(value, null, 2)}\n`;
  }
  const summary = value.summary as Record<string, unknown> | undefined;
  return [
    `Official campaign ${String(value.command)}: ${String(value.planId ?? "")}`.trim(),
    value.stage !== undefined ? `Stage: ${String(value.stage)} trials` : undefined,
    value.trials !== undefined ? `Planned trials: ${String(value.trials)}` : undefined,
    value.concurrency !== undefined ? `Campaign concurrency: ${String(value.concurrency)}` : undefined,
    value.output !== undefined ? `Plan written: ${String(value.output)}` : undefined,
    value.state !== undefined ? `State: ${String(value.state)}` : undefined,
    value.receipt !== undefined ? `Campaign receipt: ${String(value.receipt)}` : undefined,
    value.launched === false ? "Harbor launch: dry-run only" : undefined,
    summary !== undefined ? `Official grader trials: ${String(summary.completedOfficialGraderTrials ?? 0)}/${String(summary.plannedTrials ?? 0)}` : undefined,
    summary !== undefined ? `Resolved official grades: ${String(summary.resolvedOfficialGraderTrials ?? 0)}` : undefined,
    summary !== undefined ? `Failed executions: ${String(summary.failedTrials ?? 0)}` : undefined,
    summary !== undefined ? `Retryable ungraded provider transports: ${String(summary.retryableUngradedFailures ?? 0)}` : undefined,
    value.unlocked === true ? "State lease removed." : undefined
  ].filter((line): line is string => line !== undefined && line.length > 0).join("\n") + "\n";
}

function usage(): string {
  return [
    "Usage:",
    "  omega-terminal-bench-official-campaign plan --stage 1|10|100|1000|10000 --campaign-id ID --manifest manifest.json --parity-proof parity.json --concurrency N --out plan.json [--previous-receipt receipt.json]",
    "  omega-terminal-bench-official-campaign run --plan plan.json --parity-proof parity.json [--previous-receipt receipt.json] [--execute --state state.json --receipt-out receipt.json --resume-dead-owner]",
    "  omega-terminal-bench-official-campaign unlock --state state.json --force",
    "",
    "run is a no-spend dry-run unless --execute is supplied. --resume-dead-owner is required to resume an unfinished Harbor job. Invalid-parity recovery requires a trusted embedding-provided installed runtime fingerprint. OpenAI OAuth proofs must execute through the Omega CLI with --omega-codex-oauth. Stages 10, 100, 1000, and 10000 require a fully resolved, exact-parity official receipt from the preceding stage."
  ].join("\n") + "\n";
}
