import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  FileTerminalBenchOfficialCampaignStateStore,
  createTerminalBenchOfficialCampaignReceipt,
  createTerminalBenchOfficialCampaignHarborExecutor,
  prepareTerminalBenchOfficialCampaignExecution,
  runTerminalBenchOfficialCampaign,
  runTerminalBenchOfficialCampaignCommand,
  type TerminalBenchOfficialCampaignCommandDependencies,
  type TerminalBenchOfficialCampaignHarborExecutorOptions,
  type TerminalBenchOfficialCampaignPreparedExecution,
  type TerminalBenchOfficialCampaignTrialExecutor
} from "@omega/bench";
import { createAlphaParityRuntimeComposition } from "@omega/agent-harness/agent";
import { type RedactedSecret } from "./connect/redacted-secret.js";
import {
  OmegaConnectStore,
  type ConnectConfig,
  type ConnectCredential
} from "./connect/store.js";

import { benchOfficialCampaignHelp } from "./bench-official-campaign-help.js";

const OAUTH_FLAG = "--omega-codex-oauth";
const OAUTH_ENV_KEYS = [
  "OMEGA_TB_AUTH_MODE",
  "OMEGA_TB_OAUTH_TOKEN",
  "OMEGA_TB_OAUTH_ACCOUNT_ID",
  "OMEGA_TB_OAUTH_REFRESH"
] as const;
const OFFICIAL_ALPHA_PARITY_COMPOSITION_REFERENCE = createAlphaParityRuntimeComposition().reference;

/** Static installed identity for comparison with campaign-pinned evidence, never a run proof. */
export function officialCampaignAlphaParityCompositionReference() {
  return OFFICIAL_ALPHA_PARITY_COMPOSITION_REFERENCE;
}

function installedOfficialCampaignParityFingerprint(): string {
  return officialCampaignAlphaParityCompositionReference().compositionFingerprint;
}

type OfficialCampaignCommand = typeof runTerminalBenchOfficialCampaignCommand;
type HarborExecutorFactory = (
  options: TerminalBenchOfficialCampaignHarborExecutorOptions
) => TerminalBenchOfficialCampaignTrialExecutor;

export interface BenchOfficialCampaignCommandDependencies {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly store?: Pick<OmegaConnectStore, "load">;
  readonly runCampaignCommand?: OfficialCampaignCommand;
  readonly createHarborExecutor?: HarborExecutorFactory;
}

interface OpenAiOauthBinding {
  readonly credential: ConnectCredential;
  readonly accountId: string;
}

/**
 * CLI-owned OAuth boundary around the package-level official campaign command.
 * The package remains responsible for campaign planning, gating, execution, and receipts.
 */
