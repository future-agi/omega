/**
 * `omega chat --trajectory-out <file>` (or `OMEGA_TRAJECTORY_OUT`): the whole run as one ATIF-v1.7 JSON document, with
 * the system prompt, every message, reasoning, tool call, tool result and token count.
 *
 * The recorder in `atif-trajectory.ts` collects the steps; this file projects them to v1.7 and keeps the file on disk.
 * v1.8 differs from v1.7 only in audio parts, which Omega does not write, so both files hold the same steps.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { ownCopy, ownField } from "../own-fields.js";
import { ownEnvValue } from "../providers/route-overrides.js";
import type {
  AtifAgent,
  AtifFinalMetrics,
  AtifStep,
  AtifToolCall,
  AtifTrajectory,
} from "./atif-trajectory.js";

export const TRAJECTORY_OUT_SCHEMA_VERSION = "ATIF-v1.7" as const;

const FLAG = "--trajectory-out";
/** Between two writes of a running turn. The end of a turn, of the chat and of the process write at once. */
const WRITE_INTERVAL_MS = 1_000;

export type TrajectoryRunStatus = "running" | "completed" | "interrupted" | "failed";

export interface TrajectoryOutStep extends AtifStep {
  readonly llm_call_count?: number;
}

export interface TrajectoryOutDocument {
  readonly schema_version: typeof TRAJECTORY_OUT_SCHEMA_VERSION;
  readonly session_id: string;
  readonly trajectory_id: string;
  readonly agent: AtifAgent;
  readonly steps: readonly TrajectoryOutStep[];
  readonly final_metrics: AtifFinalMetrics;
  readonly extra: Readonly<Record<string, unknown>>;
}

// --- Where the file goes ---------------------------------------------------------------------------------------------

let launchPath: string | undefined;
let requestedPath: string | undefined;
let recorderStarted = false;

/** Takes `--trajectory-out` out of the launch arguments. What follows `--` is prompt text. The first one counts. */
export function takeTrajectoryOutFlag(args: readonly string[]): {
  readonly args: readonly string[];
  readonly path?: string;
  readonly refusal?: string;
} {
  const rest: string[] = [];
  const paths: string[] = [];
  let index = 0;
  for (; index < args.length && args[index] !== "--"; index += 1) {
    const word = args[index]!;
    if (word !== FLAG && !word.startsWith(`${FLAG}=`)) {
      rest.push(word);
      continue;
    }
    const joined = word !== FLAG;
    const next = args[index + 1];
    const value = joined ? word.slice(FLAG.length + 1) : next?.startsWith("--") ? undefined : next;
    if (value === undefined || value.trim() === "") {
      return { args, refusal: `omega chat: ${FLAG} needs a file: ${FLAG} trajectory.json\n` };
    }
    paths.push(value.trim());
    if (!joined) index += 1;
  }
  const kept = [...rest, ...args.slice(index)];
  return paths.length > 0 ? { args: kept, path: paths[0]! } : { args: kept };
}

/** Runs the chat with the flag taken out, and says so when the chat that ran records no trajectory. */
export async function runChatWithTrajectoryOut(
  args: readonly string[],
  chat: (args: string[]) => Promise<number>,
  stderr: (text: string) => void = (text) => void process.stderr.write(text),
): Promise<number> {
  const taken = takeTrajectoryOutFlag(args);
  const refusal = ownField(taken, "refusal");
  if (refusal !== undefined) {
    stderr(refusal);
    return 2;
  }
  // Absolute from the start: the chat can change its directory.
  const path = ownField(taken, "path");
  launchPath = path === undefined ? undefined : resolve(path);
  recorderStarted = false;
  try {
    const code = await chat([...taken.args]);
    if (launchPath !== undefined && !recorderStarted && code === 0) {
      stderr(
        `omega chat: ${FLAG} wrote no file: the full-screen chat records no trajectory. Add --classic, or give the message on the command line.\n`,
      );
    }
    return code;
  } finally {
    launchPath = undefined;
    requestedPath = undefined;
  }
}

