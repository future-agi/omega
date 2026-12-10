import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  expandTerminalBenchOfficialCampaignTrial,
  type TerminalBenchOfficialCampaignExpandedTrial,
  type TerminalBenchOfficialCampaignPlan,
  type TerminalBenchOfficialCampaignTrialPlan
} from "./official-campaign-plan.js";
import {
  assertTerminalBenchOfficialCampaignTrialReceiptMatches,
  createTerminalBenchOfficialCampaignTrialReceipt,
  type TerminalBenchOfficialCampaignExecutionMode,
  type TerminalBenchOfficialCampaignTrialExecutionResult,
  type TerminalBenchOfficialCampaignTrialReceipt
} from "./official-campaign-receipt.js";
import type { TerminalBenchOfficialRunEvidence } from "./types.js";

export const OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_STATE_PROTOCOL =
  "omega-terminal-bench-official-campaign-state/v1" as const;

export type TerminalBenchOfficialCampaignRunMode = TerminalBenchOfficialCampaignExecutionMode | "dry-run";
export type TerminalBenchOfficialCampaignTrialStatus = "pending" | "running" | "completed" | "failed" | "retryable";

export interface TerminalBenchOfficialCampaignRetryableFailure {
  readonly protocol: "omega-terminal-bench-campaign-retryable-failure/v0";
  readonly category: "provider_transport";
  readonly causeCodes: readonly string[];
}

export interface TerminalBenchOfficialCampaignTrialState {
  readonly trialId: string;
  readonly status: TerminalBenchOfficialCampaignTrialStatus;
  readonly launchCount: number;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly lastError?: string;
  readonly retryableFailure?: TerminalBenchOfficialCampaignRetryableFailure;
  readonly receipt?: TerminalBenchOfficialCampaignTrialReceipt;
}

export interface TerminalBenchOfficialCampaignState {
  readonly protocol: typeof OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_STATE_PROTOCOL;
  readonly campaignId: string;
  readonly planId: string;
  readonly executionMode: TerminalBenchOfficialCampaignExecutionMode;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly agentParityFingerprint?: string;
  readonly trials: readonly TerminalBenchOfficialCampaignTrialState[];
}

export interface TerminalBenchOfficialCampaignStateStore {
  load(): Promise<TerminalBenchOfficialCampaignState | undefined>;
  save(state: TerminalBenchOfficialCampaignState): Promise<void>;
}

/** Optional lease used by durable stores to prevent concurrent resume writers. */
export interface TerminalBenchOfficialCampaignStateStoreLease {
  acquire(): Promise<void>;
  release(): Promise<void>;
}

export type TerminalBenchOfficialCampaignTrialExecutor = (
  trial: TerminalBenchOfficialCampaignExpandedTrial
) => Promise<TerminalBenchOfficialCampaignTrialExecutionResult>;

export interface TerminalBenchOfficialCampaignRunOptions {
  readonly plan: TerminalBenchOfficialCampaignPlan;
  readonly mode: TerminalBenchOfficialCampaignRunMode;
  readonly store?: TerminalBenchOfficialCampaignStateStore;
  readonly executor?: TerminalBenchOfficialCampaignTrialExecutor;
  readonly now?: () => string;
}

export interface TerminalBenchOfficialCampaignRunSummary {
  readonly mode: TerminalBenchOfficialCampaignRunMode;
  readonly plannedTrials: number;
  readonly launchedThisRun: number;
  readonly skippedFromValidReceipts: number;
  readonly invalidatedStoredReceipts: number;
  readonly dryRunTrials: number;
  readonly completedIntegrationTrials: number;
  readonly completedOfficialGraderTrials: number;
  readonly resolvedOfficialGraderTrials: number;
  readonly unresolvedOfficialGraderTrials: number;
  readonly failedTrials: number;
  readonly retryableUngradedFailures: number;
  readonly remainingTrials: number;
  readonly agentParityFingerprint?: string;
}