export async function benchOfficialCampaignCommand(
  args: readonly string[],
  dependencies: BenchOfficialCampaignCommandDependencies = {}
): Promise<number> {
  const stdout = dependencies.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = dependencies.stderr ?? ((text: string) => process.stderr.write(text));

  const oauthFlagCount = args.filter((argument) => argument === OAUTH_FLAG).length;
  if (oauthFlagCount > 1) {
    stderr(`Official campaign command failed: Duplicate flag: ${OAUTH_FLAG}.\n`);
    return 1;
  }

  if (wantsHelp(args)) {
    stdout(benchOfficialCampaignHelp());
    return 0;
  }

  const campaignArgs = args.filter((arg) => arg !== OAUTH_FLAG);
  const runCampaignCommand = dependencies.runCampaignCommand ?? runTerminalBenchOfficialCampaignCommand;
  if (!isExecution(args)) {
    return runCampaignCommand(campaignArgs, { stdout, stderr });
  }
  if (!isOauthExecution(args)) {
    return runCampaignCommand(campaignArgs, {
      stdout,
      stderr,
      runtimeAgentParityFingerprint: installedOfficialCampaignParityFingerprint(),
      ...(dependencies.createHarborExecutor !== undefined
        ? { createHarborExecutor: dependencies.createHarborExecutor }
        : {})
    });
  }

  let binding: OpenAiOauthBinding | undefined;
  try {
    const prepared = dependencies.runCampaignCommand === undefined
      ? await prepareTerminalBenchOfficialCampaignExecution(campaignArgs)
      : undefined;
    const env = dependencies.env ?? process.env;
    const store = dependencies.store ?? keyStoreFor("openai", env);
    const loadedBinding = requireOpenAiOauthBinding(await store.load());
    binding = loadedBinding;

    const secureStdout = (text: string) => stdout(redactOauthBinding(text, loadedBinding));
    const secureStderr = (text: string) => stderr(redactOauthBinding(text, loadedBinding));
    const createCredentialBoundExecutor = (
      options: Parameters<NonNullable<TerminalBenchOfficialCampaignCommandDependencies["createHarborExecutor"]>>[0]
    ): TerminalBenchOfficialCampaignTrialExecutor => {
      const createHarborExecutor =
        dependencies.createHarborExecutor ?? createTerminalBenchOfficialCampaignHarborExecutor;
      return createHarborExecutor({
        ...options,
        environment: createOauthChildEnvironment(env, loadedBinding),
        runtimeAgentParityFingerprint: installedOfficialCampaignParityFingerprint()
      });
    };

    if (dependencies.runCampaignCommand !== undefined) {
      const secureDependencies: TerminalBenchOfficialCampaignCommandDependencies = {
        stdout: secureStdout,
        stderr: secureStderr,
        runtimeAgentParityFingerprint: installedOfficialCampaignParityFingerprint(),
        createHarborExecutor: createCredentialBoundExecutor
      };
      return await runCampaignCommand(campaignArgs, secureDependencies);
    }

    if (prepared === undefined || !prepared.openAiOAuthUsed) {
      throw new Error(`${OAUTH_FLAG} requires an exact-parity proof that claims OpenAI OAuth.`);
    }
    return await executeValidatedOpenAiOauthCampaign(
      prepared,
      createCredentialBoundExecutor({
        inheritOutput: !prepared.json,
        resumeDeadOwner: prepared.resumeDeadOwner,
        runtimeAgentParityFingerprint: installedOfficialCampaignParityFingerprint()
      }),
      secureStdout
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`Official campaign command failed: ${maskCaughtErrorText(error, redactOauthBinding(message, binding))}\n`);
    return 1;
  }
}

async function executeValidatedOpenAiOauthCampaign(
  prepared: TerminalBenchOfficialCampaignPreparedExecution,
  executor: TerminalBenchOfficialCampaignTrialExecutor,
  stdout: (text: string) => void
): Promise<number> {
  const result = await runTerminalBenchOfficialCampaign({
    plan: prepared.plan,
    mode: "official",
    store: new FileTerminalBenchOfficialCampaignStateStore(prepared.statePath),
    executor
  });
  let campaignReceiptId: string | undefined;
  if (result.state !== undefined && result.summary.failedTrials === 0 && result.summary.remainingTrials === 0) {
    const receipt = createTerminalBenchOfficialCampaignReceipt({
      plan: prepared.plan,
      state: result.state,
      summary: result.summary
    });
    await writeJson(prepared.receiptPath, receipt);
    campaignReceiptId = receipt.id;
  }
  stdout(renderCampaignExecution({
    command: "run",
    planId: prepared.plan.id,
    stage: prepared.plan.scaleStage,
    launched: result.summary.launchedThisRun > 0,
    state: prepared.statePath,
    ...(campaignReceiptId !== undefined
      ? { receipt: prepared.receiptPath, campaignReceiptId }
      : {}),
    summary: result.summary
  }, prepared.json));
  return result.summary.failedTrials === 0 && result.summary.remainingTrials === 0 ? 0 : 1;
}

export const runBenchOfficialCampaignCommand = benchOfficialCampaignCommand;
export { benchOfficialCampaignHelp } from "./bench-official-campaign-help.js";