/** The file asked for, by the flag or else the variable. It is kept for the recorder that starts next. */
export function requestTrajectoryOut(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const fromEnv = ownEnvValue(env, "OMEGA_TRAJECTORY_OUT")?.trim();
  requestedPath = launchPath ?? (fromEnv ? resolve(fromEnv) : undefined);
  return requestedPath;
}

/** Hands the requested file to one recorder. A chat started inside a tool must not inherit it and write over it. */
export function claimTrajectoryOut(): string | undefined {
  const path = requestedPath;
  requestedPath = undefined;
  if (path === undefined) return undefined;
  recorderStarted = true;
  delete process.env["OMEGA_TRAJECTORY_OUT"];
  return path;
}

// --- What goes into it -----------------------------------------------------------------------------------------------

export interface TrajectoryOutOptions {
  readonly path: string;
  /** The recorder's steps, already screened for secrets when they were recorded. */
  readonly build: () => AtifTrajectory;
  readonly scrub: (text: string) => string;
  readonly stderr?: (text: string) => void;
}

export interface TrajectoryOut {
  readonly path: string;
  /** True until this turn's system prompt is known, so its request is read once per turn. */
  wantsRequest(): boolean;
  beginTurn(userStep: AtifStep): void;
  request(providerId: unknown, systemPrompt: string | undefined): void;
  /** `step` stands for one model reply. */
  modelReplied(step: AtifStep): void;
  endTurn(status: string | undefined, error: string | undefined): void;
  document(): TrajectoryOutDocument;
  /** Notes a change. The file follows within a second. */
  changed(): void;
  flush(): void;
  dispose(): void;
}

/** `value` with `change` applied to every string in it. Keys, numbers and shapes stay. */
function mapStrings<T>(value: T, change: (text: string) => string): T {
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return change(item);
    if (Array.isArray(item)) return item.map(walk);
    if (item === null || typeof item !== "object") return item;
    return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, walk(entry)]));
  };
  return walk(value) as T;
}

/** The step screened again. Ids stay as they are, so that a result still names its call. */
function scrubStep(step: TrajectoryOutStep, scrub: (text: string) => string): TrajectoryOutStep {
  return {
    ...step,
    message: scrub(step.message),
    ...(step.reasoning_content !== undefined
      ? { reasoning_content: scrub(step.reasoning_content) }
      : {}),
    ...(step.tool_calls !== undefined
      ? {
          tool_calls: step.tool_calls.map(
            (call): AtifToolCall => ({ ...call, arguments: mapStrings(call.arguments, scrub) }),
          ),
        }
      : {}),
    ...(step.observation !== undefined
      ? {
          observation: {
            results: step.observation.results.map((result) => ({
              ...result,
              content: scrub(result.content),
            })),
          },
        }
      : {}),
  };
}

