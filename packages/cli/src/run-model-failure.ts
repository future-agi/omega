import { modelProviderFailure, modelProviderFailureLine } from "./model-provider-failure.js";

/** What `omega run` prints when its model call failed, before masking. */
export interface RunModelFailure {
  /** The line for standard error. */
  readonly line: string;
  /** `{ code, cause, next, detail }` as one line of JSON for standard output, under `--json` only. */
  readonly stdout?: string;
}

/**
 * The failure line of `omega run`, or `undefined` for an error that is no failed model call (printed as it is).
 *
 * @param error - The value the run threw.
 * @param sentence - The line {@link modelNetworkErrorSentence} or {@link modelKeyRefusalSentence} already gave it; it stays as it is.
 * @param args - The arguments of `omega run`.
 */
export function runModelFailure(
  error: unknown,
  sentence: string | undefined,
  args: readonly string[],
): RunModelFailure | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const at = args.indexOf("--backend");
  const failure = modelProviderFailure(message, at >= 0 ? args[at + 1] : undefined);
  if (sentence === undefined && failure === undefined) return undefined;
  const line = sentence ?? modelProviderFailureLine(failure!);
  // `--events` has its own JSON lines on standard output, the last of which names the error.
  if (!args.includes("--json") || args.includes("--events")) return { line };
  const envelope =
    failure !== undefined
      ? { code: failure.code, cause: failure.cause, next: failure.next, detail: failure.detail }
      : {
          code: "MODEL_UNREACHABLE",
          cause: line,
          next: "Check your network or proxy, then run again.",
          detail: message,
        };
  return { line, stdout: JSON.stringify(envelope) };
}
