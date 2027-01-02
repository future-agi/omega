/**
 * shell-background-jobs.ts — background shell jobs for one run.
 *
 * With `BaselineBashToolOptions.backgroundJobs`, `shell` takes `background: true`: the command line starts as one
 * `sandbox.run` call and the tool returns a job id at once. `shell_output` lists the run's jobs, or reads one job's
 * output from a cursor and can wait for it to end; `shell_kill` stops one; where a host allows it, `shell_input` writes to one
 * started with `stdin` or in a terminal (`tty`). A run owns a table of its jobs ({@link createRunShellJobs}); tools reach it through the
 * {@link RUN_SHELL_JOBS} symbol on their execution context. A normal table is run-scoped. A host chat session can supply a
 * persistent one: later turns see its jobs, and the host can move a running foreground command into it.
 *
 * A background start is judged as a blocking call is: the same argv goes through the runtime's approval, the
 * permission guard and the sandbox's own preflight (`inspectCommand` first: its refusal is thrown verbatim, and a line
 * the sandbox holds for approval is refused in the background). The run signal stops every job at once, and the run's
 * end reaps the rest ({@link RunShellJobs.reap}): each job still running and each process group a finished command
 * left behind (a `&` child) is killed and traced as `shell.orphan_reaped`, by process id or container id and the
 * command NAME only, with no argument.
 *
 * Supported sandboxes: `LocalSandbox` (detached process groups; an abort sends SIGTERM to the group and SIGKILL 1.5 s
 * later) and `DockerSandbox` (one `--init` container per job, removed after it). Any other sandbox is refused with
 * `background_unsupported`, unless it carries a runner under {@link SANDBOX_BACKGROUND_RUN}.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

import { legacyServiceLifetime } from "./effort-policy/service-leases.js";

export function serviceLeasesFor(jobs: RunShellJobs): import("./effort-policy/service-leases.js").ServiceLease[] {
  const lifetime = shouldPreserveContainerServices() ? "handoff" : "run";
  return jobs.list().flatMap(job => job.state === "running" && job.pid !== undefined
    ? [{ id: job.jobId, pid: job.pid, startTimeMs: Date.parse(job.startedAt), lifetime }]
    : []);
}

function shouldPreserveContainerServices(): boolean {
  const container = process.platform === "linux" && (existsSync("/.dockerenv") || existsSync("/run/.containerenv"));
  return legacyServiceLifetime(container, process.env.OMEGA_KEEP_CONTAINER_SERVICES) === "handoff";
}
import { withBuiltInToolIdentity } from "./built-in-tool-identity.js";
import { maskedEventErrorText } from "./known-value-error-text.js";
import { redactSecretsInText } from "./secret-redaction.js";
import { screenToolResultSecrets } from "./runtime-tool-result-screen.js";
import { DockerSandbox, LocalSandbox } from "./sandbox.js";
import { defineTool } from "./tools.js";
import type { JsonObject, JsonValue, Sandbox, SandboxCommandResult, SandboxRunCommand, ToolApprovalPolicy, ToolDefinition, ToolExecutionContext } from "./types.js";

/** The tool-context field that holds the run's {@link RunShellJobs}. Host bookkeeping, not a public context field. */
export const RUN_SHELL_JOBS: unique symbol = Symbol.for("omega.tool.run-shell-jobs");
/** The run-scoped table used to reap orphaned children of blocking shell calls. */
export const RUN_BLOCKING_SHELL_JOBS: unique symbol = Symbol.for("omega.tool.blocking-shell-jobs");

/**
 * A sandbox that is neither a `LocalSandbox` nor a `DockerSandbox` may still run background jobs: it carries, under
 * this symbol, the function that runs one (called as `sandbox.run` is, with the job's signal and chunk observers).
 */
export const SANDBOX_BACKGROUND_RUN: unique symbol = Symbol.for("omega.sandbox.background-run");

/** The run-command field `LocalSandbox` and `DockerSandbox` tell what they started (sandbox.ts reads it under the same key). */
const SANDBOX_SPAWN_OBSERVER: unique symbol = Symbol.for("omega.sandbox.spawn-observer");
/** What a sandbox started for one command: the local process id (also its group id) or the Docker container id. */
interface SandboxSpawn { readonly pid?: number; readonly containerId?: string }

/** Where a background job is: running, ended by its own exit, stopped (`shell_kill`, the run signal or the run's end), past its wall clock, or failed to run. */
export type ShellJobState = "running" | "exited" | "killed" | "timed_out" | "failed";

/** Why a background-job call was refused. */
export type ShellJobErrorCode = "not_found" | "background_unavailable" | "background_unsupported" | "too_many_jobs" | "no_input" | "terminal_unavailable";

/** A refused background-job call; the message starts with the code. */
export class ShellJobError extends Error {
  readonly code: ShellJobErrorCode;
  /** The refused sandbox's mode, for `background_unsupported`. */
  readonly mode: string | undefined;
  constructor(code: ShellJobErrorCode, message: string, mode?: string) {
    super(`${code}: ${message}`);
    this.name = "ShellJobError";
    this.code = code;
    this.mode = mode;
  }
}

/** One job as `shell_output` lists it. */
export interface ShellJobSummary {
  readonly jobId: string;
  readonly state: ShellJobState;
  /** The command's program name (its first word), without its arguments. */
  readonly command: string;
  /** The redacted command line, for host UIs that need to distinguish retained jobs. */
  readonly commandLine?: string;
  /** The spawned process id when the sandbox exposes one, for host-side row deduplication. */
  readonly pid?: number;
  readonly startedAt: string;
  readonly exitCode?: number;
  /** It runs and reads what `shell_input` and {@link RunShellJobs.write} send. */
  readonly acceptsInput?: true;
  /** It runs in a terminal of its own. */
  readonly tty?: true;
}

/** What {@link RunShellJobs.reap} did. */
export interface ShellJobReapReport {
  /** Jobs and leftover process groups or containers it stopped. */
  readonly reaped: number;
  /** Jobs still unsettled when the wait ended. */
  readonly incomplete: readonly string[];
}

/** Options of {@link createRunShellJobs}. */
export interface RunShellJobsOptions {
  /** Jobs kept, finished ones included (default 32). Only finished jobs make room; a start beyond it is refused. */
  readonly maxRetained?: number;
  /** Keep jobs after the model run ends; the host must call `reap` when its session ends. */
  readonly persistent?: boolean;
  /** Receives the table's trace events (`shell.orphan_reaped`, `shell.job.reap_incomplete`). */
  readonly onEvent?: (kind: "shell.orphan_reaped" | "shell.job.reap_incomplete", data: JsonObject) => void | Promise<void>;
}

/** One job's output independent from the model tool cursor. */
export interface ShellJobPoll {
  readonly jobId: string;
  readonly state: ShellJobState;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly error?: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly cursor: { readonly stdout: number; readonly stderr: number };
  readonly more?: boolean;
}

/** Background shell jobs owned by one model run or a persistent host session. */
export interface RunShellJobs {
  /** Whether jobs survive the end of the model run and belong to the host session. */
  readonly persistent: boolean;
  /** The jobs, oldest first. */
  list(): ShellJobSummary[];
  /** Poll output without waiting. The cursor is independent from shell_output's model cursor. */
  poll(jobId: string, cursor?: { readonly stdout: number; readonly stderr: number }): ShellJobPoll;
  /** Stop one job and return its final summary. */
  stop(jobId: string): Promise<ShellJobSummary>;
  /**
   * Sends what a person typed to a job that accepts input; `end` then ends the input (Ctrl-D in a terminal). The sandbox does not
   * judge it as it judges the model's `shell_input`. A job that takes none is refused with `no_input`.
   */
  write(jobId: string, text: string, options?: { readonly end?: boolean }): Promise<ShellJobSummary>;
  /** The blocking `shell` calls running now that {@link moveToBackground} can move, oldest first. */
  foreground(): ShellJobSummary[];
  /**
   * Moves a running blocking `shell` call into the table, the newest one without an id: the call returns at once with the job id,
   * and the command runs on without the call's time limit. `not_found` when none runs. Only a persistent table has such calls.
   */
  moveToBackground(jobId?: string): ShellJobSummary;
  /**
   * Stops every running job, waits up to `timeoutMs` (default 10000) for them to settle, kills each process group a
   * finished command left behind, and traces each kill as `shell.orphan_reaped` (and `shell.job.reap_incomplete`
   * for jobs still unsettled). The table takes no new job afterwards.
   */
  reap(options?: { readonly timeoutMs?: number }): Promise<ShellJobReapReport>;
}