export interface TerminalBenchOfficialCampaignRunResult {
  readonly plan: TerminalBenchOfficialCampaignPlan;
  readonly state?: TerminalBenchOfficialCampaignState;
  readonly summary: TerminalBenchOfficialCampaignRunSummary;
}

export class InMemoryTerminalBenchOfficialCampaignStateStore implements TerminalBenchOfficialCampaignStateStore {
  private state: TerminalBenchOfficialCampaignState | undefined;

  async load(): Promise<TerminalBenchOfficialCampaignState | undefined> {
    return this.state === undefined ? undefined : structuredClone(this.state);
  }

  async save(state: TerminalBenchOfficialCampaignState): Promise<void> {
    this.state = structuredClone(state);
  }
}

export class FileTerminalBenchOfficialCampaignStateStore implements TerminalBenchOfficialCampaignStateStore {
  private heldLock: { readonly path: string; readonly token: string } | undefined;

  constructor(readonly filePath: string) {}

  async load(): Promise<TerminalBenchOfficialCampaignState | undefined> {
    try {
      return parseTerminalBenchOfficialCampaignState(
        JSON.parse(await readFile(this.filePath, "utf8")) as unknown,
        this.filePath
      );
    } catch (error) {
      if (isMissingFileError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async save(state: TerminalBenchOfficialCampaignState): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = path.join(
      path.dirname(this.filePath),
      `.${path.basename(this.filePath)}.${process.pid}.${randomUUID()}.tmp`
    );
    try {
      await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }

  async acquire(): Promise<void> {
    if (this.heldLock !== undefined) {
      throw new Error(`Official campaign state lease is already held: ${this.filePath}`);
    }
    const lockPath = `${this.filePath}.lock`;
    const token = randomUUID();
    await mkdir(path.dirname(lockPath), { recursive: true });
    try {
      // mkdir is atomic on a shared local filesystem, unlike check-then-write.
      await mkdir(lockPath);
    } catch (error) {
      if (isAlreadyExistsError(error)) {
        throw new Error(`Official campaign state is locked: ${lockPath}. Refuse concurrent resume execution.`);
      }
      throw error;
    }
    try {
      await writeFile(
        path.join(lockPath, "owner.json"),
        `${JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() })}\n`,
        "utf8"
      );
      this.heldLock = { path: lockPath, token };
    } catch (error) {
      await rm(lockPath, { recursive: true, force: true });
      throw error;
    }
  }

  async release(): Promise<void> {
    const heldLock = this.heldLock;
    if (heldLock === undefined) {
      return;
    }
    this.heldLock = undefined;
    try {
      const owner = JSON.parse(await readFile(path.join(heldLock.path, "owner.json"), "utf8")) as unknown;
      if (!isRecord(owner) || owner.token !== heldLock.token) {
        throw new Error(`Official campaign state lease ownership changed: ${heldLock.path}`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Official campaign state lease ownership changed:")) {
        throw error;
      }
      if (isMissingFileError(error)) {
        return;
      }
      throw error;
    }
    await rm(heldLock.path, { recursive: true, force: true });
  }

  /** Explicit recovery only; the runner never removes another process's lease. */
  async forceUnlock(): Promise<void> {
    if (this.heldLock !== undefined) {
      throw new Error("Cannot force-unlock a campaign state lease held by this process.");
    }
    await rm(`${this.filePath}.lock`, { recursive: true, force: true });
  }
}

export async function runTerminalBenchOfficialCampaign(
  options: TerminalBenchOfficialCampaignRunOptions
): Promise<TerminalBenchOfficialCampaignRunResult> {
  if (options.mode === "dry-run") {
    return {
      plan: options.plan,
      summary: {
        mode: "dry-run",
        plannedTrials: options.plan.totalTrials,
        launchedThisRun: 0,
        skippedFromValidReceipts: 0,
        invalidatedStoredReceipts: 0,
        dryRunTrials: options.plan.totalTrials,
        completedIntegrationTrials: 0,
        completedOfficialGraderTrials: 0,
        resolvedOfficialGraderTrials: 0,
        unresolvedOfficialGraderTrials: 0,
        failedTrials: 0,
        retryableUngradedFailures: 0,
        remainingTrials: options.plan.totalTrials,
        ...(options.plan.expectedAgentParityFingerprint !== undefined
          ? { agentParityFingerprint: options.plan.expectedAgentParityFingerprint }
          : {})
      }
    };
  }
  if (options.store === undefined || options.executor === undefined) {
    throw new Error("Official campaign execution requires both a resumable state store and a trial executor.");
  }

  const lease = isLeaseStore(options.store) ? options.store : undefined;
  if (lease !== undefined) {
    await lease.acquire();
  }
  try {
    const executionMode: TerminalBenchOfficialCampaignExecutionMode = options.mode;
    const now = options.now ?? (() => new Date().toISOString());
    const loaded = await options.store.load();
    const normalized = normalizeCampaignState(options.plan, executionMode, loaded, now());
    let state = normalized.state;
    await options.store.save(state);

    let launchedThisRun = 0;
    let updateQueue: Promise<void> = Promise.resolve();
    const mutate = async (
      update: (current: TerminalBenchOfficialCampaignState) => TerminalBenchOfficialCampaignState
    ): Promise<void> => {
      const operation = updateQueue.then(async () => {
        state = update(state);
        await options.store!.save(state);
      });
      updateQueue = operation.then(() => undefined, () => undefined);
      await operation;
    };

    const pending = options.plan.trials.filter((trial) =>
      state.trials.find((record) => record.trialId === trial.id)?.status !== "completed"
    );
    let cursor = 0;
    const nextTrial = (): TerminalBenchOfficialCampaignTrialPlan | undefined => {
      const trial = pending[cursor];
      cursor += 1;
      return trial;
    };

    const worker = async (): Promise<void> => {
      for (let trialPlan = nextTrial(); trialPlan !== undefined; trialPlan = nextTrial()) {
        const trial = expandTerminalBenchOfficialCampaignTrial(options.plan, trialPlan);
        const startedAt = now();
        launchedThisRun += 1;
        await mutate((current) => updateTrialState(current, trial.id, (record) => ({
          trialId: record.trialId,
          status: "running",
          launchCount: record.launchCount + 1,
          startedAt
        }), now()));
        try {
          const executionResult = await options.executor!(trial);
          const retryableFailure = classifyTerminalBenchOfficialCampaignRetryableFailure(executionResult.evidence);
          if (retryableFailure !== undefined) {
            await mutate((current) => updateTrialState(current, trial.id, (record) => ({
              trialId: record.trialId,
              status: "retryable",
              launchCount: record.launchCount,
              ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
              endedAt: now(),
              lastError: retryableFailureMessage(retryableFailure),
              retryableFailure
            }), now()));
            continue;
          }
          const receipt = createTerminalBenchOfficialCampaignTrialReceipt({
            plan: options.plan,
            trial,
            executionMode,
            result: executionResult,
            now: now()
          });
          await mutate((current) => {
            const pinnedFingerprint = current.agentParityFingerprint ?? options.plan.expectedAgentParityFingerprint;
            if (
              pinnedFingerprint !== undefined &&
              receipt.grade.agentParityFingerprint !== pinnedFingerprint
            ) {
              throw new Error(`Campaign-wide agent-parity fingerprint mismatch: ${trial.id}`);
            }
            const updated = updateTrialState(current, trial.id, (record) => ({
              trialId: record.trialId,
              status: "completed",
              launchCount: record.launchCount,
              ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
              endedAt: now(),
              receipt
            }), now());
            return {
              ...updated,
              agentParityFingerprint: pinnedFingerprint ?? receipt.grade.agentParityFingerprint
            };
          });
        } catch (error) {
          await mutate((current) => updateTrialState(current, trial.id, (record) => ({
            trialId: record.trialId,
            status: "failed",
            launchCount: record.launchCount,
            ...(record.startedAt !== undefined ? { startedAt: record.startedAt } : {}),
            endedAt: now(),
            lastError: safeError(error)
          }), now()));
        }
      }
    };

    const workerCount = Math.min(options.plan.concurrency, pending.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    await updateQueue;
    return {
      plan: options.plan,
      state,
      summary: summarizeCampaignState({
        plan: options.plan,
        mode: executionMode,
        state,
        launchedThisRun,
        skippedFromValidReceipts: normalized.validCompletedReceipts,
        invalidatedStoredReceipts: normalized.invalidatedStoredReceipts
      })
    };
  } finally {
    if (lease !== undefined) {
      await lease.release();
    }
  }
}

export function parseTerminalBenchOfficialCampaignState(
  raw: unknown,
  label = "Terminal-Bench official campaign state"
): TerminalBenchOfficialCampaignState {
  if (
    !isRecord(raw) ||
    raw.protocol !== OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_STATE_PROTOCOL ||
    !nonEmptyString(raw.campaignId) ||
    !nonEmptyString(raw.planId) ||
    (raw.executionMode !== "official" && raw.executionMode !== "integration-test") ||
    !nonEmptyString(raw.createdAt) ||
    !nonEmptyString(raw.updatedAt) ||
    (raw.agentParityFingerprint !== undefined && !sha256(raw.agentParityFingerprint)) ||
    !Array.isArray(raw.trials)
  ) {
    throw new Error(`Official campaign state is malformed: ${label}`);
  }
  const trials = raw.trials.map((candidate, index) => parseTrialState(candidate, `${label}.trials[${index}]`));
  if (new Set(trials.map((trial) => trial.trialId)).size !== trials.length) {
    throw new Error(`Official campaign state has duplicate trial identities: ${label}`);
  }
  return { ...raw, trials } as unknown as TerminalBenchOfficialCampaignState;
}

function normalizeCampaignState(
  plan: TerminalBenchOfficialCampaignPlan,
  mode: TerminalBenchOfficialCampaignExecutionMode,
  loaded: TerminalBenchOfficialCampaignState | undefined,
  timestamp: string
): {
  readonly state: TerminalBenchOfficialCampaignState;
  readonly validCompletedReceipts: number;
  readonly invalidatedStoredReceipts: number;
} {
  if (loaded !== undefined) {
    if (loaded.campaignId !== plan.campaignId || loaded.planId !== plan.id) {
      throw new Error("Official campaign state does not match the pinned campaign plan.");
    }
    if (loaded.executionMode !== mode) {
      throw new Error("Official and integration-test campaign state cannot be reused across execution modes.");
    }
  }
  const loadedById = new Map((loaded?.trials ?? []).map((record) => [record.trialId, record]));
  if ([...loadedById.keys()].some((trialId) => !plan.trials.some((trial) => trial.id === trialId))) {
    throw new Error("Official campaign state contains a trial outside the pinned plan.");
  }

  let validCompletedReceipts = 0;
  let invalidatedStoredReceipts = 0;
  const fingerprints = new Set<string>();
  const trials = plan.trials.map((trialPlan): TerminalBenchOfficialCampaignTrialState => {
    const record = loadedById.get(trialPlan.id);
    if (record?.status === "completed" && record.receipt !== undefined) {
      try {
        const trial = expandTerminalBenchOfficialCampaignTrial(plan, trialPlan);
        assertTerminalBenchOfficialCampaignTrialReceiptMatches(record.receipt, {
          plan,
          trial,
          executionMode: mode
        });
        fingerprints.add(record.receipt.grade.agentParityFingerprint);
        validCompletedReceipts += 1;
        return record;
      } catch {
        invalidatedStoredReceipts += 1;
      }
    } else if (record?.status === "completed") {
      invalidatedStoredReceipts += 1;
    }
    if (record?.status === "retryable" && record.retryableFailure !== undefined) {
      return record;
    }
    return {
      trialId: trialPlan.id,
      status: "pending",
      launchCount: record?.launchCount ?? 0,
      ...(record?.lastError !== undefined ? { lastError: record.lastError } : {})
    };
  });
  if (fingerprints.size > 1) {
    throw new Error("Official campaign state contains divergent agent-parity fingerprints.");
  }
  const observedFingerprint = [...fingerprints][0];
  const storedFingerprint = loaded?.agentParityFingerprint;
  if (storedFingerprint !== undefined && observedFingerprint !== undefined && storedFingerprint !== observedFingerprint) {
    throw new Error("Official campaign state agent-parity fingerprint does not match its valid receipts.");
  }
  const pinnedFingerprint = plan.expectedAgentParityFingerprint ?? observedFingerprint;
  if (pinnedFingerprint !== undefined && observedFingerprint !== undefined && pinnedFingerprint !== observedFingerprint) {
    throw new Error("Official campaign state agent-parity fingerprint does not match the pinned campaign.");
  }
  return {
    state: {
      protocol: OMEGA_TERMINAL_BENCH_OFFICIAL_CAMPAIGN_STATE_PROTOCOL,
      campaignId: plan.campaignId,
      planId: plan.id,
      executionMode: mode,
      createdAt: loaded?.createdAt ?? timestamp,
      updatedAt: timestamp,
      ...((pinnedFingerprint ?? observedFingerprint) !== undefined
        ? { agentParityFingerprint: pinnedFingerprint ?? observedFingerprint! }
        : {}),
      trials
    },
    validCompletedReceipts,
    invalidatedStoredReceipts
  };
}

function summarizeCampaignState(input: {
  readonly plan: TerminalBenchOfficialCampaignPlan;
  readonly mode: TerminalBenchOfficialCampaignExecutionMode;
  readonly state: TerminalBenchOfficialCampaignState;
  readonly launchedThisRun: number;
  readonly skippedFromValidReceipts: number;
  readonly invalidatedStoredReceipts: number;
}): TerminalBenchOfficialCampaignRunSummary {
  const completed = input.state.trials.filter((trial) => trial.status === "completed" && trial.receipt !== undefined);
  const official = input.mode === "official" ? completed : [];
  const integration = input.mode === "integration-test" ? completed : [];
  return {
    mode: input.mode,
    plannedTrials: input.plan.totalTrials,
    launchedThisRun: input.launchedThisRun,
    skippedFromValidReceipts: input.skippedFromValidReceipts,
    invalidatedStoredReceipts: input.invalidatedStoredReceipts,
    dryRunTrials: 0,
    completedIntegrationTrials: integration.length,
    completedOfficialGraderTrials: official.length,
    resolvedOfficialGraderTrials: official.filter((trial) => trial.receipt!.grade.isResolved).length,
    unresolvedOfficialGraderTrials: official.filter((trial) => !trial.receipt!.grade.isResolved).length,
    failedTrials: input.state.trials.filter((trial) => trial.status === "failed").length,
    retryableUngradedFailures: input.state.trials.filter((trial) => trial.status === "retryable").length,
    remainingTrials: input.state.trials.filter((trial) => trial.status !== "completed").length,
    ...(input.state.agentParityFingerprint !== undefined
      ? { agentParityFingerprint: input.state.agentParityFingerprint }
      : {})
  };
}

function updateTrialState(
  state: TerminalBenchOfficialCampaignState,
  trialId: string,
  update: (record: TerminalBenchOfficialCampaignTrialState) => TerminalBenchOfficialCampaignTrialState,
  timestamp: string
): TerminalBenchOfficialCampaignState {
  let found = false;
  const trials = state.trials.map((record) => {
    if (record.trialId !== trialId) {
      return record;
    }
    found = true;
    return update(record);
  });
  if (!found) {
    throw new Error(`Official campaign state is missing trial ${trialId}.`);
  }
  return { ...state, updatedAt: timestamp, trials };
}

function parseTrialState(raw: unknown, label: string): TerminalBenchOfficialCampaignTrialState {
  if (
    !isRecord(raw) ||
    !nonEmptyString(raw.trialId) ||
    !["pending", "running", "completed", "failed", "retryable"].includes(String(raw.status)) ||
    !Number.isInteger(raw.launchCount) ||
    Number(raw.launchCount) < 0 ||
    (raw.startedAt !== undefined && !nonEmptyString(raw.startedAt)) ||
    (raw.endedAt !== undefined && !nonEmptyString(raw.endedAt)) ||
    (raw.lastError !== undefined && typeof raw.lastError !== "string") ||
    (raw.retryableFailure !== undefined && !isRetryableFailure(raw.retryableFailure))
  ) {
    throw new Error(`Official campaign trial state is malformed: ${label}`);
  }
  // Completion receipts are validated against the plan during normalization.
  // Keeping malformed stored receipts loadable lets the runner rerun them
  // instead of treating corrupt evidence as resumable success.
  const receipt = raw.receipt as TerminalBenchOfficialCampaignTrialReceipt | undefined;
  return {
    trialId: raw.trialId,
    status: raw.status as TerminalBenchOfficialCampaignTrialStatus,
    launchCount: raw.launchCount as number,
    ...(raw.startedAt !== undefined ? { startedAt: raw.startedAt as string } : {}),
    ...(raw.endedAt !== undefined ? { endedAt: raw.endedAt as string } : {}),
    ...(raw.lastError !== undefined ? { lastError: raw.lastError as string } : {}),
    ...(raw.retryableFailure !== undefined
      ? { retryableFailure: raw.retryableFailure as TerminalBenchOfficialCampaignRetryableFailure }
      : {}),
    ...(receipt !== undefined ? { receipt } : {})
  };
}

export function classifyTerminalBenchOfficialCampaignRetryableFailure(
  evidence: TerminalBenchOfficialRunEvidence
): TerminalBenchOfficialCampaignRetryableFailure | undefined {
  if (evidence.summary.totalTrials !== 1 || evidence.trials.length !== 1) {
    return undefined;
  }
  const trial = evidence.trials[0]!;
  const transport = trial.bridgeTransportFailure;
  const hasRetryableTransportExhaustion =
    (trial.bridgeProgress?.stageCounts["code_worker_process_transient_failure_exhausted"] ?? 0) >= 1 ||
    transport?.causeCodes.some((code) =>
      code === "CODEX_TRANSPORT_REQUEST_FAILED" || code === "OMEGA_PROVIDER_OVERLOADED"
    ) === true;
  if (
    trial.isResolved !== null ||
    trial.failureMode !== "RuntimeError" ||
    transport?.retryable !== true ||
    transport.category !== "provider_transport" ||
    trial.bridgeProgress?.bridgeFailed !== true ||
    trial.bridgeProgress.attemptTimeouts !== 0 ||
    !hasRetryableTransportExhaustion
  ) {
    return undefined;
  }
  return {
    protocol: "omega-terminal-bench-campaign-retryable-failure/v0",
    category: "provider_transport",
    causeCodes: [...new Set(transport.causeCodes)].slice(0, 16)
  };
}

function retryableFailureMessage(failure: TerminalBenchOfficialCampaignRetryableFailure): string {
  const suffix = failure.causeCodes.length > 0 ? ` (${failure.causeCodes.join(", ")})` : "";
  return `Ungraded provider transport failure; retry on a future campaign resume${suffix}.`;
}

function isRetryableFailure(value: unknown): value is TerminalBenchOfficialCampaignRetryableFailure {
  if (!isRecord(value) || value.protocol !== "omega-terminal-bench-campaign-retryable-failure/v0" || value.category !== "provider_transport") {
    return false;
  }
  return Array.isArray(value.causeCodes) && value.causeCodes.every((code) => typeof code === "string");
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return message.replace(/[\r\n]+/g, " ").slice(0, 1_000);
}

function isMissingFileError(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

function isAlreadyExistsError(error: unknown): boolean {
  return isRecord(error) && error.code === "EEXIST";
}

function isLeaseStore(value: TerminalBenchOfficialCampaignStateStore): value is TerminalBenchOfficialCampaignStateStore & TerminalBenchOfficialCampaignStateStoreLease {
  return "acquire" in value && typeof value.acquire === "function" && "release" in value && typeof value.release === "function";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function sha256(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}
