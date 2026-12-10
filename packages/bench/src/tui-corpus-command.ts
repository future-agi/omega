import {
  createSpawnedTuiCorpusTaskRunner,
  runTuiCorpus,
  tuiCorpusStatus
} from "./tui-corpus-runner.js";

export interface TuiCorpusCommandDependencies {
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

/** This command has no provider credentials or provider-selection path of its own. */
export async function runTuiCorpusCommand(
  args: readonly string[],
  dependencies: TuiCorpusCommandDependencies = {}
): Promise<number> {
  const stdout = dependencies.stdout ?? ((text) => process.stdout.write(text));
  const stderr = dependencies.stderr ?? ((text) => process.stderr.write(text));
  try {
    const command = args[0] ?? "help";
    if (command === "help" || command === "--help" || command === "-h") {
      stdout(`${usage()}\n`);
      return 0;
    }
    if (command === "status") {
      const flags = args.slice(1);
      const status = await tuiCorpusStatus(requiredFlag(flags, "--corpus"), databaseFlag(flags));
      stdout(`${JSON.stringify({ command: "status", summary: status })}\n`);
      return status.incomplete ? 1 : 0;
    }
    if (command !== "run") throw new Error(`Unknown TUI corpus command: ${command}`);
    const commandArgs = args.slice(1);
    const separator = commandArgs.indexOf("--");
    if (separator < 0 || commandArgs[separator + 1] === undefined) {
      throw new Error("TUI corpus run requires a worker command after --.");
    }
    const runnerArgs = commandArgs.slice(separator + 2);
    const flags = commandArgs.slice(0, separator);
    const owner = valueAfter(flags, "--owner");
    const leaseMs = valueAfter(flags, "--lease-ms");
    const retryDelayMs = valueAfter(flags, "--retry-ms");
    const maxTasks = valueAfter(flags, "--max-tasks");
    const timeoutMs = valueAfter(flags, "--worker-timeout-ms");
    const shardText = valueAfter(flags, "--shards");
    const workerIndex = valueAfter(flags, "--worker-index");
    const workerCount = valueAfter(flags, "--worker-count");
    const retryBlocked = flags.includes("--retry-blocked");
    if ((workerIndex === undefined) !== (workerCount === undefined)) throw new Error("--worker-index and --worker-count must be supplied together.");
    if (shardText !== undefined && workerIndex !== undefined) throw new Error("--shards cannot be combined with --worker-index/--worker-count.");
    const result = await runTuiCorpus({
      corpusPath: requiredFlag(flags, "--corpus"),
      statePath: databaseFlag(flags),
      ...(owner === undefined ? {} : { owner }),
      ...(leaseMs === undefined ? {} : { leaseMs: integerValue(leaseMs, "--lease-ms") }),
      ...(retryDelayMs === undefined ? {} : { retryDelayMs: integerValue(retryDelayMs, "--retry-ms") }),
      ...(maxTasks === undefined ? {} : { maxTasks: integerValue(maxTasks, "--max-tasks") }),
      ...(shardText === undefined ? {} : { shards: parseShards(shardText) }),
      ...(workerIndex === undefined ? {} : { shards: workerShards(nonNegativeIntegerValue(workerIndex, "--worker-index"), integerValue(workerCount!, "--worker-count")) }),
      ...(retryBlocked ? { retryBlocked: true } : {}),
      runner: createSpawnedTuiCorpusTaskRunner({
        command: commandArgs[separator + 1]!,
        args: runnerArgs,
        ...(timeoutMs === undefined ? {} : { timeoutMs: integerValue(timeoutMs, "--worker-timeout-ms") })
      })
    });
    stdout(`${JSON.stringify({ command: "run", summary: result.summary, campaign: result.state })}\n`);
    return result.summary.scopeRemaining === 0 ? 0 : 1;
  } catch (error) {
    stderr(`TUI corpus command failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
  return value;
}

function requiredFlag(args: readonly string[], flag: string): string {
  const value = valueAfter(args, flag);
  if (value === undefined) throw new Error(`${flag} is required.`);
  return value;
}

function databaseFlag(args: readonly string[]): string {
  const database = valueAfter(args, "--db") ?? valueAfter(args, "--state");
  if (database === undefined) throw new Error("--db is required.");
  return database;
}

function integerValue(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${flag} must be a positive integer.`);
  return parsed;
}

function nonNegativeIntegerValue(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${flag} must be a non-negative integer.`);
  return parsed;
}

function parseShards(value: string): readonly number[] {
  const shards: number[] = [];
  for (const part of value.split(",")) {
    const token = part.trim();
    if (/^\d+$/u.test(token)) { shards.push(nonNegativeIntegerValue(token, "--shards")); continue; }
    const range = /^(\d+)-(\d+)$/u.exec(token);
    if (range === null) throw new Error(`invalid --shards token: ${token}`);
    const first = nonNegativeIntegerValue(range[1]!, "--shards"); const last = nonNegativeIntegerValue(range[2]!, "--shards");
    if (last < first) throw new Error(`descending --shards range: ${token}`);
    for (let shard = first; shard <= last; shard += 1) shards.push(shard);
  }
  return shards;
}

function workerShards(index: number, count: number): readonly number[] {
  if (index < 0 || index >= count) throw new Error("--worker-index must be from 0 through --worker-count - 1.");
  if (count > 256) throw new Error("--worker-count must be at most 256.");
  return Array.from({ length: 256 }, (_, shard) => shard).filter((shard) => shard % count === index);
}

function usage(): string {
  return [
    "Usage:",
    "  omega bench tui-corpus run --corpus corpus-10k.json --db .omega/tui-corpus.sqlite [--owner id] [--shards 0-63] [--worker-index N --worker-count N] [--max-tasks N] [--lease-ms N] [--retry-ms N] [--retry-blocked] [--worker-timeout-ms N] -- WORKER [ARG...]",
    "  omega bench tui-corpus status --corpus corpus-10k.json --db .omega/tui-corpus.sqlite",
    "",
    "The worker is external: it receives exactly one omega-tui-campaign-task/v1 JSON object on stdin per task and must emit result JSON as its final non-empty stdout line. Delivery is at least once; workers must use the supplied idempotency key. SQLite leases renew while the runner is alive and recover after expiry."
  ].join("\n");
}