/** Bytes kept from the start of each stream, and from its end. */
const HEAD_BYTES = 16 * 1024;
const TAIL_BYTES = 1024 * 1024;
/** What the sandbox itself keeps of a job's output (`maxOutputBytes`); the table reads the chunk observers. */
export const SHELL_JOB_SANDBOX_CAPTURE_BYTES = 1024 * 1024;
const DEFAULT_MAX_RUNNING = 4;
const DEFAULT_MAX_RETAINED = 32;
const DEFAULT_WALL_CLOCK_MS = 1_800_000;
const MIN_WALL_CLOCK_MS = 1_000;
const MAX_WALL_CLOCK_MS = 14_400_000;
/** A job of a chat without a limit of its own: the longest timer there is, about 24 days. It ends with the chat, or when it is stopped. */
const CHAT_WALL_CLOCK_MS = 2_147_483_647;
/** A shorter limit counts as left out in a chat: a model writes 1000 for a server that is to keep running, whatever the field says. */
const CHAT_WALL_CLOCK_FROM_MS = 60_000;
const MAX_WAIT_MS = 600_000;
const START_SETTLE_MS = 250;
/** In a chat a start also returns the first words of the job: this long for them at most, and until it was quiet for so long. */
const FIRST_WORDS_MS = 2_000;
const FIRST_WORDS_QUIET_MS = 500;
const FIRST_WORDS_CHARS = 2_000;
const STAYS_NOTE = "It keeps running after this answer, until it is stopped. An address that it has printed is up: say so, and do not check it with another command such as curl, because each one asks the person a question. shell_output reads what it prints without a question. Stop exactly this one with shell_kill and its jobId, never with pkill, pgrep or kill: those can end programs of other people.";
const INPUT_NOTE = "It reads what shell_input sends, and its input stays open until end:true.";
const MOVED_NOTE = "The person moved this command to the background while it ran. It has not ended: what it printed so far is here.";
const KILL_SETTLE_MS = 5_000;
const DEFAULT_REAP_MS = 10_000;
/** The longest unfinished last line a read holds back for the next one. */
const HELD_LINE_BYTES = 4096;

/** One output stream: the first {@link HEAD_BYTES} and the last {@link TAIL_BYTES}, at absolute byte offsets. */
class JobStream {
  private readonly head: Buffer[] = [];
  private headLength = 0;
  private readonly tail: Buffer[] = [];
  private tailLength = 0;
  total = 0;

  push(text: string): void {
    if (text.length === 0) return;
    const bytes = Buffer.from(text, "utf8");
    this.total += bytes.length;
    if (this.headLength < HEAD_BYTES) {
      const kept = bytes.subarray(0, HEAD_BYTES - this.headLength);
      this.head.push(kept);
      this.headLength += kept.length;
    }
    this.tail.push(bytes);
    this.tailLength += bytes.length;
    while (this.tailLength > TAIL_BYTES) {
      const first = this.tail[0]!, excess = this.tailLength - TAIL_BYTES;
      if (first.length <= excess) { this.tail.shift(); this.tailLength -= first.length; }
      else { this.tail[0] = first.subarray(excess); this.tailLength -= excess; }
    }
  }

  /**
   * Up to `maxBytes` from `from`, the offset after them, and the bytes skipped because neither end kept them. While more
   * output can follow (`open`, or bytes past the cut), a read that holds a newline ends after its last one when the part
   * after it is short: a secret printed on one line reaches the secret screen in one piece.
   */
  read(from: number, maxBytes: number, open = false): { text: string; next: number; dropped: number } {
    let position = Math.min(Math.max(0, Math.floor(from)), this.total), budget = Math.max(0, Math.floor(maxBytes)), dropped = 0;
    const parts: Buffer[] = [];
    if (position < this.headLength && budget > 0) {
      const taken = Buffer.concat(this.head).subarray(position, Math.min(this.headLength, position + budget));
      parts.push(taken);
      position += taken.length;
      budget -= taken.length;
    }
    const tailStart = this.total - this.tailLength;
    if (budget > 0 && position < this.total) {
      if (position < tailStart) { dropped = tailStart - position; position = tailStart; }
      const taken = Buffer.concat(this.tail).subarray(position - tailStart, Math.min(this.tailLength, position - tailStart + budget));
      parts.push(taken);
      position += taken.length;
    }
    let bytes = Buffer.concat(parts);
    // A cut inside a UTF-8 sequence ends the read before that sequence; the next read starts with it.
    if (position < this.total) {
      const cut = incompleteUtf8Suffix(bytes);
      if (cut > 0 && cut < bytes.length) { bytes = bytes.subarray(0, bytes.length - cut); position -= cut; }
    }
    if (open || position < this.total) {
      const lastNewline = bytes.lastIndexOf(0x0a);
      const partial = bytes.length - lastNewline - 1;
      if (lastNewline >= 0 && partial > 0 && partial <= HELD_LINE_BYTES) { bytes = bytes.subarray(0, lastNewline + 1); position -= partial; }
    }
    return { text: bytes.toString("utf8"), next: position, dropped };
  }
}

function incompleteUtf8Suffix(bytes: Buffer): number {
  for (let back = 1; back <= Math.min(4, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const width = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return width > back ? back : 0;
  }
  return 0;
}

type JobEnd = "exit" | "kill" | "run" | "reap";

interface ShellJob {
  readonly id: string;
  readonly name: string;
  readonly commandLine: string;
  readonly startedAt: string;
  readonly wallClockMs: number;
  readonly stdout: JobStream;
  readonly stderr: JobStream;
  readonly abort: AbortController;
  readonly readCursor: { stdout: number; stderr: number };
  state: ShellJobState;
  exitCode?: number;
  timedOut?: boolean;
  error?: string;
  endedBy?: JobEnd;
  observerGapBytes?: number;
  spawn?: SandboxSpawn;
  settled: Promise<void>;
  /** When it last printed something. */
  printedAt: number;
  /** What it reads, for a job started with input. */
  input?: JobInput;
  /** A process group the job's command left behind after it ended (local sandboxes only). */
  orphanGroup?: GroupRecord | undefined;
}

/** A process group and the members it had when it was recorded (pid to `/proc` start time), so a reused group id is told apart. */
interface GroupRecord { readonly pgid: number; readonly members: ReadonlyMap<number, string> }

/** A process group a finished command left running: a blocking `shell` call's, or an evicted job's. */
interface OrphanGroup { readonly group: GroupRecord; readonly name: string; readonly jobId?: string }

/** The tables of runs still in progress, for the process-exit hook. */
const liveTables = new Set<ShellJobTable>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => { noteProcessIsEnding();
    // Every table, persistent ones included: a persistent table lives across a chat's turns, not across
    // processes (a new chat starts an empty table and cannot reattach), so a job left running here would
    // hold its ports and CPU unseen. This is the only cleanup on a crash or a timed-out shutdown.
    for (const table of liveTables) table.terminateAll();
  });
}

class ShellJobTable implements RunShellJobs {
  readonly persistent: boolean;
  private readonly jobs = new Map<string, ShellJob>();
  private readonly orphans: OrphanGroup[] = [];
  /** Blocking calls the host can move here, by job id. */
  private readonly movable = new Map<string, { readonly job: ShellJob; readonly move: () => void }>();
  private readonly maxRetained: number;
  private closed = false;

  private readonly options: RunShellJobsOptions;

  constructor(options: RunShellJobsOptions) {
    this.options = options;
    this.persistent = options.persistent === true;
    const retained = options.maxRetained;
    this.maxRetained = typeof retained === "number" && Number.isInteger(retained) && retained >= 1 ? retained : DEFAULT_MAX_RETAINED;
    liveTables.add(this);
    installExitHook();
  }

  list(): ShellJobSummary[] {
    return [...this.jobs.values()].map((job) => this.summary(job));
  }