function isOauthExecution(args: readonly string[]): boolean {
  return isExecution(args) && args.includes(OAUTH_FLAG);
}

function isExecution(args: readonly string[]): boolean {
  return args[0] === "run" && args.includes("--execute");
}

function wantsHelp(args: readonly string[]): boolean {
  return args.length === 0 || args[0] === "help" || args.includes("--help") || args.includes("-h");
}

function requireOpenAiOauthBinding(config: ConnectConfig): OpenAiOauthBinding {
  if (!config.tosAcknowledged) {
    throw new Error(`${OAUTH_FLAG} requires the Omega subscription/OAuth acknowledgement.`);
  }
  const credential = config.credentials.openai;
  if (credential === undefined || credential.vendor !== "openai" || credential.authMode !== "oauth") {
    throw new Error(`${OAUTH_FLAG} requires an imported OpenAI Codex OAuth credential in Omega Connect.`);
  }
  const accountId = credential.meta?.chatgptAccountId?.trim();
  if (!accountId) {
    throw new Error(`${OAUTH_FLAG} requires an account-bound OpenAI Codex OAuth credential.`);
  }
  return { credential, accountId };
}

function createOauthChildEnvironment(
  inherited: NodeJS.ProcessEnv,
  binding: OpenAiOauthBinding
): NodeJS.ProcessEnv {
  const environment = { ...inherited };
  for (const key of OAUTH_ENV_KEYS) {
    delete environment[key];
  }

  const accessToken = revealNonEmpty(binding.credential.secret, "OpenAI OAuth access token");
  environment.OMEGA_TB_AUTH_MODE = "oauth";
  environment.OMEGA_TB_OAUTH_TOKEN = accessToken;
  environment.OMEGA_TB_OAUTH_ACCOUNT_ID = binding.accountId;
  if (binding.credential.refreshToken !== undefined) {
    environment.OMEGA_TB_OAUTH_REFRESH = revealNonEmpty(
      binding.credential.refreshToken,
      "OpenAI OAuth refresh token"
    );
  }
  return environment;
}

function revealNonEmpty(secret: RedactedSecret, label: string): string {
  const value = secret.reveal();
  if (value.trim().length === 0) {
    throw new Error(`${label} is empty.`);
  }
  return value;
}

function redactOauthBinding(text: string, binding: OpenAiOauthBinding | undefined): string {
  if (binding === undefined) {
    return text;
  }
  let redacted = redactSecret(text, binding.credential.secret);
  if (binding.credential.refreshToken !== undefined) {
    redacted = redactSecret(redacted, binding.credential.refreshToken);
  }
  return redacted.split(binding.accountId).join("[redacted OpenAI OAuth account]");
}

function redactSecret(text: string, secret: RedactedSecret): string {
  const raw = secret.reveal();
  return raw.length === 0 ? text : text.split(raw).join(secret.preview());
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

function renderCampaignExecution(value: Record<string, unknown>, json: boolean): string {
  if (json) {
    return `${JSON.stringify(value, null, 2)}\n`;
  }
  const summary = value.summary as Record<string, unknown>;
  return [
    `Official campaign run: ${String(value.planId)}`,
    value.stage !== undefined ? `Stage: ${String(value.stage)} trials` : undefined,
    `State: ${String(value.state)}`,
    value.receipt !== undefined ? `Campaign receipt: ${String(value.receipt)}` : undefined,
    `Official grader trials: ${String(summary.completedOfficialGraderTrials ?? 0)}/${String(summary.plannedTrials ?? 0)}`,
    `Resolved official grades: ${String(summary.resolvedOfficialGraderTrials ?? 0)}`,
    `Failed executions: ${String(summary.failedTrials ?? 0)}`,
    `Retryable ungraded provider transports: ${String(summary.retryableUngradedFailures ?? 0)}`
  ].filter((line): line is string => line !== undefined).join("\n") + "\n";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "./environment-variable-name.js";
import { keyStoreFor } from "./chat/key-stores.js"; // appended so no line above moves
