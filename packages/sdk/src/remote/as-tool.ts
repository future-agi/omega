// A deployed agent as a tool of another agent: `asTool(client, options)`, Omega's equivalent of LangGraph's
// RemoteGraph. The tool has core's tool shape (what `tool()` returns), so an agent calls it like a local tool.
//
// Each call starts the deployed agent's run in the background (`POST /studio/v1/runs`, or a thread's runs, with
// `Prefer: respond-async`), follows the run's stream until its `studio.end` frame and then reads the run. The stream
// carries the server's heartbeats, so a proxy's idle limit never cuts a long run short, and a dropped connection
// resumes with `Last-Event-ID`. A run that did not succeed fails the call with a RemoteAgentError, which the calling
// model reads. A stream lost for another reason (its reconnects spent, a refusal or a redirect, or the
// server's error frame) is followed by one read of the run, within a bound of its own: a run that ended answers as
// usual, and one still going, or one the read cannot see, is cancelled: the call fails with the stream's code and the
// run's id (`details.runId`), and says that running it again takes a new call with a new call id.
//
// Stopping the calling run (the tool context's signal) cancels the deployed run: the call rejects at once and sends
// `POST /studio/v1/runs/{id}/cancel`. The start itself never carries that signal: a start aborted in flight could leave
// a run the server created but whose id never came back, so a start that answers after the stop is cancelled then.
// When the runtime gives the call an id, the run starts with an Idempotency-Key made from it and the calling run's id,
// so a retried or resumed call gets the same run instead of starting a second one. The key replays the first run
// for 24 hours, including a cancelled or failed one, so a call stopped once does not run again under the same call id.

import type { JsonObject, JsonValue, ToolAnnotations, ToolDefinition, ToolExecutionContext } from "@omega/core";
import { RemoteAgentError } from "./errors.js";
import type { RemoteAgentClient, RemoteAssistantRef, RemoteRun, RemoteRunRequest, RemoteRuns, RemoteRunStatus, RemoteRunStep } from "./types.js";

/** Configures the tool created by `asTool()`: its name, deployed entry or assistant, thread, input and output mappings. */
export interface RemoteToolOptions {
  /** The name the calling model uses for the tool. */
  readonly name: string;
  /** What the deployed agent does; the calling model chooses tools by it. */
  readonly description: string;
  /** The entry to run. Default: the assistant's entry, looked up once; without an assistant, the server's default entry. */
  readonly entry?: string;
  /** The assistant to run with, by id, optionally pinned to one version. Default: the entry's default assistant. */
  readonly assistant?: string | RemoteAssistantRef;
  /** Model override forwarded to every run started by this tool. */
  readonly model?: string;
  /** Run every call on this thread, so the deployed agent keeps the conversation. Default: stateless runs. */
  readonly threadId?: string;
  /** The tool's input schema. Default: `{ input: string }`, whose `input` is sent as the run's input. */
  readonly inputSchema?: JsonObject;
  /** The run's input from the call's arguments. Default: `input` with the default schema, else the arguments object. */
  readonly toInput?: (args: JsonObject) => JsonValue;
  /** The tool's result from the run that succeeded. Default: the run's output. */
  readonly toOutput?: (run: RemoteRun) => JsonValue;
  /** Tool annotations. `openWorld: true` (the call leaves this process) is set unless you set it. */
  readonly annotations?: ToolAnnotations;
}

const DEFAULT_INPUT_SCHEMA: JsonObject = {
  type: "object",
  properties: { input: { type: "string", description: "The message or task for the deployed agent." } },
  required: ["input"],
  additionalProperties: false
};

/** How long the cancel a stopped call sends may take. It has its own signal: the caller's has already fired. */
const CANCEL_TIMEOUT_MS = 10_000;
/** How long the read of a run whose stream was lost may take: a bound of its own, so the call never hangs on it. */
const READ_TIMEOUT_MS = 10_000;
/** Statuses of a run that has not ended: such a run, read after its stream was lost, is cancelled. */
const UNSETTLED: ReadonlySet<RemoteRunStatus> = new Set<RemoteRunStatus>(["running", "queued"]);