  poll(jobId: string, cursor: { readonly stdout: number; readonly stderr: number } = { stdout: 0, stderr: 0 }): ShellJobPoll {
    const job = this.get(jobId);
    const isMidLine = mayEndMidLine(job);
    const out = job.stdout.read(cursor.stdout, 8 * 1024, isMidLine);
    const err = job.stderr.read(cursor.stderr, 8 * 1024, isMidLine);
    const screenedOutput = screenToolResultSecrets({ stdout: out.text, stderr: err.text }).value as JsonObject;
    const stdout = typeof screenedOutput.stdout === "string" ? screenedOutput.stdout : "";
    const stderr = typeof screenedOutput.stderr === "string" ? screenedOutput.stderr : "";
    return {
      jobId: job.id,
      state: job.state,
      ...(job.state !== "running" && job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      ...(job.timedOut === true ? { timedOut: true } : {}),
      ...(job.error !== undefined ? { error: job.error } : {}),
      stdout,
      stderr,
      cursor: { stdout: out.next, stderr: err.next },
      ...(out.next < job.stdout.total || err.next < job.stderr.total ? { more: true } : {})
    };
  }

  async stop(jobId: string): Promise<ShellJobSummary> {
    const job = this.get(jobId);
    await this.kill(job);
    return this.summary(job);
  }

  async write(jobId: string, text: string, options: { readonly end?: boolean } = {}): Promise<ShellJobSummary> {
    const job = this.get(jobId);
    await sendInput(job, text, options.end === true);
    return this.summary(job);
  }

  foreground(): ShellJobSummary[] {
    return [...this.movable.values()].map(({ job }) => this.summary(job));
  }

  moveToBackground(jobId?: string): ShellJobSummary {
    const found = jobId === undefined ? [...this.movable.values()].at(-1) : this.movable.get(jobId);
    if (found === undefined) throw new ShellJobError("not_found", jobId === undefined ? "no command runs in the foreground." : `no command ${jobId} runs in the foreground.`);
    this.makeRoom();
    this.movable.delete(found.job.id);
    this.jobs.set(found.job.id, found.job);
    found.move();
    return this.summary(found.job);
  }

  /**
   * Runs a blocking call in a way that {@link moveToBackground} can move it. The call's signal and time limit hold until then, kept
   * here and not by the sandbox, because a moved command goes on without them. Gives the result, or the job the command became.
   */
  async runMovable(run: (command: SandboxRunCommand) => Promise<SandboxCommandResult>, spec: SandboxRunCommand, name: string, commandLine: string, isDocker: boolean): Promise<{ readonly result: SandboxCommandResult } | { readonly job: ShellJob }> {
    const { signal, timeoutMs } = spec, abort = new AbortController(), job = newJob(name, commandLine, CHAT_WALL_CLOCK_MS, abort);
    const spawned = (spec as { readonly [SANDBOX_SPAWN_OBSERVER]?: (spawn: SandboxSpawn) => void })[SANDBOX_SPAWN_OBSERVER];
    let isMoved = false, isLate = false;
    const stop = (): void => { abort.abort(signal?.reason); };
    const timer = timeoutMs === undefined || timeoutMs <= 0 ? undefined
      : setTimeout(() => { isLate = true; abort.abort(new Error("The command's time is over.")); }, Math.min(timeoutMs, CHAT_WALL_CLOCK_MS));
    const release = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", stop); };
    if (signal?.aborted === true) stop(); else signal?.addEventListener("abort", stop, { once: true });
    const command = observed(job, { ...spec, signal: abort.signal, ...(timer === undefined ? {} : { timeoutMs: CHAT_WALL_CLOCK_MS }) }, spawned);
    const started = Promise.resolve().then(() => run(command));
    const moved = new Promise<ShellJob>((resolve) => {
      this.movable.set(job.id, { job, move: () => { isMoved = true; release(); resolve(job); } });
    });
    job.settled = started.then(
      (result) => { if (isMoved) this.finish(job, result, undefined); },
      (error: unknown) => { failJob(job, error); }
    ).finally(() => { release(); this.movable.delete(job.id); });
    const first = await Promise.race([started, moved]);
    if (first === job) return { job };
    const result = first as SandboxCommandResult;
    if (isLate && result.cancelled === true) return { result: asOutOfTime(result, timeoutMs!, isDocker) };
    // The limit of the call, not the one the sandbox was given in its place; a smaller one of the sandbox's own policy stays.
    return { result: timeoutMs !== undefined && result.timeoutMs === CHAT_WALL_CLOCK_MS ? { ...result, timeoutMs } : result };
  }

  get(jobId: unknown): ShellJob {
    const job = typeof jobId === "string" ? this.jobs.get(jobId) : undefined;
    if (job === undefined) throw new ShellJobError("not_found", `no background job ${typeof jobId === "string" ? jobId : "with that id"} in this run.`);
    return job;
  }

  private summary(job: ShellJob): ShellJobSummary {
    return {
      jobId: job.id,
      state: job.state,
      command: job.name,
      commandLine: redactSecretsInText(job.commandLine),
      ...(job.spawn?.pid !== undefined ? { pid: job.spawn.pid } : {}),
      startedAt: job.startedAt,
      ...(job.exitCode !== undefined && job.state !== "running" ? { exitCode: job.exitCode } : {}),
      ...(acceptsInput(job) ? { acceptsInput: true as const } : {}), ...(job.input?.tty === true ? { tty: true as const } : {})
    };
  }

  /** Makes room for one more job: refuses when `maxRunning` already run, or when every retained job is still running. */
  admit(maxRunning: number): void {
    if (this.closed) throw new ShellJobError("background_unavailable", "this run has ended; it starts no background job.");
    const running = [...this.jobs.values()].filter((job) => job.state === "running").length;
    if (running >= maxRunning) throw new ShellJobError("too_many_jobs", `${running} background jobs are running (limit ${maxRunning}); wait for one or stop it with shell_kill.`);
    this.makeRoom();
  }

  /** Forgets finished jobs until one more fits. */
  private makeRoom(): void {
    if (this.closed) throw new ShellJobError("background_unavailable", "this run has ended; it starts no background job.");
    while (this.jobs.size >= this.maxRetained) {
      const finished = [...this.jobs.values()].find((job) => job.state !== "running");
      if (finished === undefined) throw new ShellJobError("too_many_jobs", `${this.jobs.size} background jobs are kept and none has finished.`);
      this.jobs.delete(finished.id);
      // What the evicted job left behind is still the run's to reap.
      if (finished.orphanGroup !== undefined) this.orphans.push({ group: finished.orphanGroup, name: finished.name, jobId: finished.id });
    }
  }

  /** Starts one job. Admission is checked again here, synchronously, so concurrent starts and a start racing the run's end respect the limits. */
  launch(run: (command: SandboxRunCommand) => Promise<SandboxCommandResult>, spec: SandboxRunCommand, name: string, commandLine: string, wallClockMs: number, runSignal: AbortSignal | undefined, maxRunning: number): ShellJob {
    this.admit(maxRunning);
    const abort = new AbortController();
    const job = newJob(name, commandLine, wallClockMs, abort);
    const signal = this.persistent || runSignal === undefined ? abort.signal : AbortSignal.any([runSignal, abort.signal]);
    const command = observed(job, { ...spec, signal });
    let started: Promise<SandboxCommandResult>;
    try { started = Promise.resolve(run(command)); } catch (error) { started = Promise.reject(error); }
    // Settles exactly once, whatever the sandbox does: a late rejection marks the job failed.
    job.settled = started.then(
      (result) => { this.finish(job, result, runSignal); },
      (error: unknown) => { failJob(job, error); }
    );
    this.jobs.set(job.id, job);
    return job;
  }

  forget(job: ShellJob): void { this.jobs.delete(job.id); }

  private finish(job: ShellJob, result: SandboxCommandResult, runSignal: AbortSignal | undefined): void {
    // A runner that does not stream still returns what it kept.
    if (job.stdout.total === 0 && typeof result.stdout === "string") job.stdout.push(result.stdout);
    if (job.stderr.total === 0 && typeof result.stderr === "string") job.stderr.push(result.stderr);
    const gap = Math.max(0, (result.stdoutTotalBytes ?? 0) - job.stdout.total) + Math.max(0, (result.stderrTotalBytes ?? 0) - job.stderr.total);
    if (gap > 0) job.observerGapBytes = gap;
    job.exitCode = result.exitCode;
    if (result.cancelled === true || job.endedBy === "kill" || job.endedBy === "reap") {
      job.state = "killed";
      job.endedBy ??= runSignal?.aborted === true ? "run" : "kill";
    } else if (result.timedOut) {
      job.state = "timed_out";
      job.timedOut = true;
      job.endedBy = "exit";
    } else {
      job.state = "exited";
      job.endedBy = "exit";
    }
    const pid = job.spawn?.pid;
    if (pid !== undefined) job.orphanGroup = recordGroup(pid);
    if (this.closed) this.settleAfterClose(job);
  }

  /** A job that settled after the run's end stopped waiting: what it left behind is killed at once. */
  private settleAfterClose(job: ShellJob): void {
    if (shouldPreserveContainerServices()) {
      job.orphanGroup = undefined;
      if (![...this.jobs.values()].some((other) => other.state === "running")) liveTables.delete(this);
      return;
    }
    const stopOver = job.orphanGroup === undefined ? undefined : localCommandStopOver(job.orphanGroup.pgid); if (stopOver !== undefined) { void stopOver.then(() => this.settleAfterClose(job)); return; } // it keeps its time to clean up
    if (job.orphanGroup !== undefined) {
      const killed = killRecordedGroup(job.orphanGroup, "SIGKILL");
      job.orphanGroup = undefined;
      if (killed.length > 0) void this.emit("shell.orphan_reaped", { jobId: job.id, command: job.name, state: job.state, pid: killed[0]!, pids: killed });
    }
    if (![...this.jobs.values()].some((other) => other.state === "running")) liveTables.delete(this);
  }

  /** A blocking call's observer: records the process group it started, and keeps it when the call ends with the group alive. */
  observeBlocking(name: string): { observer: (spawn: SandboxSpawn) => void; settled: () => boolean } {
    let pgid: number | undefined;
    return {
      observer: (spawn) => { if (spawn.pid !== undefined) pgid = spawn.pid; },
      settled: () => {
        if (pgid === undefined) return false;
        const group = recordGroup(pgid);
        if (group === undefined) return false;
        if (this.closed) {
          // A command being stopped keeps its time to clean up.
          const stopOver = localCommandStopOver(pgid), end = (): void => { if (!shouldPreserveContainerServices()) killRecordedGroup(group, "SIGKILL"); };
          if (stopOver === undefined) end(); else void stopOver.then(end);
        } else this.orphans.push({ group, name });
        return true;
      }
    };
  }

  /** Stops a job (`shell_kill`) and waits a short while for it to settle. */
  async kill(job: ShellJob): Promise<void> {
    if (job.state !== "running") return;
    job.endedBy ??= "kill";
    job.abort.abort(new Error("Stopped by shell_kill."));
    await settleWithin(job.settled, KILL_SETTLE_MS);
    if (job.orphanGroup !== undefined) await localCommandStopOver(job.orphanGroup.pgid); if (job.orphanGroup !== undefined) { killRecordedGroup(job.orphanGroup, "SIGKILL"); job.orphanGroup = undefined; }
  }

  /**
   * Waits until the job has said something after its first `before` bytes and was quiet for a moment, has ended, or
   * {@link FIRST_WORDS_MS} have passed.
   */
  async firstWords(job: ShellJob, signal: AbortSignal | undefined, before = 0): Promise<void> {
    const until = Date.now() + FIRST_WORDS_MS;
    let seen = before, quietSince = Date.now();
    while (job.state === "running" && signal?.aborted !== true && Date.now() < until) {
      const total = job.stdout.total + job.stderr.total;
      if (total !== seen) { seen = total; quietSince = Date.now(); }
      if (seen > before && Date.now() - quietSince >= FIRST_WORDS_QUIET_MS) return;
      await this.wait(job, 50, signal);
    }
  }

  /** Waits for the job to settle, for `ms` to pass or for `signal` to fire, whichever comes first. */
  async wait(job: ShellJob, ms: number, signal: AbortSignal | undefined): Promise<void> {
    if (job.state !== "running" || ms <= 0 || signal?.aborted === true) return;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => { onAbort = resolve; signal?.addEventListener("abort", onAbort, { once: true }); });
    try { await Promise.race([settleWithin(job.settled, ms), aborted]); }
    finally { if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort); }
  }

  async reap(options: { readonly timeoutMs?: number } = {}): Promise<ShellJobReapReport> {
    this.closed = true;
    if (shouldPreserveContainerServices()) {
      this.orphans.splice(0);
      liveTables.delete(this);
      return { reaped: 0, incomplete: [] };
    }
    const timeoutMs = typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0 ? options.timeoutMs : DEFAULT_REAP_MS;
    const running = [...this.jobs.values()].filter((job) => job.state === "running");
    for (const job of running) { job.endedBy ??= "reap"; job.abort.abort(new Error("The run ended.")); }
    const settled = await settleWithin(Promise.all(running.map((job) => job.settled)), timeoutMs);
    let reaped = 0;
    for (const job of this.jobs.values()) { if (job.orphanGroup !== undefined) await localCommandStopOver(job.orphanGroup.pgid);
      const leftover = job.orphanGroup !== undefined ? killRecordedGroup(job.orphanGroup, "SIGKILL") : [];
      job.orphanGroup = undefined;
      if (job.endedBy !== "reap" && job.endedBy !== "run" && leftover.length === 0) continue;
      reaped += 1;
      await this.emit("shell.orphan_reaped", {
        jobId: job.id, command: job.name, state: job.state,
        ...(leftover.length > 0 ? { pid: leftover[0]!, pids: leftover } : job.spawn?.pid !== undefined ? { pid: job.spawn.pid } : {}),
        ...(job.spawn?.containerId !== undefined ? { containerId: job.spawn.containerId.slice(0, 12) } : {})
      });
    }
    for (const orphan of this.orphans.splice(0)) {
      await localCommandStopOver(orphan.group.pgid);
      const killed = killRecordedGroup(orphan.group, "SIGKILL");
      if (killed.length === 0) continue;
      reaped += 1;
      await this.emit("shell.orphan_reaped", { ...(orphan.jobId !== undefined ? { jobId: orphan.jobId } : {}), command: orphan.name, pid: killed[0]!, pids: killed });
    }
    const incomplete = settled ? [] : running.filter((job) => job.state === "running").map((job) => job.id);
    if (incomplete.length > 0) await this.emit("shell.job.reap_incomplete", { jobs: incomplete, waitedMs: timeoutMs });
    // A job still unsettled keeps the table on the process-exit hook; it leaves when that job settles.
    if (incomplete.length === 0) liveTables.delete(this);
    return { reaped, incomplete };
  }

  /** Process exit: SIGTERM to every running job and every left-behind group, synchronously. */
  terminateAll(): void {
    if (shouldPreserveContainerServices()) return;
    for (const job of this.jobs.values()) {
      if (job.state === "running") {
        job.endedBy ??= "reap";
        job.abort.abort(new Error("The process is exiting."));
        // A running job's leader is alive, so its group id is its own. A Docker job's container goes with the runtime's reap only.
        if (job.spawn?.pid !== undefined && process.platform !== "win32") { try { process.kill(-job.spawn.pid, "SIGTERM"); } catch { /* already gone */ } }
      }
      if (job.orphanGroup !== undefined) killRecordedGroup(job.orphanGroup, "SIGTERM");
    }
    for (const orphan of this.orphans) killRecordedGroup(orphan.group, "SIGTERM");
  }

  private async emit(kind: "shell.orphan_reaped" | "shell.job.reap_incomplete", data: JsonObject): Promise<void> {
    try { await this.options.onEvent?.(kind, data); } catch { /* tracing is best effort; the reap goes on */ }
  }
}

