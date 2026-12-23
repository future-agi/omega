import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DurableRunController,
  DurableRunDueTaskScheduler,
  OmegaRuntime,
  omegaDurableTaskDueRunReceiptToJson,
  omegaDurableTaskSchedulePlanToJson,
  parseAgentSpec,
  planOmegaDurableTaskSchedule,
  runDueOmegaDurableTaskSchedules,
  summarizeDurableRun,
  type AgentSpec,
  type DurableRunRecord,
  type DurableRunStore,
  type JsonObject,
  type JsonValue,
  type OmegaDurableTaskDueRunReceipt,
  type OmegaDurableTaskSchedule,
  type OmegaDurableTaskScheduleCadence,
  type OmegaDurableTaskSchedulePlan,
  type RunInput
} from "@omega/core";
import { schedulesWithRunStoreState } from "./durable-task-due-run-state.js";
import { withDurableRunStore } from "./run-stores.js";

export async function durableTaskCommand(args: string[]): Promise<number> {
  const command = args[0];
  const rest = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printDurableTaskHelp();
    return 0;
  }
  if (command === "schedule-plan" || command === "plan") {
    return durableTaskSchedulePlanCommand(rest);
  }
  if (command === "due-run" || command === "due-runs" || command === "drain-due" || command === "drain") {
    return durableTaskDueRunCommand(rest);
  }
  throw new Error(`Unknown durable-task command: ${command}`);
}

export async function durableTaskSchedulePlanCommand(args: string[]): Promise<number> {
  const schedule = await singleDurableTaskScheduleFromArgs(args);
  const metadata = metadataFromArgs(args);
  const plan = planOmegaDurableTaskSchedule({
    schedule,
    ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {}),
    ...(hasFlag(args, "--force") ? { force: true } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, omegaDurableTaskSchedulePlanToJson(plan));
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      ...(out !== undefined ? { out } : {}),
      plan: omegaDurableTaskSchedulePlanToJson(plan)
    });
    return 0;
  }
  process.stdout.write(`${formatDurableTaskSchedulePlan(plan)}${out !== undefined ? `\nPlan written: ${out}` : ""}\n`);
  return 0;
}

/**
 * W2-08 — the programmatic due-run drain, extracted from the CLI verb so a long-lived process can
 * drain the same seam on a clock with the same idempotency-by-scheduleRunKey. No open-source command
 * runs it on a clock (`omega personal start` is unavailable in OSS); the `due-run` verb is its only
 * caller here. A schedule with no `lastRunAt` takes it from the run store (see
 * `schedulesWithRunStoreState`); one that names `lastRunAt` keeps it, and its caller owns advancing it.
 */
export interface DurableTaskDueRunDrainOptions {
  readonly agent: AgentSpec;
  readonly schedules: readonly OmegaDurableTaskSchedule[];
  /** Path to open per drain (CLI verb). Ignored when `runStore` is provided. */
  readonly runStorePath?: string;
  /** An ALREADY-OPEN store to reuse (the daemon path — one writer per file). */
  readonly runStore?: DurableRunStore;
  /** Runtime used to DISPATCH queued runs when `dispatchQueued` is set (defaults to a bare runtime). */
  readonly runtime?: OmegaRuntime;
  readonly resolveRunInput?: (plan: OmegaDurableTaskSchedulePlan, scheduleRunKey: string) => RunInput;
  readonly metadata: JsonObject;
  readonly now?: string;
  readonly force?: boolean;
  readonly limit?: number;
  readonly paused?: boolean;
  readonly reason?: string;
  /**
   * When true, freshly QUEUED runs are dispatched immediately (the daemon path: a fired schedule
   * is a run that actually executes, not one parked in a queue no process ever drains).
   */
  readonly dispatchQueued?: boolean;
}

export interface DurableTaskDueRunDrainResult {
  readonly receipt: OmegaDurableTaskDueRunReceipt;
  readonly runs: readonly DurableRunRecord[];
}