/** Wraps a deployed agent as a tool in core's shape, so one agent can call another agent's deployment like a local tool. */
export function asTool(client: RemoteAgentClient, options: RemoteToolOptions): ToolDefinition {
  const runs = client?.runs;
  if (typeof runs?.create !== "function" || typeof runs.joinStream !== "function" || typeof runs.get !== "function" ||
    typeof runs.cancel !== "function" || typeof client.assistants?.get !== "function") {
    throw invalid("asTool() needs a client from connect(url, { token }).");
  }
  if (typeof options?.name !== "string" || options.name.trim() === "") {
    throw invalid("asTool() needs a name: the name the calling model uses for the tool.");
  }
  if (typeof options.description !== "string" || options.description.trim() === "") {
    throw invalid("asTool() needs a description: what the deployed agent does, so the calling model knows when to call it.");
  }
  const preset: RemoteAssistantRef | undefined =
    options.assistant === undefined ? undefined : typeof options.assistant === "string" ? { id: options.assistant } : options.assistant;
  const toInput = options.toInput ??
    (options.inputSchema === undefined ? (args: JsonObject): JsonValue => args.input ?? null : (args: JsonObject): JsonValue => args);
  let entry: Promise<string | undefined> | undefined;
  // A run names its entry before its assistant, and an assistant belongs to one entry: look that entry up once (a
  // failed lookup is tried again on the next call).
  const entryOf = (): Promise<string | undefined> => {
    if (options.entry !== undefined) return Promise.resolve(options.entry);
    if (preset === undefined) return Promise.resolve(undefined);
    if (entry !== undefined) return entry;
    const lookup = client.assistants.get(preset.id).then(
      (assistant): string | undefined => assistant.entryId,
      (error: unknown) => { entry = undefined; throw error; }
    );
    entry = lookup;
    return lookup;
  };
  const cancel = (runId: string): void => {
    void runs.cancel(runId, "interrupt", { signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS) }).catch(() => undefined);
  };
  const answer = (ended: RemoteRun): JsonValue => {
    if (ended.status !== "succeeded") throw unfinished(ended);
    return options.toOutput === undefined ? ended.output : options.toOutput(ended);
  };
  // A stream that failed for a reason other than the caller's stop says nothing of the run: read it once. A run that
  // ended answers as after its stream's end. A run still going, or one the read cannot see, is cancelled, so it is not
  // left running with no one following it, and the stream's error names it. The caller's stop still cancels at once.
  const afterLostStream = async (runId: string, error: unknown, signal: AbortSignal | undefined): Promise<JsonValue> => {
    const read = await readWithin(runs, runId, READ_TIMEOUT_MS, signal);
    if (signal !== undefined && isAborted(signal)) {
      cancel(runId);
      throw abortReason(signal);
    }
    if (read !== undefined && !UNSETTLED.has(read.status)) return answer(read);
    cancel(runId);
    throw withRunId(error, runId);
  };
  return {
    name: options.name,
    description: options.description,
    inputSchema: options.inputSchema ?? DEFAULT_INPUT_SCHEMA,
    annotations: { openWorld: true, ...(Object.hasOwn(options, "annotations") ? options.annotations : undefined) },
    async execute(args: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
      const signal = context?.signal;
      const entryId = await entryOf();
      if (signal !== undefined && isAborted(signal)) throw abortReason(signal);
      const request: RemoteRunRequest = {
        input: toInput(withoutCallId(args)),
        ...(entryId === undefined ? {} : { entry: entryId }),
        ...(options.model === undefined ? {} : { model: options.model }),
        ...(preset === undefined ? {} : { preset })
      };
      const idempotencyKey = await callKeyOf(options.name, context, args);
      if (signal !== undefined && isAborted(signal)) throw abortReason(signal);
      const started = runs.create(request, {
        ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey })
      });
      const run = await startedOrStopped(started, signal, cancel);
      try {
        // The parts are not the result: the run read after its end is. Following them to the end keeps the call alive.
        for await (const part of runs.joinStream(run.id, signal === undefined ? {} : { signal })) void part;
      } catch (error) {
        if (signal === undefined || !isAborted(signal)) return afterLostStream(run.id, error, signal);
      }
      // The caller's signal closes the stream without an error: the deployed run is cancelled, not left running.
      if (signal !== undefined && isAborted(signal)) {
        cancel(run.id);
        throw abortReason(signal);
      }
      return answer(await runs.get(run.id));
    }
  };
}

/**
 * The run, read within `ms` and before the caller's signal fires; undefined when the read fails, takes longer, or
 * answers something that is not a run. `runs.get` takes no signal, so the bound is a timer of its own that the read
 * races: a read that never answers is left behind, not waited for.
 */
function readWithin(runs: RemoteRuns, runId: string, ms: number, signal: AbortSignal | undefined): Promise<RemoteRun | undefined> {
  return new Promise<RemoteRun | undefined>((resolve) => {
    const settle = (run: RemoteRun | undefined): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(run);
    };
    const stop = (): void => { settle(undefined); };
    const timer = setTimeout(stop, ms);
    signal?.addEventListener("abort", stop, { once: true });
    void Promise.resolve().then(() => runs.get(runId)).then(
      (run: unknown) => { settle(isRun(run) ? run : undefined); },
      () => { settle(undefined); }
    );
  });
}