/** A new, empty job table. Hosts can set `persistent` to keep non-interactive jobs across model runs. */
export function createRunShellJobs(options: RunShellJobsOptions = {}): RunShellJobs {
  return new ShellJobTable(options);
}

/**
 * How `sandbox` runs a background job: its {@link SANDBOX_BACKGROUND_RUN} runner, else `run` for a `LocalSandbox` or a
 * `DockerSandbox`. Any other sandbox throws `background_unsupported` with its mode, and nothing runs.
 */
export function backgroundRunnerFor(sandbox: Sandbox): (command: SandboxRunCommand) => Promise<SandboxCommandResult> {
  // The sandbox's own field or its class's method; a value only Object.prototype holds is no runner.
  const hook = typeof sandbox === "object" && sandbox !== null && !Object.hasOwn(Object.prototype, SANDBOX_BACKGROUND_RUN)
    ? (sandbox as { readonly [SANDBOX_BACKGROUND_RUN]?: unknown })[SANDBOX_BACKGROUND_RUN] : undefined;
  if (typeof hook === "function") return (command) => Promise.resolve((hook as (command: SandboxRunCommand) => Promise<SandboxCommandResult>).call(sandbox, command));
  if (sandbox instanceof LocalSandbox || sandbox instanceof DockerSandbox) return (command) => sandbox.run(command);
  const mode = typeof sandbox?.mode === "string" ? sandbox.mode : "unknown";
  throw new ShellJobError("background_unsupported", `the ${mode} sandbox cannot run background jobs; run the command without background.`, mode);
}

function tableOf(context: ToolExecutionContext): ShellJobTable {
  const table = (context as { readonly [RUN_SHELL_JOBS]?: unknown })[RUN_SHELL_JOBS];
  if (!(table instanceof ShellJobTable)) throw new ShellJobError("background_unavailable", "background jobs need a run that keeps a job table (an OmegaRuntime run).");
  return table;
}

/** The program name of a command line (its first word, path stripped), without its arguments; `bash` when the line starts otherwise. */
export function shellCommandName(line: string): string {
  const first = /^\s*([A-Za-z0-9_./+-]+)(?=\s|;|&|\||$)/u.exec(line)?.[1];
  if (first === undefined) return "bash";
  const name = first.split("/").filter(Boolean).at(-1) ?? "";
  return name.length > 0 && name.length <= 64 ? name : "bash";
}

/**
 * The live members of process group `pgid`, each with its start time (Linux `/proc`, field 22 of `stat`). Where `/proc`
 * cannot be read, the group id alone with an unknown start time while the group exists.
 */
function processGroupMembers(pgid: number): Map<number, string> {
  const members = new Map<number, string>();
  if (process.platform === "win32") return members;
  try { process.kill(-pgid, 0); } catch { return members; }
  let entries: string[];
  try { entries = readdirSync("/proc"); } catch { members.set(pgid, "unknown"); return members; }
  for (const entry of entries) {
    if (!/^\d+$/u.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] !== "Z" && Number(fields[2]) === pgid) members.set(Number(entry), fields[19] ?? "unknown");
    } catch { /* the process ended while the list was read */ }
  }
  return members;
}

/** Group `pgid` with its members as they are, or undefined when it has none. */
function recordGroup(pgid: number): GroupRecord | undefined {
  const members = processGroupMembers(pgid);
  return members.size > 0 ? { pgid, members } : undefined;
}

/**
 * Signals a recorded group, only while one of the members recorded with it is still in it under the same start time: a
 * group id can be reused once every member is gone, and a reused one is another program's. The pids it found, or none.
 */
function killRecordedGroup(group: GroupRecord, signal: NodeJS.Signals): number[] {
  const current = processGroupMembers(group.pgid);
  const same = [...current].some(([pid, start]) => group.members.get(pid) === start);
  if (!same) return [];
  try { process.kill(-group.pgid, signal); } catch { return []; }
  return [...current.keys()];
}

function settleWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then(() => true, () => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); })
  ]).finally(() => clearTimeout(timer));
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}

