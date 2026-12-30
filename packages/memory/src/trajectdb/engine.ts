/**
 * TrajectDB's edge engine: the WebAssembly build of a TrajectDB release, carried by this package as compressed text
 * (`engine-bytes.generated.ts`). Nothing is installed or downloaded, and the engine's code is loaded only when
 * {@link withTrajectDbEngine} is called.
 *
 * It runs in a thread of its own (`engine-worker.ts`), because reading or writing a database is one long call, some
 * seconds for a large one: this process goes on meanwhile, and so does the heartbeat of the lock it holds. The thread
 * ends with the job, and the engine's memory goes with it.
 *
 * The engine works in memory. It has no lock and no delete, and it keeps the old text of a row that was replaced;
 * `file.ts` adds what is missing.
 */
import type { EngineCalls } from "./engine-worker.js";
import type { startInlineWorker as startInlineWorkerFn } from "./inline-worker.js";

/** The engine cannot run here. Nothing was changed. The message says what to do. */
export class TrajectDbUnavailableError extends Error {
  readonly code = "TRAJECTDB_UNAVAILABLE";
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "TrajectDbUnavailableError";
  }
}

/** Ask the engine's thread; the calls are those of {@link EngineCalls}. */
export type AskEngine = <Name extends keyof EngineCalls>(
  name: Name,
  ...input: Parameters<EngineCalls[Name]>
) => Promise<ReturnType<EngineCalls[Name]>>;

interface Answer {
  readonly answer?: unknown;
  readonly failed?: { readonly message: string; readonly code?: string; readonly memory: boolean };
}

/** Start the engine for one database, and end it when `work` has settled. */
export async function withTrajectDbEngine<T>(work: (ask: AskEngine) => Promise<T>): Promise<T> {
  if (typeof WebAssembly === "undefined") {
    throw new TrajectDbUnavailableError(
      "TrajectDB needs WebAssembly, and this Node.js runs without it (for example with --jitless). Start Node.js without that option to use this memory.",
    );
  }
  const [{ TRAJECTDB_WASM }, { engineWorker }, { startInlineWorker }] = await Promise.all([
    import("./engine-bytes.generated.js"),
    import("./engine-worker.js"),
    import("./inline-worker.js"),
  ]);
  // A tool that compiles modules on the way in can put calls of its `__name` helper into a function's text.
  const source = `const __name = (named) => named;\n(${engineWorker.toString()})(require);`;
  let stopped: (error: unknown) => void = () => undefined;
  const failed = new Promise<never>((_resolve, reject) => {
    stopped = (cause) => reject(noRoom(cause));
  });
  failed.catch(() => undefined);
  let thread: ReturnType<typeof startInlineWorkerFn>;
  try {
    thread = startInlineWorker(source, { workerData: TRAJECTDB_WASM, execArgv: [] });
  } catch (cause) {
    throw noRoom(cause);
  }
  thread.on("error", stopped);
  thread.on("exit", () => stopped(new Error("The thread ended.")));
  const ask: AskEngine = async (name, ...input) => {
    const answered = new Promise<Answer>((resolve) => thread.once("message", resolve));
    thread.postMessage([name, ...input]);
    const { answer, failed: problem } = await Promise.race([answered, failed]);
    if (problem?.memory) throw noRoom(new Error(problem.message));
    if (problem) throw Object.assign(new Error(problem.message), { code: problem.code });
    return answer as never;
  };
  try {
    return await work(ask);
  } finally {
    await thread.terminate();
  }
}

function noRoom(cause: unknown): TrajectDbUnavailableError {
  if ((cause as NodeJS.ErrnoException).code === "ERR_ACCESS_DENIED")
    return new TrajectDbUnavailableError(
      "TrajectDB needs a thread of its own, and this Node.js may not start one, because it runs with --permission. Nothing was changed. Start Node.js with --allow-worker too to use this memory.",
      { cause },
    );
  return new TrajectDbUnavailableError(
    `TrajectDB could not run, most likely because this process may not use more memory (${cause instanceof Error ? cause.message : String(cause)}). Nothing was changed. Give the process more memory, or keep this memory in a server store, for example Postgres.`,
    { cause },
  );
}
