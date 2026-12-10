import {
  FileEvalRegistry,
  SqliteEvalRegistry,
  type AgentSpec,
  type EvalRegistry,
  type EvalRunRecord,
  type EvalSuite,
  type EvalSuiteResult
} from "@omega/core";
import { isSqliteStorePath } from "./delegated-work-artifact-store.js";

export async function evalRegistryFromPath(storePath: string): Promise<EvalRegistry> {
  return isSqliteStorePath(storePath)
    ? SqliteEvalRegistry.open(storePath)
    : new FileEvalRegistry(storePath);
}

export async function withEvalRegistry<T>(
  storePath: string,
  body: (store: EvalRegistry) => Promise<T>
): Promise<T> {
  const store = await evalRegistryFromPath(storePath);
  try {
    return await body(store);
  } finally {
    if (store instanceof SqliteEvalRegistry) {
      store.close();
    }
  }
}

/** The eval store `omega eval --record-run` writes to, and `omega learning feedback-from-eval` reads. */
export const DEFAULT_EVAL_RUN_STORE = ".omega/evals.json";

/** What `omega eval --record-run` recorded: the store and the run id to pass to `feedback-from-eval`. */
export interface RecordedEvalRun {
  readonly evalStore: string;
  readonly runRecord: EvalRunRecord;
}

/**
 * `omega eval --record-run [--eval-store <file>] [--label <name>]`: saves the suite result as an eval
 * run record, the way `omega workflow eval --record-run` does, so `omega learning feedback-from-eval
 * <run-id>` and the eval compare commands can read it. Returns `undefined` without `--record-run`.
 */
export async function recordEvalRunFromArgs(
  args: readonly string[],
  input: {
    readonly suite: EvalSuite;
    readonly agent: AgentSpec;
    readonly result: EvalSuiteResult;
    readonly metadata: Record<string, string>;
  }
): Promise<RecordedEvalRun | undefined> {
  if (!args.includes("--record-run")) {
    return undefined;
  }
  const evalStore = valueAfter(args, "--eval-store") ?? DEFAULT_EVAL_RUN_STORE;
  const label = valueAfter(args, "--label");
  const runRecord = await withEvalRegistry(evalStore, (registry) =>
    registry.recordRun({
      suite: input.suite,
      agent: input.agent,
      result: input.result,
      ...(label !== undefined ? { label } : {}),
      metadata: { source: "omega-cli", ...input.metadata }
    })
  );
  return { evalStore, runRecord };
}

/** The lines `omega eval` prints for a recorded run, after the result line. */
export function recordedEvalRunLines(recorded: RecordedEvalRun | undefined): string[] {
  if (recorded === undefined) {
    return [];
  }
  return [
    `Eval run: ${recorded.runRecord.id} (recorded in ${recorded.evalStore})`,
    `Record feedback: omega learning feedback-from-eval ${recorded.runRecord.id} --eval-store ${recorded.evalStore}`
  ];
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  const value = index >= 0 ? args[index + 1] : undefined;
  if (index >= 0 && (value === undefined || value.startsWith("--"))) {
    throw new Error(`${flag} needs a value.`);
  }
  return value;
}