/** What the `shell` tool hands a background start. */
interface BackgroundShellStart {
  readonly command: string;
  readonly cwd: string;
  readonly shellCommand: string;
  readonly bashCommandFlag: string;
  /** Sent first; the input then stays open for `shell_input`. Empty: nothing yet. */
  readonly stdin?: string;
  /** `true` runs the command in a terminal of its own, which also takes input. */
  readonly tty?: unknown;
  /**
   * Whether the host lets a job take input (default no: `stdin` and `tty` are refused). What `shell_input` sends to a shell is a
   * command line that no rule on `shell` calls has seen, so a host turns it on once its rules, hooks and gates read that text too.
   */
  readonly mayTakeInput?: boolean;
  readonly wallClockMs?: unknown;
  readonly maxRunning?: number;
}

/** The `shell` tool's background path: judged as the blocking call is, then started as one job. */
export async function startBackgroundShell(context: ToolExecutionContext, start: BackgroundShellStart): Promise<JsonValue> {
  const table = tableOf(context);
  const wantsInput = start.stdin !== undefined || start.tty === true;
  if (wantsInput && start.mayTakeInput !== true) throw new Error("stdin cannot be combined with background: a background job reads no input.");
  const input = !wantsInput ? undefined : newInput(start.stdin ?? "", start.tty === true);
  const run = input === undefined ? backgroundRunnerFor(context.sandbox) : runnerWithInput(context.sandbox, input);
  let wallClockMs = clampInteger(start.wallClockMs, MIN_WALL_CLOCK_MS, MAX_WALL_CLOCK_MS, table.persistent ? CHAT_WALL_CLOCK_MS : DEFAULT_WALL_CLOCK_MS);
  if (table.persistent && wallClockMs < CHAT_WALL_CLOCK_FROM_MS) wallClockMs = CHAT_WALL_CLOCK_MS;
  if (context.deadlineAtMs !== undefined) {
    const reserve = context.commandTimeoutReserveMs === undefined ? 120_000 : context.commandTimeoutReserveMs;
    if (!Number.isFinite(context.deadlineAtMs) || !Number.isFinite(reserve) || reserve < 0) throw new RangeError("Invalid command deadline or reserve.");
    const remaining = Math.floor(context.deadlineAtMs - Date.now() - reserve);
    if (remaining <= 0) throw new Error("Command not started: deadline reserve exhausted.");
    wallClockMs = Math.min(wallClockMs, remaining);
  }
  const maxRunning = clampInteger(start.maxRunning, 1, 16, DEFAULT_MAX_RUNNING);
  table.admit(maxRunning);
  // A positive timeout only: 0 would mean no limit and bypass the policy's own cap.
  const spec: SandboxRunCommand = {
    command: start.shellCommand, args: [start.bashCommandFlag, start.command], cwd: start.cwd,
    timeoutMs: Math.max(1, wallClockMs), maxOutputBytes: SHELL_JOB_SANDBOX_CAPTURE_BYTES
  };
  context.signal?.throwIfAborted();
  const held = (why: string): string => `Background start refused: the sandbox holds this command for approval (${why}). Run it without background so it can be approved.`;
  await judged(context.sandbox, { ...spec, ...(input === undefined ? {} : { stdin: input.first }) }, held);
  // The words that start are the ones that are judged: in a terminal they stand inside the program that opens it.
  const own = input?.tty === true ? inTerminal(spec) : spec;
  if (own !== spec) await judged(context.sandbox, { ...own, stdin: input!.first }, held);
  if (input !== undefined) input.spec = own;
  const job = table.launch(run, own, shellCommandName(start.command), start.command, wallClockMs, context.signal, maxRunning);
  if (input !== undefined) job.input = input;
  // A refusal the sandbox raises while starting surfaces as this call's error.
  await settleWithin(job.settled, START_SETTLE_MS);
  if (job.state === "failed") {
    table.forget(job);
    throw new Error(job.error ?? "Background start failed.");
  }
  if (input?.tty === true) await terminalOpened(table, job, context.signal);
  if (!table.persistent) return { background: true, jobId: job.id, state: job.state, wallClockMs, ...(acceptsInput(job) ? { acceptsInput: true } : {}) };
  // Whether it came up, and the address a server prints: without this the model asks the person for one more command to see it.
  if (input?.tty !== true) await table.firstWords(job, context.signal);
  const isRunning = job.state === "running";
  return screened({
    background: true, jobId: job.id, state: job.state, wallClockMs,
    ...(!isRunning && job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
    ...(acceptsInput(job) ? { acceptsInput: true } : {}), ...firstRead(job),
    note: isRunning ? `${STAYS_NOTE}${acceptsInput(job) ? ` ${INPUT_NOTE}` : ""}` : "It has ended already, so nothing runs."
  }, context);
}

/** The first words of a job, which the next `shell_output` does not repeat. */
function firstRead(job: ShellJob): { readonly stdout: string; readonly stderr: string } {
  const isMidLine = mayEndMidLine(job);
  // A first line that is longer is left whole to shell_output: cut in two, the half of a key in it would not be known as one.
  const firstOf = (stream: JobStream): { readonly text: string; readonly next: number } => {
    const read = stream.read(0, FIRST_WORDS_CHARS, isMidLine);
    return read.next < stream.total && !read.text.includes("\n") ? { text: "", next: 0 } : read;
  };
  const out = firstOf(job.stdout), err = firstOf(job.stderr);
  job.readCursor.stdout = out.next;
  job.readCursor.stderr = err.next;
  return { stdout: out.text, stderr: err.text };
}

/**
 * The blocking `shell` call. Where the host keeps a persistent table and the sandbox can run a job, a person can move the command
 * to the background while it runs: then `moved` is what the call returns, and nothing the command started is reaped with the run.
 * Everywhere else this is `sandbox.run`. `hasLeft`: the command ended and left something running.
 */
export async function runForegroundShell(context: ToolExecutionContext, command: string, spec: SandboxRunCommand): Promise<{ readonly result: SandboxCommandResult; readonly hasLeft: boolean } | { readonly moved: JsonValue }> {
  const watch = observeBlockingShell(context, command), watched = { ...spec, ...watch.fields };
  const table = (context as { readonly [RUN_SHELL_JOBS]?: unknown })[RUN_SHELL_JOBS], { sandbox } = context;
  const run = table instanceof ShellJobTable && table.persistent ? movableRunnerFor(sandbox) : undefined;
  if (run === undefined) {
    let hasLeft = false;
    const result = await sandbox.run(watched).finally(() => { hasLeft = watch.settled(); });
    return { result, hasLeft };
  }
  let ended: Awaited<ReturnType<ShellJobTable["runMovable"]>>;
  try {
    ended = await (table as ShellJobTable).runMovable(run, watched, shellCommandName(command), command, sandbox instanceof DockerSandbox);
  } catch (error) {
    watch.settled();
    throw error;
  }
  if ("result" in ended) return { result: ended.result, hasLeft: watch.settled() };
  const { job } = ended;
  return { moved: screened({ background: true, movedToBackground: true, jobId: job.id, state: job.state, ...firstRead(job), note: `${MOVED_NOTE} ${STAYS_NOTE}` }, context) };
}

function movableRunnerFor(sandbox: Sandbox): ((command: SandboxRunCommand) => Promise<SandboxCommandResult>) | undefined {
  try { return backgroundRunnerFor(sandbox); } catch { return undefined; }
}

/** Wraps a blocking `shell` run so the run's table learns any process group it leaves behind. */
export function observeBlockingShell(context: ToolExecutionContext, command: string): { readonly fields: Partial<SandboxRunCommand>; /** Whether the command left something running. */ readonly settled: () => boolean } {
  const fields = context as { readonly [RUN_BLOCKING_SHELL_JOBS]?: unknown; readonly [RUN_SHELL_JOBS]?: unknown };
  const table = fields[RUN_BLOCKING_SHELL_JOBS] ?? fields[RUN_SHELL_JOBS];
  if (!(table instanceof ShellJobTable)) return { fields: {}, settled: () => false };
  const watch = table.observeBlocking(shellCommandName(command));
  return { fields: { [SANDBOX_SPAWN_OBSERVER]: watch.observer } as Partial<SandboxRunCommand>, settled: watch.settled };
}

function screened(value: JsonObject, context: ToolExecutionContext): JsonObject {
  return context.redactToolResultSecrets === true ? screenToolResultSecrets(value).value as JsonObject : value;
}

function cursorOf(input: JsonObject, job: ShellJob): { stdout: number; stderr: number } {
  const raw = Object.hasOwn(input, "cursor") ? input.cursor : undefined;
  if (raw === undefined || raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ...job.readCursor };
  const field = (key: "stdout" | "stderr") => {
    const value = Object.hasOwn(raw, key) ? (raw as JsonObject)[key] : undefined;
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : job.readCursor[key];
  };
  return { stdout: field("stdout"), stderr: field("stderr") };
}

/** What a job printed from a cursor on, with its state. The next read without a cursor starts where this one ends. */
function readFrom(job: ShellJob, from: { readonly stdout: number; readonly stderr: number }, maxChars: number): JsonObject {
  const isMidLine = mayEndMidLine(job);
  const out = job.stdout.read(from.stdout, maxChars, isMidLine), err = job.stderr.read(from.stderr, maxChars, isMidLine);
  job.readCursor.stdout = out.next;
  job.readCursor.stderr = err.next;
  const dropped = out.dropped + err.dropped;
  return {
    jobId: job.id, state: job.state,
    ...(job.state !== "running" && job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
    ...(job.timedOut === true ? { timedOut: true } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    stdout: out.text, stderr: err.text,
    cursor: { stdout: out.next, stderr: err.next },
    ...(out.next < job.stdout.total || err.next < job.stderr.total ? { more: true } : {}),
    ...(dropped > 0 ? { droppedBytes: dropped } : {}),
    ...(job.observerGapBytes !== undefined ? { observerGapBytes: job.observerGapBytes } : {})
  };
}

/** Options of {@link createShellJobTools}. */
export interface ShellJobToolOptions {
  /** Most characters of each stream one `shell_output` read returns. */
  readonly maxOutputChars: number;
  /** Adds `shell_input`, for a host whose starts say `mayTakeInput`. Its rules, hooks and gates must read the `text` of that tool as they read a command line. Default: no. */
  readonly mayTakeInput?: boolean;
  /** When `shell_input` needs approval; pass the policy of `shell`, since a shell runs what it is sent. Default: by its risk, which is high. */
  readonly inputApproval?: ToolApprovalPolicy;
}

/** `shell_output` and `shell_kill`, for a toolkit whose `shell` takes `background`, and `shell_input` where the host allows it. */
export function createShellJobTools(options: ShellJobToolOptions): ToolDefinition[] {
  const maxChars = Math.max(1, Math.floor(options.maxOutputChars));
  return [
    defineTool({
      name: "shell_output",
      description:
        "Read a background shell job started with shell background:true. Without jobId, list this run's jobs. With jobId, " +
        "return its state (running, exited, killed, timed_out or failed), exitCode once it ended, and the stdout and stderr " +
        "written since the last read (or since `cursor`), plus the cursor to pass next. waitMs waits for the job to end first.",
      inputSchema: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "The job id shell returned (job_ and 12 hex characters)." },
          cursor: {
            type: "object",
            description: "Byte offsets to read from, as a previous read returned them (default: where the last read stopped).",
            properties: { stdout: { type: "integer", minimum: 0 }, stderr: { type: "integer", minimum: 0 } },
            additionalProperties: false
          },
          waitMs: { type: "integer", minimum: 0, maximum: MAX_WAIT_MS, description: "Wait up to this long for the job to end (0 to 600000, default 0)." }
        },
        additionalProperties: false
      },
      annotations: withBuiltInToolIdentity("shell_output", {
        title: "Shell job output", readOnly: true, risk: "low",
        approval: { mode: "never", reason: "Reading this run's own background job is read-only." }
      }),
      async execute(input, context): Promise<JsonValue> {
        const table = tableOf(context);
        const jobId = Object.hasOwn(input, "jobId") ? input.jobId : undefined;
        if (jobId === undefined) return screened({ jobs: table.list() as unknown as JsonValue }, context);
        const job = table.get(jobId);
        let waitMs = clampInteger(Object.hasOwn(input, "waitMs") ? input.waitMs : undefined, 0, MAX_WAIT_MS, 0);
        if (context.deadlineAtMs !== undefined && Number.isFinite(context.deadlineAtMs)) {
          const reserve = context.commandTimeoutReserveMs === undefined ? 120_000 : context.commandTimeoutReserveMs;
          waitMs = Math.min(waitMs, Math.max(0, Math.floor(context.deadlineAtMs - Date.now() - (Number.isFinite(reserve) && reserve >= 0 ? reserve : 0))));
        }
        await table.wait(job, waitMs, context.signal);
        const from = cursorOf(input, job);
        return screened(readFrom(job, from, maxChars), context);
      }
    }),
    defineTool({
      name: "shell_kill", mutating: true,
      description: "Stop a background shell job of this run (its whole process group, or its container). Returns its final state.",
      inputSchema: {
        type: "object",
        properties: { jobId: { type: "string", description: "The job id shell returned." } },
        required: ["jobId"],
        additionalProperties: false
      },
      annotations: withBuiltInToolIdentity("shell_kill", {
        title: "Stop shell job", destructive: true, risk: "low",
        approval: { mode: "never", reason: "It stops only a background job this run started." }
      }),
      async execute(input, context): Promise<JsonValue> {
        const table = tableOf(context);
        const job = table.get(Object.hasOwn(input, "jobId") ? input.jobId : undefined);
        const wasRunning = job.state === "running";
        await table.kill(job);
        return {
          jobId: job.id, state: job.state,
          ...(job.state !== "running" && job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
          ...(wasRunning ? {} : { alreadyEnded: true })
        };
      }
    }),
    ...(options.mayTakeInput === true ? [shellInputTool(options, maxChars)] : [])
  ];
}

function shellInputTool(options: ShellJobToolOptions, maxChars: number): ToolDefinition {
  return defineTool({
    name: "shell_input", mutating: true,
    description:
      "Send text to a background shell job started with stdin (\"\" when there is nothing to send yet) or tty, and return what it " +
      "printed since the last read. Nothing is added to the text: end a line with \\n. end:true ends the input after it (Ctrl-D in a terminal).",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "The job id shell returned." },
        text: { type: "string", description: `What to send, up to ${MAX_INPUT_CHARS} characters. In a terminal \\u0003 is Ctrl-C.` },
        end: { type: "boolean" }
      },
      required: ["jobId", "text"],
      additionalProperties: false
    },
    annotations: withBuiltInToolIdentity("shell_input", {
      title: "Shell job input", destructive: true, openWorld: true, risk: "high",
      // A shell or a REPL runs what it is sent, so this declares what `shell` declares.
      permissions: [
        { id: "shell.exec", label: "Run a shell command", surface: "terminal", grants: ["execute"], scope: "sandbox", reason: "A running shell executes what it is sent.", risk: "high", duration: "per-call" },
        { id: "shell.network", label: "Reach the network", surface: "network", grants: ["network"], scope: "network", reason: "What is sent may make network requests.", risk: "high", duration: "per-call" },
        { id: "shell.fswrite", label: "Write files", surface: "filesystem", grants: ["write"], scope: "sandbox", reason: "What is sent may create or modify files.", risk: "high", duration: "per-call" }
      ],
      approval: options.inputApproval ?? { mode: "on-risk", reason: "A running shell or REPL executes what it is sent." }
    }),
    async execute(input, context): Promise<JsonValue> {
      const table = tableOf(context);
      const job = table.get(Object.hasOwn(input, "jobId") ? input.jobId : undefined);
      const text = Object.hasOwn(input, "text") ? input.text : undefined;
      if (typeof text !== "string") throw new Error("shell_input needs text, a string.");
      if (text.length > MAX_INPUT_CHARS) throw new Error(`shell_input takes up to ${MAX_INPUT_CHARS} characters at once; this text has ${text.length}. Write it to a file and let the job read that.`);
      const reads = openInput(job);
      if (reads.sentChars + text.length > MAX_JUDGED_INPUT_CHARS) throw new ShellJobError("no_input", `job ${job.id} was sent ${reads.sentChars} characters already, and Omega checks no more than ${MAX_JUDGED_INPUT_CHARS} together. Nothing was sent. Start a new job, or write the text to a file and let the job read that.`);
      // Judged with all that was sent before it: a command that comes in pieces, or by a name set earlier, is seen whole.
      await judged(context.sandbox, { ...reads.spec!, stdin: `${reads.sent}${text}` }, (why) => `Not sent: the sandbox holds this input for approval (${why}). Run it as a shell command so it can be approved.`);
      context.signal?.throwIfAborted();
      const before = job.stdout.total + job.stderr.total;
      const isTaken = await sendInput(job, text, Object.hasOwn(input, "end") && input.end === true);
      await table.firstWords(job, context.signal, before);
      return screened({ ...readFrom(job, job.readCursor, maxChars), ...(isTaken ? {} : { notYetRead: true }) }, context);
    }
  });
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, stay put.
import { endLocalSandboxCommandsNow, localCommandStopOver, noteProcessIsEnding } from "./sandbox-orphan-reap.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { holdUntilProcessEnds } from "./harness-os/sandbox/service-process-groups.js";
import type { RunOutput } from "./types.js";
import sameLocalSandbox from "./sandbox.js";