export async function drainDurableTaskDueRunOnce(options: DurableTaskDueRunDrainOptions): Promise<DurableTaskDueRunDrainResult> {
  const resolveRunInput = options.resolveRunInput ?? ((plan, scheduleRunKey) => defaultDueRunInput(plan, scheduleRunKey));
  let runs: DurableRunRecord[] = [];
  const drainWith = async (store: DurableRunStore): Promise<OmegaDurableTaskDueRunReceipt> => {
    const controller = new DurableRunController({
      runtime: options.runtime ?? new OmegaRuntime(),
      store
    });
    const scheduler = new DurableRunDueTaskScheduler({
      controller,
      resolveRun: (plan, context) => ({
        agent: options.agent,
        input: resolveRunInput(plan, context.scheduleRunKey),
        ...(options.paused === true ? { paused: true } : {}),
        ...(options.reason !== undefined ? { reason: options.reason } : {}),
        metadata: options.metadata
      })
    });
    const drained = await runDueOmegaDurableTaskSchedules({
      schedules: schedulesWithRunStoreState(options.schedules, await store.list()),
      queue: scheduler,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.force === true ? { force: true } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      metadata: options.metadata
    });
    if (options.dispatchQueued === true) {
      for (const record of runsForDurableTaskDueRunReceipt(await store.list(), drained)) {
        if (record.status === "queued") {
          await controller.dispatch(record.id);
        }
      }
    }
    runs = runsForDurableTaskDueRunReceipt(await store.list(), drained);
    return drained;
  };
  const receipt = options.runStore !== undefined
    ? await drainWith(options.runStore)
    : await withDurableRunStore(requireRunStorePath(options.runStorePath), drainWith);
  return { receipt, runs };
}

function requireRunStorePath(runStorePath: string | undefined): string {
  if (runStorePath === undefined) {
    throw new Error("drainDurableTaskDueRunOnce needs a runStorePath or an open runStore.");
  }
  return runStorePath;
}

/** Read + validate a durable-task schedules file (array, `{schedules: []}`, or a single object). */
export async function readDurableTaskSchedulesFile(filePath: string): Promise<readonly OmegaDurableTaskSchedule[]> {
  return durableTaskSchedulesFromJson(await readJsonFile(filePath), filePath);
}