function writeWhole(path: string, text: string, durable: boolean): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    const file = openSync(temporary, "wx");
    try {
      writeFileSync(file, text, "utf8");
      if (durable) fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Keeps one trajectory file up to date. Each write replaces the whole file, so a reader never sees half a document.
 * SIGINT, SIGTERM and an uncaught error all end in the process's `exit` event, which writes the last state.
 */
export function createTrajectoryOut(options: TrajectoryOutOptions): TrajectoryOut {
  const trajectoryId = randomUUID();
  const systemBefore = new Map<AtifStep | undefined, string>();
  const modelSteps = new Set<AtifStep>();
  const stderr = ownField(options, "stderr") ?? ((text: string) => void process.stderr.write(text));
  let turnStart: AtifStep | undefined;
  let awaitingRequest = false;
  let systemPrompt: string | undefined;
  let provider: string | undefined;
  let status: TrajectoryRunStatus = "running";
  let failure: string | undefined;
  let toolDefinitions: AtifAgent["tool_definitions"];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextWriteAt = 0;
  let saidWhy = false;

  const documentWith = (screenAgain: boolean): TrajectoryOutDocument => {
    const recorded = options.build();
    toolDefinitions ??= mapStrings(recorded.agent.tool_definitions, options.scrub);
    const effort = ownCopy(ownField(recorded.agent, "extra"))["reasoning_effort"];
    const steps: Omit<TrajectoryOutStep, "step_id">[] = [];
    for (const [at, step] of recorded.steps.entries()) {
      const system = systemBefore.get(step) ?? (at === 0 ? systemBefore.get(undefined) : undefined);
      if (system !== undefined) {
        steps.push({ timestamp: step.timestamp, source: "system", message: system });
      }
      const { step_id: _recorded, ...rest } = step;
      steps.push(modelSteps.has(step) ? { ...rest, llm_call_count: 1 } : rest);
    }
    const { license: _license, ...extra } = ownCopy(ownField(recorded, "extra"));
    return {
      schema_version: TRAJECTORY_OUT_SCHEMA_VERSION,
      session_id: recorded.session_id,
      trajectory_id: trajectoryId,
      agent: {
        name: recorded.agent.name,
        version: recorded.agent.version,
        model_name: recorded.agent.model_name,
        ...(toolDefinitions !== undefined ? { tool_definitions: toolDefinitions } : {}),
        extra: {
          ...(provider !== undefined ? { provider_id: provider } : {}),
          ...(effort !== undefined ? { reasoning_effort: effort } : {}),
        },
      },
      steps: steps.map((step, index) => {
        const numbered = { step_id: index + 1, ...step };
        return screenAgain ? scrubStep(numbered, options.scrub) : numbered;
      }),
      final_metrics: { ...recorded.final_metrics, total_steps: steps.length },
      extra: {
        ...extra,
        run_status: status,
        ...(failure !== undefined ? { error: failure } : {}),
      },
    };
  };

  /** `last`: also screens every step again, for a secret that became known after its step was recorded, and syncs. */
  const write = (last: boolean): void => {
    clearTimeout(timer);
    timer = undefined;
    const started = Date.now();
    try {
      const document = documentWith(last);
      if (document.steps.length === 0) return;
      writeWhole(options.path, `${JSON.stringify(document, null, 2)}\n`, last);
    } catch (error) {
      // A trajectory that cannot be written never ends the run it records.
      if (!saidWhy) {
        const { code, message } = error as { code?: string; message?: string };
        stderr(
          `omega chat: the trajectory could not be written to ${options.path}: ${code ?? options.scrub(message ?? "unknown error")}\n`,
        );
      }
      saidWhy = true;
    }
    // A long run has a large file: writing it takes at most a twentieth of the time.
    const ended = Date.now();
    nextWriteAt = ended + Math.max(WRITE_INTERVAL_MS, (ended - started) * 20);
  };

  const onExit = (): void => {
    if (status === "running") status = "interrupted";
    write(true);
  };
  process.once("exit", onExit);

  return {
    path: options.path,
    wantsRequest: () => awaitingRequest,
    beginTurn(userStep) {
      turnStart = userStep;
      awaitingRequest = true;
      status = "running";
      failure = undefined;
    },
    request(providerId, prompt) {
      if (typeof providerId === "string" && providerId !== "") provider = providerId;
      if (!awaitingRequest || prompt === undefined) return;
      awaitingRequest = false;
      // A prompt that did not change since the last turn is not written again.
      if (prompt === "" || prompt === systemPrompt) return;
      systemPrompt = prompt;
      systemBefore.set(turnStart, options.scrub(prompt));
    },
    modelReplied(step) {
      modelSteps.add(step);
    },
    endTurn(ended, error) {
      status = ended === "interrupted" || ended === "failed" ? ended : "completed";
      failure = error === undefined ? undefined : options.scrub(error);
      write(false);
    },
    document: () => documentWith(false),
    changed() {
      if (timer !== undefined) return;
      const wait = nextWriteAt - Date.now();
      if (wait <= 0) {
        write(false);
        return;
      }
      timer = setTimeout(() => write(false), wait);
      timer.unref();
    },
    flush: () => write(true),
    dispose() {
      clearTimeout(timer);
      timer = undefined;
      process.removeListener("exit", onExit);
    },
  };
}