// The sandbox of a supervised subagent session: one concern. The runtime disposes the local sandbox it built for a run when the
// run ends, and `dispose()` ends what its commands left running. A session outlives a turn that ended well, so it gets a sandbox
// of its own, which enforces exactly what the run's one does (its policy as that one holds it, not the agent's spec) and ends with
// the session, or with this process. A turn that was stopped, failed or met a limit ends the sessions it started, as it ends
// everything else of it. Any other sandbox is used as it is: the caller's own, a wrapped or narrowed one, Docker, a remote one and
// none. A session in one of those ends when it is disposed, and says so.

/** A turn: the outermost run of an agent, a workflow or a society, with everything it runs in turn. */
interface Turn {
  open: boolean;
  /** The sandboxes of the sessions it started that have not ended, each with the run's sandbox it was started in and its stop. */
  readonly sessions: Map<Sandbox, { readonly startedIn: object; readonly stop: () => void }>;
}

const turns = new AsyncLocalStorage<Turn>();
/** The local sandboxes a runtime built itself, for one run each, and the turn of that run. */
const builtForRun = new WeakMap<object, Turn>();
/** The sandboxes disposed because the turn they were built for, or their session, ended with it. */
const endedWithTurn = new WeakSet<object>();
/** The turn a session's own sandbox was made in. */
const madeIn = new WeakMap<object, Turn>();
/** What to call when a session's own sandbox has ended. */
const releases = new WeakMap<object, () => void>();