function isRun(value: unknown): value is RemoteRun {
  return typeof value === "object" && value !== null && Object.hasOwn(value, "status")
    && typeof (value as { readonly status?: unknown }).status === "string";
}

/**
 * The stream's error once the run it lost is cancelled: a copy with the same status and code, the run's id added to
 * its details the way a run that did not succeed carries it, and the tool's own words. The stream's words say how to
 * reach the stream again, which no longer helps: the run is cancelled, so running it again takes a new call with a
 * new call id. Any other error is rethrown as it is.
 */
function withRunId(error: unknown, runId: string): unknown {
  if (!(error instanceof RemoteAgentError)) return error;
  const words = `The deployed agent's run ${runId} lost its stream, so the tool cancelled the run. ` +
    "To run it again, make a new call with a new call id.";
  return new RemoteAgentError(error.status, error.code, words, { ...error.details, runId });
}

/**
 * Whether the signal has fired, read now. A function call keeps the compiler from carrying an earlier check of
 * `aborted` across the awaits in between, which would make a later check look impossible.
 */
function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * The started run, or the caller's abort reason as soon as the signal fires. A start that answers after that is
 * cancelled at once: no one waits for the run it started.
 */
function startedOrStopped(started: Promise<RemoteRun>, signal: AbortSignal | undefined, cancel: (runId: string) => void): Promise<RemoteRun> {
  if (signal === undefined) return started;
  return new Promise<RemoteRun>((resolve, reject) => {
    const stop = (): void => { reject(abortReason(signal)); };
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    started.then(
      (run) => {
        signal.removeEventListener("abort", stop);
        if (signal.aborted) cancel(run.id);
        else resolve(run);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      }
    );
  });
}

function abortReason(signal: AbortSignal): unknown {
  const reason: unknown = signal.reason;
  return reason ?? new RemoteAgentError(null, "aborted", "The calling run was stopped, so the deployed agent's run was cancelled.");
}

/**
 * The call's arguments without the call id core's tool registry adds to them (`callId`): the registry checks the
 * arguments against the input schema without it, so it is not part of the run's input either.
 */
function withoutCallId(args: JsonObject): JsonObject {
  if (typeof args !== "object" || args === null || !Object.hasOwn(args, "callId")) return args;
  const rest: JsonObject = { ...args };
  delete rest.callId;
  return rest;
}

/**
 * The run start's Idempotency-Key: the tool's name, the calling run's id and the call's id. A call id is unique only
 * within one run, so the run id scopes it. Without both ids there is none; an oversized tuple gets a stable digest.
 */
async function callKeyOf(name: string, context: ToolExecutionContext | undefined, args: JsonObject): Promise<string | undefined> {
  const runId: unknown = context?.runId;
  const callId: unknown = typeof args === "object" && args !== null && Object.hasOwn(args, "callId") ? args.callId : undefined;
  const call = typeof callId === "number" && Number.isFinite(callId) ? String(callId) : callId;
  if (typeof runId !== "string" || runId === "" || typeof call !== "string" || call === "") return undefined;
  const key = [name, runId, call].map((part) => encodeURIComponent(part)).join(":");
  // Preserve existing keys within the server's limit: 1 to 255 visible ASCII characters.
  if (/^[\x21-\x7e]{1,255}$/.test(key)) return key;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
  // One colon distinguishes the digest namespace from the two-colon encoded tuple.
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function unfinished(run: RemoteRun): RemoteAgentError {
  const details = { runId: run.id, status: run.status };
  const said = (text: string) => new RemoteAgentError(null, "run_not_succeeded", text, details);
  if (run.status === "failed") {
    const reason = failureOf(run);
    return said(`The deployed agent's run ${run.id} failed${reason === undefined ? "" : `: ${reason}`}.`);
  }
  if (run.status === "waiting" || run.status === "paused") {
    return said(`The deployed agent's run ${run.id} is waiting for a person (${run.status}). ` +
      "Answer its interrupt on the agent server (interrupts.resolve), then read the run again.");
  }
  if (run.status === "running" || run.status === "queued") {
    return said(`The deployed agent's run ${run.id} has not finished (${run.status}). Join it (runs.join) to wait for its answer.`);
  }
  return said(`The deployed agent's run ${run.id} ended ${run.status} without an answer.`);
}

/** The error of the run's last failed step, when it has one. */
function failureOf(run: RemoteRun): string | undefined {
  const steps: readonly RemoteRunStep[] = run.steps ?? [];
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step?.status === "failed" && typeof step.error === "string" && step.error !== "") return step.error;
  }
  return undefined;
}

function invalid(message: string): RemoteAgentError {
  return new RemoteAgentError(null, "invalid_options", message);
}