export async function durableTaskDueRunCommand(args: string[]): Promise<number> {
  const specPath = valueAfter(args, "--spec") ?? valueAfter(args, "--agent");
  if (!specPath) {
    throw new Error("Usage: omega durable-task due-run (--spec omega.agent.json|--agent omega.agent.json) (--schedule-file schedule.json|--schedule-id id --task-id id) [--input \"...\"|--input-json '{...}'|--input-template \"... {taskId} {epochId}\"] [--paused] [--reason \"...\"] [--run-store .omega/runs.json|.omega/runs.sqlite] [--json]");
  }
  const agent = await readAgentSpec(specPath);
  const schedules = await durableTaskSchedulesFromArgs(args);
  const runStorePath = valueAfter(args, "--run-store") ?? ".omega/runs.json";
  const metadata = {
    source: "omega-cli",
    command: "durable-task due-run",
    ...(metadataFromArgs(args) ?? {})
  };
  const limit = nonNegativeIntegerValue(valueAfter(args, "--limit"), "--limit");
  const { receipt, runs } = await drainDurableTaskDueRunOnce({
    agent,
    schedules,
    runStorePath,
    resolveRunInput: (plan, scheduleRunKey) => runInputFromPlan(args, plan, scheduleRunKey),
    metadata,
    ...(valueAfter(args, "--now") !== undefined ? { now: valueAfter(args, "--now")! } : {}),
    ...(hasFlag(args, "--force") ? { force: true } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(hasFlag(args, "--paused") ? { paused: true } : {}),
    ...(valueAfter(args, "--reason") !== undefined ? { reason: valueAfter(args, "--reason")! } : {})
  });
  const out = valueAfter(args, "--out");
  if (out !== undefined) {
    await writeJsonFile(out, omegaDurableTaskDueRunReceiptToJson(receipt));
  }
  if (hasFlag(args, "--json")) {
    writeJson({
      runStore: runStorePath,
      ...(out !== undefined ? { out } : {}),
      receipt: omegaDurableTaskDueRunReceiptToJson(receipt),
      runs: runs.map(summarizeDurableRun)
    });
    return 0;
  }
  process.stdout.write(`${formatDurableTaskDueRunReceipt(receipt, runStorePath, runs)}${out !== undefined ? `\nReceipt written: ${out}` : ""}\n`);
  return 0;
}

function formatDurableTaskSchedulePlan(plan: OmegaDurableTaskSchedulePlan): string {
  return [
    `Durable-task schedule plan: ${plan.scheduleId}`,
    `Task: ${plan.taskId}`,
    `Due: ${plan.due ? "yes" : "no"} (${plan.dueReason})`,
    `Next epoch: ${plan.nextEpochId}`,
    `Plan: ${plan.planId}`,
    ...plan.reasons.map((reason) => `- ${reason}`)
  ].join("\n");
}

function formatDurableTaskDueRunReceipt(
  receipt: OmegaDurableTaskDueRunReceipt,
  runStorePath: string,
  runs: readonly DurableRunRecord[]
): string {
  return [
    `Durable-task due-run drain: ${receipt.receiptId}`,
    `Run store: ${runStorePath}`,
    `Schedules: ${receipt.counts.schedules}`,
    `Due: ${receipt.counts.due}`,
    `Queued: ${receipt.counts.queued}`,
    `Already queued: ${receipt.counts.alreadyQueued}`,
    `Skipped: ${receipt.counts.skipped}`,
    "",
    ...receipt.records.map((record) =>
      `- ${record.scheduleId} task=${record.taskId} epoch=${record.nextEpochId} due=${record.due ? "yes" : "no"} queued=${record.queued ? "yes" : "no"} alreadyQueued=${record.alreadyQueued ? "yes" : "no"}`
    ),
    ...(runs.length > 0 ? ["", "Durable runs:", ...runs.map((run) => `- ${run.id} ${run.status} agent=${run.agent.id}`)] : [])
  ].join("\n");
}

async function singleDurableTaskScheduleFromArgs(args: readonly string[]): Promise<OmegaDurableTaskSchedule> {
  const schedules = await durableTaskSchedulesFromArgs(args);
  if (schedules.length !== 1) {
    throw new Error(`Expected exactly one durable-task schedule, received ${schedules.length}.`);
  }
  return schedules[0]!;
}

async function durableTaskSchedulesFromArgs(args: readonly string[]): Promise<readonly OmegaDurableTaskSchedule[]> {
  const files = [
    ...valuesAfter(args, "--schedule-file"),
    ...valuesAfter(args, "--schedule")
  ];
  const schedulesFile = valueAfter(args, "--schedules");
  const loaded: OmegaDurableTaskSchedule[] = [];
  for (const file of files) {
    loaded.push(...durableTaskSchedulesFromJson(await readJsonFile(file), file));
  }
  if (schedulesFile !== undefined) {
    loaded.push(...durableTaskSchedulesFromJson(await readJsonFile(schedulesFile), schedulesFile));
  }
  if (loaded.length > 0) {
    return loaded;
  }
  return [durableTaskScheduleFromCliArgs(args)];
}

function durableTaskSchedulesFromJson(value: unknown, source: string): readonly OmegaDurableTaskSchedule[] {
  if (Array.isArray(value)) {
    return value.map((item, index) => durableTaskScheduleFromJson(item, `${source}[${index}]`));
  }
  if (isRecord(value) && Array.isArray(value.schedules)) {
    return value.schedules.map((item, index) => durableTaskScheduleFromJson(item, `${source}.schedules[${index}]`));
  }
  return [durableTaskScheduleFromJson(value, source)];
}

function durableTaskScheduleFromJson(value: unknown, source: string): OmegaDurableTaskSchedule {
  if (!isRecord(value)) {
    throw new Error(`Durable-task schedule ${source} must be a JSON object.`);
  }
  const scheduleId = requiredString(value.scheduleId, `${source}.scheduleId`);
  const taskId = requiredString(value.taskId, `${source}.taskId`);
  const cadence = durableTaskScheduleCadenceFromArg(optionalString(value.cadence) ?? "manual");
  const intervalMs = optionalPositiveNumber(value.intervalMs, `${source}.intervalMs`);
  const lastRunAt = optionalString(value.lastRunAt);
  const lastEpochId = optionalString(value.lastEpochId);
  const epochPrefix = optionalString(value.epochPrefix);
  const expectedStepIds = Array.isArray(value.expectedStepIds)
    ? uniqueStrings(value.expectedStepIds.map((stepId) => requiredString(stepId, `${source}.expectedStepIds[]`)))
    : [];
  const metadata = isJsonObject(value.metadata) ? value.metadata : undefined;
  return {
    scheduleId,
    taskId,
    cadence,
    ...(intervalMs !== undefined ? { intervalMs } : {}),
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    ...(lastEpochId !== undefined ? { lastEpochId } : {}),
    ...(epochPrefix !== undefined ? { epochPrefix } : {}),
    ...(expectedStepIds.length > 0 ? { expectedStepIds } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function durableTaskScheduleFromCliArgs(args: readonly string[]): OmegaDurableTaskSchedule {
  const scheduleId = valueAfter(args, "--schedule-id") ?? valueAfter(args, "--id");
  const taskId = valueAfter(args, "--task-id");
  if (!scheduleId || !taskId) {
    throw new Error("Usage: omega durable-task schedule-plan --schedule-id <id> --task-id <id> [--cadence manual|interval|hourly|daily|weekly|release] [--json]");
  }
  const cadence = durableTaskScheduleCadenceFromArg(valueAfter(args, "--cadence") ?? "manual");
  const intervalMs = positiveNumberValue(valueAfter(args, "--interval-ms"), "--interval-ms");
  const expectedStepIds = uniqueStrings([
    ...valuesAfter(args, "--expected-step-id"),
    ...valuesAfter(args, "--expected-step")
  ]);
  const metadata = metadataFromArgs(args);
  return {
    scheduleId,
    taskId,
    cadence,
    ...(intervalMs !== undefined ? { intervalMs } : {}),
    ...(valueAfter(args, "--last-run-at") !== undefined ? { lastRunAt: valueAfter(args, "--last-run-at")! } : {}),
    ...(valueAfter(args, "--last-epoch-id") !== undefined ? { lastEpochId: valueAfter(args, "--last-epoch-id")! } : {}),
    ...(valueAfter(args, "--epoch-prefix") !== undefined ? { epochPrefix: valueAfter(args, "--epoch-prefix")! } : {}),
    ...(expectedStepIds.length > 0 ? { expectedStepIds } : {}),
    ...(metadata !== undefined ? { metadata } : {})
  };
}

/** The flag-free run input the programmatic drain uses (same shape the CLI default produces). */
function defaultDueRunInput(plan: OmegaDurableTaskSchedulePlan, scheduleRunKey: string): RunInput {
  return {
    input: `Run durable task ${plan.taskId} epoch ${plan.nextEpochId} from schedule ${plan.scheduleId}.`,
    metadata: {
      source: "omega-cli",
      command: "durable-task due-run",
      durableTaskScheduleRunKey: scheduleRunKey,
      durableTaskScheduleId: plan.scheduleId,
      durableTaskId: plan.taskId,
      durableTaskEpochId: plan.nextEpochId
    }
  };
}

function runInputFromPlan(args: readonly string[], plan: OmegaDurableTaskSchedulePlan, scheduleRunKey: string): RunInput {
  const metadata: JsonObject = {
    source: "omega-cli",
    command: "durable-task due-run",
    durableTaskScheduleRunKey: scheduleRunKey,
    durableTaskScheduleId: plan.scheduleId,
    durableTaskId: plan.taskId,
    durableTaskEpochId: plan.nextEpochId
  };
  return {
    input: inputTextFromArgs(args, plan),
    ...(valueAfter(args, "--session-id") !== undefined ? { sessionId: valueAfter(args, "--session-id")! } : {}),
    ...(valueAfter(args, "--user-id") !== undefined ? { userId: valueAfter(args, "--user-id")! } : {}),
    ...(valueAfter(args, "--workspace-id") !== undefined ? { workspaceId: valueAfter(args, "--workspace-id")! } : {}),
    metadata
  };
}

function inputTextFromArgs(args: readonly string[], plan: OmegaDurableTaskSchedulePlan): string {
  const input = valueAfter(args, "--input");
  if (input !== undefined) {
    return input;
  }
  const inputJson = valueAfter(args, "--input-json");
  if (inputJson !== undefined) {
    return JSON.stringify(JSON.parse(inputJson));
  }
  const template = valueAfter(args, "--input-template");
  if (template !== undefined) {
    return template
      .replace(/\{scheduleId\}/g, plan.scheduleId)
      .replace(/\{taskId\}/g, plan.taskId)
      .replace(/\{epochId\}/g, plan.nextEpochId)
      .replace(/\{dueReason\}/g, plan.dueReason);
  }
  return `Run durable task ${plan.taskId} epoch ${plan.nextEpochId} from schedule ${plan.scheduleId}.`;
}

function runsForDurableTaskDueRunReceipt(
  records: readonly DurableRunRecord[],
  receipt: OmegaDurableTaskDueRunReceipt
): DurableRunRecord[] {
  const keys = new Set(receipt.records.map((record) => record.scheduleRunKey));
  return records.filter((record) =>
    metadataMatchesAny(record.metadata, "durableTaskScheduleRunKey", keys) ||
    record.checkpoints.some((checkpoint) => metadataMatchesAny(checkpoint.metadata, "durableTaskScheduleRunKey", keys))
  );
}

async function readAgentSpec(specPath: string): Promise<AgentSpec> {
  return parseAgentSpec(await readJsonFile(specPath));
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return readJsonInput(filePath, "omega durable-task");
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await replaceFile(tmpPath, filePath);
}

function metadataFromArgs(args: readonly string[]): JsonObject | undefined {
  const metadata: JsonObject = {};
  const metadataJson = valueAfter(args, "--metadata-json");
  if (metadataJson !== undefined) {
    const parsed = JSON.parse(metadataJson) as unknown;
    if (!isJsonObject(parsed)) {
      throw new Error("--metadata-json must be a JSON object.");
    }
    Object.assign(metadata, parsed);
  }
  for (const assignment of [...valuesAfter(args, "--metadata"), ...valuesAfter(args, "--meta")]) {
    const splitAt = assignment.indexOf("=");
    if (splitAt <= 0) {
      throw new Error(`Metadata must use key=value syntax: ${assignment}`);
    }
    metadata[assignment.slice(0, splitAt)] = assignment.slice(splitAt + 1);
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function durableTaskScheduleCadenceFromArg(value: string): OmegaDurableTaskScheduleCadence {
  if (
    value === "manual" ||
    value === "interval" ||
    value === "hourly" ||
    value === "daily" ||
    value === "weekly" ||
    value === "release"
  ) {
    return value;
  }
  throw new Error(`Unknown durable-task cadence: ${value}`);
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

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function positiveNumberValue(value: string | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return parsed;
}

function nonNegativeIntegerValue(value: string | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  return parsed;
}

function optionalPositiveNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return value;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

function metadataString(metadata: JsonObject | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" ? value : undefined;
}

function metadataMatchesAny(metadata: JsonObject | undefined, key: string, values: ReadonlySet<string>): boolean {
  const value = metadataString(metadata, key);
  return value !== undefined && values.has(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonObject(value: unknown): value is JsonObject {
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  return isJsonObject(value);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printDurableTaskHelp(): void {
  process.stdout.write(`omega durable-task

Commands:
  omega durable-task schedule-plan --schedule-id <id> --task-id <id> [--cadence manual|interval|hourly|daily|weekly|release] [--interval-ms N] [--last-run-at iso] [--now iso] [--force] [--out plan.json] [--json]
  omega durable-task due-run (--spec omega.agent.json|--agent omega.agent.json) (--schedule-file schedule.json|--schedule-id <id> --task-id <id> [--cadence manual|interval|hourly|daily|weekly|release] [--interval-ms N] [--last-run-at iso]) [--force] [--now iso] [--input "..."|--input-json '{...}'|--input-template "... {taskId} {epochId}"] [--paused] [--reason "..."] [--limit N] [--run-store .omega/runs.json|.omega/runs.sqlite] [--out receipt.json] [--json]

The cadence defaults to manual. A manual (or release) schedule is never due, so due-run queues
nothing for it unless you pass --force; pass --cadence (or set cadence in the schedule file) for
a schedule that comes due on its own.

due-run keeps its state in the run store. A schedule with no lastRunAt (no --last-run-at, none in
its schedule file) takes the epoch time of the latest run the store holds for it, whatever that
run's status, so repeated invocations inside one interval queue its epoch only once, and the next
epoch is lastRunAt plus the interval. A failed run is not queued again: queue it with --force.
To keep the state yourself, pass --last-run-at with the time of the last successful run, and
advance it after each run; a lastRunAt you give always wins over the run store.

Each queued run's input is --input, else --input-json (re-serialised JSON text), else
--input-template with {scheduleId}, {taskId}, {epochId} and {dueReason} filled in, else a default
sentence naming the task and epoch. --paused queues each run in the paused state instead of
queued. --reason replaces the default reason ("Queued durable-task schedule <id> epoch <epoch>
because <dueReason>.") on the run's run.queued trace event and, with --paused, its pause reason.
`);
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { replaceFile } from "./replace-file.js";
import { readJsonInput } from "./run-spec-file.js";