/** Whether a run goes on that this one is a part of. */
export function insideTurn(): boolean {
  return turns.getStore()?.open === true;
}

/** Runs a turn, or a part of one. A turn that does not end well (it throws, or `endedWell` says so) ends the sessions it started. */
export async function asTurn<Output>(
  run: () => Promise<Output>,
  endedWell: (output: Output) => boolean,
): Promise<Output> {
  if (insideTurn()) return await run();
  const turn: Turn = { open: true, sessions: new Map() };
  let well = false;
  try {
    const output = await turns.run(turn, run);
    well = endedWell(output);
    return output;
  } finally {
    turn.open = false;
    if (!well) await endSessions(turn, [...turn.sessions.keys()]);
  }
}

/** Whether an agent's run ended by itself, not because it was stopped or met a limit. */
export function runEndedWell(
  output: Pick<RunOutput, "stopReason"> | undefined,
  signal: AbortSignal | undefined,
): boolean {
  const reason = output?.stopReason;
  return (
    output !== undefined &&
    signal?.aborted !== true &&
    (reason === undefined || reason === "middleware_end")
  );
}

/** Says that a runtime built `sandbox` from an agent's spec, for one run, and disposes it when that run ends. */
export function noteRunSandbox(sandbox: unknown): void {
  if (typeof sandbox === "object" && sandbox !== null)
    builtForRun.set(sandbox, turns.getStore() ?? { open: true, sessions: new Map() });
}

/** Says that the run `sandbox` was built for has ended, before it is disposed. */
export function noteTurnEnded(sandbox: unknown): void {
  if (typeof sandbox === "object" && sandbox !== null) endedWithTurn.add(sandbox);
}

/** Ends the sessions started in `sandbox`, of a run that did not end well while its turn may go on. */
export async function endSessionsStartedIn(sandbox: object | undefined): Promise<void> {
  const turn = sandbox === undefined ? undefined : builtForRun.get(sandbox);
  if (turn === undefined) return;
  await endSessions(
    turn,
    [...turn.sessions].flatMap(([own, { startedIn }]) => (startedIn === sandbox ? [own] : [])),
  );
}

async function endSessions(turn: Turn, sandboxes: readonly Sandbox[]): Promise<void> {
  await Promise.allSettled(
    sandboxes.map((own) => {
      endedWithTurn.add(own);
      turn.sessions.get(own)?.stop();
      return endSessionSandbox(own);
    }),
  );
}

/** Whether what still ran in `sandbox` was ended with the turn it was built for. */
export function wasEndedWithTurn(sandbox: Sandbox): boolean {
  return endedWithTurn.has(sandbox);
}

/**
 * The sandbox a session that starts in `sandbox` runs in: one of its own, else `sandbox` itself. `stop` stops the session's
 * command, also before it has begun; one that starts after its run has ended is stopped at once.
 */
export function sandboxForSession(sandbox: Sandbox, stop: () => void): Sandbox {
  if (endedWithTurn.has(sandbox)) {
    stop();
    return sandbox;
  }
  const turn = builtForRun.get(sandbox);
  const own = turn === undefined ? undefined : sameLocalSandbox(sandbox);
  if (turn === undefined || own === undefined) return sandbox;
  turn.sessions.set(own, { startedIn: sandbox, stop });
  madeIn.set(own, turn);
  const release = holdUntilProcessEnds(() => endLocalSandboxCommandsNow(own));
  releases.set(own, () => {
    turn.sessions.delete(own);
    release();
  });
  return own;
}

/** Whether the turn that started the session in `sandbox`, one of its own, is over. */
export function outlivesItsTurn(sandbox: Sandbox): boolean {
  return madeIn.get(sandbox)?.open === false;
}

/** Ends a session's own sandbox with everything its command left running; any other sandbox stays as it is. */
export async function endSessionSandbox(sandbox: Sandbox): Promise<void> {
  const release = releases.get(sandbox);
  if (release === undefined) return;
  releases.delete(sandbox);
  try {
    await sandbox.dispose?.();
  } finally {
    release();
  }
}

// Jobs that read input, and what the kinds of jobs share.

/**
 * A sandbox other than a `LocalSandbox` may run jobs that read input: it carries, under this symbol, the function that starts one,
 * called as `LocalSandbox.spawn` is. The process leads a process group of its own, except on Windows.
 */
export const SANDBOX_INTERACTIVE_SPAWN: unique symbol = Symbol.for("omega.sandbox.interactive-spawn");

/** Most characters one `shell_input` sends. */
const MAX_INPUT_CHARS = 65_536;
/** What may wait in this process for a job that does not read. */
const MAX_WAITING_INPUT_BYTES = 1024 * 1024;
/** What was sent is judged again with each text of the model. Beyond this much it types nothing more: a part of it would go unseen. */
const MAX_JUDGED_INPUT_CHARS = 262_144;
const INPUT_TAKEN_MS = 1_000;
/** How long the output pipes of a job may stay open after its program ended, as in the sandbox. */
const PIPE_DRAIN_MS = 250;
const STOP_GRACE_MS = 1_500;
/** After so long without output, a line without an end is a prompt that waits for its answer. */
const PROMPT_QUIET_MS = 250;
const TERMINAL_SIZE = "rows 40 cols 120";

/** The input of a job. `sent` is what the model and the person sent so far. */
interface JobInput {
  readonly first: string;
  readonly tty: boolean;
  spec?: SandboxRunCommand;
  stream?: Writable;
  sent: string;
  /** How long all of it was. */
  sentChars: number;
  isOpen: boolean;
}

function newInput(first: string, tty: boolean): JobInput {
  if (first.length > MAX_INPUT_CHARS) throw new Error(`A background job takes up to ${MAX_INPUT_CHARS} characters of stdin at its start; this has ${first.length}. Write it to a file and let the job read that.`);
  return { first, tty, sent: first, sentChars: first.length, isOpen: true };
}

function newJob(name: string, commandLine: string, wallClockMs: number, abort: AbortController): ShellJob {
  return {
    id: `job_${randomBytes(6).toString("hex")}`, name, commandLine, startedAt: new Date().toISOString(), wallClockMs,
    stdout: new JobStream(), stderr: new JobStream(), abort, readCursor: { stdout: 0, stderr: 0 }, state: "running",
    settled: Promise.resolve(), printedAt: Date.now()
  };
}

/** `spec` with the observers that fill `job`; `spawned` is told too what the sandbox started. */
function observed(job: ShellJob, spec: SandboxRunCommand, spawned?: (spawn: SandboxSpawn) => void): SandboxRunCommand {
  return {
    ...spec,
    onStdoutChunk: (chunk: string) => { job.stdout.push(chunk); job.printedAt = Date.now(); },
    onStderrChunk: (chunk: string) => { job.stderr.push(chunk); job.printedAt = Date.now(); },
    [SANDBOX_SPAWN_OBSERVER]: (spawn: SandboxSpawn) => { job.spawn = { ...job.spawn, ...spawn }; spawned?.(spawn); }
  } as SandboxRunCommand;
}

function failJob(job: ShellJob, error: unknown): void {
  job.state = "failed"; job.error = maskedEventErrorText(error instanceof Error ? error.message : String(error)); job.endedBy ??= "exit";
}

/** Whether a read of `job` may stop in the middle of a line, which is then held back: not at a prompt, which has no end of line. */
function mayEndMidLine(job: ShellJob): boolean {
  return job.state === "running" && !(job.input !== undefined && Date.now() - job.printedAt >= PROMPT_QUIET_MS);
}

/** The result of a command that was stopped when its time was over, as the sandbox itself reports one. */
function asOutOfTime(result: SandboxCommandResult, timeoutMs: number, isDocker: boolean): SandboxCommandResult {
  const { cancelled: _cancelled, ...rest } = result, stderr = result.stderr === "Command cancelled." ? "" : result.stderr;
  return { ...rest, exitCode: isDocker ? 124 : 1, stderr: isDocker ? "Docker command runtime timed out." : stderr, timedOut: true, timeoutMs };
}

async function judged(sandbox: Sandbox, spec: SandboxRunCommand, held: (why: string) => string): Promise<void> {
  if (typeof sandbox.inspectCommand !== "function") return;
  const inspection = await sandbox.inspectCommand(spec);
  if (inspection.refusal !== undefined) throw new Error(inspection.refusal);
  if (inspection.requiresApproval !== undefined) throw new Error(held(inspection.requiresApproval));
}

