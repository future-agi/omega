/**
 * How the provider runs the container CLI: one argument vector in, exit code and bounded output out.
 * Tests pass their own {@link CommandRunner} to see every command without a Docker daemon.
 */
import { spawn } from "node:child_process";

import { checkHostEnvName } from "./host-env.js";

/** What one command printed and how it ended. */
export interface CommandResult {
  /** The exit code; `null` when the process was killed. */
  readonly code: number | null;
  /** Everything written to stdout, up to the output cap. */
  readonly stdout: Uint8Array;
  /** stderr as text, up to the output cap. */
  readonly stderr: string;
  /** `true` when the command ran past its deadline and was killed. */
  readonly timedOut: boolean;
}

/** Options for one command. */
export interface CommandOptions {
  /** Bytes written to the command's stdin, which is then closed. */
  readonly input?: Uint8Array;
  /** Kill the command after this many milliseconds. */
  readonly timeoutMs: number;
}

/** Runs one command. The first element of `argv` is the program. */
export type CommandRunner = (argv: readonly string[], options: CommandOptions) => Promise<CommandResult>;

/** The most output kept from one command: a 1280x800 screenshot is about 30 KB, a 4K one under 8 MB. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/**
 * The default runner: `child_process.spawn` with no shell, so no argument is ever interpreted by a
 * shell on the host.
 */
export const spawnCommandRunner: CommandRunner = (argv, options) =>
  new Promise((resolve) => {
    const [program, ...args] = argv;
    if (program === undefined) {
      resolve({ code: null, stdout: new Uint8Array(), stderr: "no program given", timedOut: false });
      return;
    }
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"], shell: false });
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length <= MAX_OUTPUT_BYTES) out.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (err.length < 64 * 1024) err += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout: new Uint8Array(), stderr: error.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: new Uint8Array(Buffer.concat(out)), stderr: err, timedOut });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input === undefined ? undefined : Buffer.from(options.input));
  });

/**
 * One long-running command whose stdout is read as it arrives, for a desktop that pushes frames. The
 * one-shot {@link CommandRunner} buffers a command's whole output, so it cannot carry a stream.
 */
export interface StreamingProcess {
  /** Registers the one reader of stdout; it gets every chunk as it arrives. */
  onStdout(callback: (chunk: Uint8Array) => void): void;
  /** Registers the one reader of the end: the exit code (`null` when killed) and stderr as text. */
  onExit(callback: (code: number | null, stderr: string) => void): void;
  /** Writes to the command's stdin, which stays open until the command ends. Absent on a runner that cannot feed a command. */
  write?(chunk: Uint8Array): void;
  /** Kills the command's host process. Idempotent. */
  kill(): void;
}

/** What a {@link StreamRunner} adds to the host process. */
export interface StreamRunnerOptions {
  /** Variables added to the child's environment, over the host's own. A value given here stays out of the process's arguments. */
  readonly env?: Readonly<Record<string, string>>;
}

/** Starts one long-running command. The first element of `argv` is the program. */
export type StreamRunner = (argv: readonly string[], options?: StreamRunnerOptions) => StreamingProcess;

/** The default stream runner: `child_process.spawn` with no shell. */
export const spawnStreamRunner: StreamRunner = (argv, options) => {
  const [program, ...args] = argv;
  const env = options?.env;
  if (env !== undefined) for (const name of Object.keys(env)) checkHostEnvName(name);
  const child = spawn(program ?? "", args, { stdio: ["pipe", "pipe", "pipe"], shell: false, ...(env === undefined ? {} : { env: { ...process.env, ...env } }) });
  let stdout: ((chunk: Uint8Array) => void) | undefined;
  let exit: ((code: number | null, stderr: string) => void) | undefined;
  let stderr = "";
  let exited = false;
  const finish = (code: number | null, extra = "") => {
    if (exited) return;
    exited = true;
    exit?.(code, stderr + extra);
  };
  child.stdout.on("data", (chunk: Buffer) => stdout?.(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)));
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
  });
  child.on("error", (error) => finish(null, error.message));
  child.on("close", (code) => finish(code));
  child.stdin.on("error", () => undefined);
  return {
    onStdout(callback) { stdout = callback; },
    onExit(callback) {
      exit = callback;
      if (exited) callback(child.exitCode, stderr);
    },
    write(chunk) {
      if (!exited) child.stdin.write(chunk);
    },
    kill() {
      if (!exited) child.kill("SIGKILL");
    }
  };
};