function acceptsInput(job: ShellJob): boolean {
  return job.state === "running" && job.input?.isOpen === true;
}

function openInput(job: ShellJob): JobInput {
  if (job.input === undefined) throw new ShellJobError("no_input", `job ${job.id} was started without input. Start it again with stdin (\"\" when there is nothing to send yet).`);
  if (job.state !== "running") throw new ShellJobError("no_input", `job ${job.id} has ended (${job.state}).`);
  if (!job.input.isOpen || job.input.stream === undefined) throw new ShellJobError("no_input", `the input of job ${job.id} was ended.`);
  return job.input;
}

/** Sends `text`, then the end of the input. Whether the job's program, or the pipe to it, has taken it within a second. */
async function sendInput(job: ShellJob, text: string, end: boolean): Promise<boolean> {
  const input = openInput(job), stream = input.stream!;
  const waiting = stream.writableLength + Buffer.byteLength(text, "utf8");
  if (waiting > MAX_WAITING_INPUT_BYTES) throw new ShellJobError("no_input", `job ${job.id} does not read its input: ${stream.writableLength} bytes wait already.`);
  // What the person sends beyond that is not kept, and the length still says that there was more.
  if (input.sentChars <= MAX_JUDGED_INPUT_CHARS) input.sent = `${input.sent}${text}`.substring(0, MAX_JUDGED_INPUT_CHARS);
  input.sentChars += text.length;
  // A terminal goes on after Ctrl-D: the program decides what it means. A pipe is closed.
  const last = end && input.tty ? `${text}\u0004` : text;
  const taken = new Promise<void>((resolve) => { if (last === "") resolve(); else stream.write(last, () => { resolve(); }); });
  if (end && !input.tty) { input.isOpen = false; stream.end(); }
  return settleWithin(taken, INPUT_TAKEN_MS);
}

/** The function under this symbol gets the input of a command that a `LocalSandbox` runs, and the input stays open (sandbox.ts). */
const SANDBOX_OPEN_INPUT: unique symbol = Symbol.for("omega.sandbox.open-input");

/** The input of a job is there: what is sent from now on goes to it. */
function takeInput(input: JobInput, stream: Writable): void {
  stream.on("error", () => { input.isOpen = false; }); // it ended, or closed its input
  input.stream = stream;
}

/**
 * Runs a job with an open input as `sandbox.run` runs one without. In a `LocalSandbox` it is `run` itself: what a host puts around that,
 * such as hiding its secrets in the output or asking for a yes to a line, holds for these jobs as for all others.
 */
function runnerWithInput(sandbox: Sandbox, input: JobInput): (command: SandboxRunCommand) => Promise<SandboxCommandResult> {
  const hook = typeof sandbox === "object" && sandbox !== null && !Object.hasOwn(Object.prototype, SANDBOX_INTERACTIVE_SPAWN)
    ? (sandbox as { readonly [SANDBOX_INTERACTIVE_SPAWN]?: unknown })[SANDBOX_INTERACTIVE_SPAWN] : undefined;
  if (typeof hook === "function") return runnerOfSpawn(sandbox, (command) => Promise.resolve((hook as (command: SandboxRunCommand) => Promise<ChildProcess>).call(sandbox, command)), input);
  if (!(sandbox instanceof LocalSandbox) || sandbox.describeConfinement().shell.writeConfinement !== "enforced") {
    const mode = typeof sandbox?.mode === "string" ? sandbox.mode : "unknown";
    const why = sandbox instanceof LocalSandbox ? "the local sandbox starts a job with stdin or tty only where the system confines its shell" : `the ${mode} sandbox gives a background job no stdin and no tty`;
    throw new ShellJobError("background_unsupported", `${why}; start the job without them, or run the command without background and give it all its stdin.`, mode);
  }
  return async (command) => {
    const open = { [SANDBOX_OPEN_INPUT]: (stream: Writable) => { takeInput(input, stream); } };
    try {
      return await sandbox.run({ ...command, ...(input.first === "" ? {} : { stdin: input.first }), ...open } as SandboxRunCommand);
    } finally {
      input.isOpen = false;
    }
  };
}

/** The same for a sandbox of a host's own that starts the process itself: its signal, time limit, observers and stop are those of `run`. */
function runnerOfSpawn(sandbox: Sandbox, spawn: (command: SandboxRunCommand) => Promise<ChildProcess>, input: JobInput): (command: SandboxRunCommand) => Promise<SandboxCommandResult> {
  return async (command) => {
    const { command: program, args = [], cwd, env, signal, timeoutMs = 0, onStdoutChunk, onStderrChunk } = command;
    const child = await spawn({ command: program, args, ...(cwd !== undefined ? { cwd } : {}), ...(env !== undefined ? { env } : {}) });
    const { pid, stdin } = child, leadsGroup = process.platform !== "win32";
    if (pid !== undefined) (command as { readonly [SANDBOX_SPAWN_OBSERVER]?: (spawn: SandboxSpawn) => void })[SANDBOX_SPAWN_OBSERVER]?.({ pid });
    const send = (name: NodeJS.Signals): void => {
      try { if (leadsGroup && pid !== undefined) process.kill(-pid, name); else child.kill(name); } catch { /* it has ended */ }
    };
    let timedOut = false, killer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      if (killer !== undefined) return;
      if (leadsGroup && pid !== undefined) noteLocalSandboxCommandStop(sandbox, pid, program, STOP_GRACE_MS, args);
      send("SIGTERM");
      killer = setTimeout(() => { send("SIGKILL"); }, STOP_GRACE_MS);
    };
    const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; stop(); }, Math.min(timeoutMs, CHAT_WALL_CLOCK_MS)) : undefined;
    signal?.addEventListener("abort", stop, { once: true });
    const readers = ([[child.stdout, onStdoutChunk], [child.stderr, onStderrChunk]] as const).map(([stream, tell]) => {
      const decoder = new StringDecoder("utf8");
      stream?.on("data", (bytes: Buffer) => { void tell?.(decoder.write(bytes)); });
      stream?.on("error", () => undefined);
      return () => { const rest = decoder.end(); if (rest !== "") void tell?.(rest); stream?.destroy(); };
    });
    if (stdin !== null) {
      takeInput(input, stdin);
      if (input.first !== "") stdin.write(input.first);
    }
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
        // What stands in front of the program ends with its input.
        child.once("exit", (exitCode) => { stdin?.end(); setTimeout(() => { resolve(exitCode); }, PIPE_DRAIN_MS); });
        if (signal?.aborted === true) stop();
      });
      const isStopped = signal?.aborted === true && !timedOut;
      return { exitCode: isStopped ? 130 : code ?? 1, stdout: "", stderr: "", timedOut, timeoutMs, ...(isStopped ? { cancelled: true } : {}) };
    } finally {
      input.isOpen = false;
      clearTimeout(timer);
      clearTimeout(killer);
      signal?.removeEventListener("abort", stop);
      for (const over of readers) over();
    }
  };
}

const quotedWord = (word: string): string => `'${word.replaceAll("'", "'\\''")}'`;

/**
 * `spec` in a terminal of its own, opened by the system's `script` program, which Omega needs no native module for. The terminal has
 * a size, gives plain line ends, and is a `dumb` one: what a program draws with escape codes would reach the model as noise.
 */
function inTerminal(spec: SandboxRunCommand): SandboxRunCommand {
  if (process.platform === "win32") throw new ShellJobError("terminal_unavailable", "Windows has no program that opens a terminal for a job; use stdin without tty.");
  const line = `stty ${TERMINAL_SIZE} -onlcr; exec ${[spec.command, ...(spec.args ?? [])].map(quotedWord).join(" ")}`;
  const env = { ...spec.env, TERM: "dumb", SHELL: "/bin/sh" };
  if (process.platform === "linux") return { ...spec, command: "script", args: ["-qfec", line, "/dev/null"], env };
  // The `script` of macOS and BSD refuses a socket as its input, which is what Node gives a child, so a pipe stands in front of it.
  return { ...spec, command: "bash", args: ["-c", `script -q /dev/null /bin/sh -c ${quotedWord(line)} < <(exec cat)`], env };
}

/** A terminal that could not be opened is an error of the start, not a job that ended with the words of `script`. */
async function terminalOpened(table: ShellJobTable, job: ShellJob, signal: AbortSignal | undefined): Promise<void> {
  await table.firstWords(job, signal);
  if (job.state !== "exited" || job.exitCode === 0) return;
  const said = `${job.stdout.read(0, FIRST_WORDS_CHARS).text}${job.stderr.read(0, FIRST_WORDS_CHARS).text}`;
  if (!/pseudo-?terminal|openpty|out of pty|script: (?:command )?not found|execvp\(\) .*script|ENOENT/iu.test(said)) return;
  table.forget(job);
  throw new ShellJobError("terminal_unavailable", `this system or its sandbox opens no terminal for a job (${redactSecretsInText(said.trim())}). Start it with stdin instead of tty.`);
}

// Imported here so the lines above keep their order.
import type { ChildProcess } from "node:child_process";
import type { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { noteLocalSandboxCommandStop } from "./sandbox-orphan-reap.js";
