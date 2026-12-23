// Running the docker CLI: one concern. Arguments go as an argv array (no shell), extra variables are
// added to the docker process's own environment (so `docker run -e NAME` passes a secret's value without it
// ever appearing in an argument list), and output is captured with a cap. DOCKER_CONTEXT and DOCKER_HOST are
// inherited, so the caller's Docker (Colima's, for example) is the one used.

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface DockerResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface DockerCallOptions {
  /** Added to the docker process's environment (never to its arguments). */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** Written to stdin and closed; never included in diagnostics. */
  readonly input?: string;
  readonly signal?: AbortSignal;
  /** Told each line docker prints while it runs (a build's progress). */
  readonly onLine?: (line: string) => void;
  /** Stream-aware lines, including empty lines and final unterminated remainders. */
  readonly onStreamLine?: (stream: "stdout" | "stderr", line: string) => void;
}

export type DockerRunner = (args: readonly string[], options?: DockerCallOptions) => Promise<DockerResult>;

export class DockerError extends Error {
  constructor(message: string, readonly result?: DockerResult) {
    super(message);
    this.name = "DockerError";
  }
}

const OUTPUT_CAP = 1024 * 1024;
/** After an abort's SIGTERM, how long a docker child may take to exit before it is sent SIGKILL. */
const ABORT_KILL_MS = 2_000;

export function spawnDocker(binary: string = process.env.OMEGA_DOCKER_BIN ?? "docker"): DockerRunner {
  return (args, options = {}) => new Promise((resolve, reject) => {
    const input = Object.hasOwn(options, "input") ? options.input : undefined;
    const child = spawn(binary, [...args], { env: { ...process.env, ...(options.env ?? {}) }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let pending = "";
    const line = (chunk: string) => {
      if (options.onLine === undefined) return;
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const item of lines) if (item.trim() !== "") options.onLine(item);
    };
    const onStreamLine = Object.hasOwn(options, "onStreamLine") ? options.onStreamLine : undefined;
    const streamPending = { stdout: "", stderr: "" };
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const streamLine = (stream: "stdout" | "stderr", text: string, last = false) => {
      if (onStreamLine === undefined) return;
      streamPending[stream] += text;
      const lines = streamPending[stream].split("\n");
      streamPending[stream] = lines.pop() ?? "";
      for (const item of lines) onStreamLine(stream, item);
      if (last && streamPending[stream] !== "") { onStreamLine(stream, streamPending[stream]); streamPending[stream] = ""; }
    };
    child.stdout!.on("data", (chunk: Buffer) => { const text = decoders.stdout.write(chunk); stdout = (stdout + text).slice(-OUTPUT_CAP); line(text); streamLine("stdout", text); });
    child.stderr!.on("data", (chunk: Buffer) => { const text = decoders.stderr.write(chunk); stderr = (stderr + text).slice(-OUTPUT_CAP); line(text); streamLine("stderr", text); });
    const timer = options.timeoutMs === undefined ? undefined : setTimeout(() => child.kill("SIGKILL"), options.timeoutMs);
    const abortSignal = Object.hasOwn(options, "signal") ? options.signal : undefined;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    const abort = () => {
      if (timer !== undefined) clearTimeout(timer);
      abortSignal?.removeEventListener("abort", abort);
      child.kill("SIGTERM");
      // A child that ignores SIGTERM is force-killed after a bound; a close in time cancels it.
      forceKill = setTimeout(() => child.kill("SIGKILL"), ABORT_KILL_MS);
      forceKill.unref?.();
      reject(new DockerError("Docker command aborted."));
    };
    child.on("error", (error) => {
      if (timer !== undefined) clearTimeout(timer);
      if (forceKill !== undefined) clearTimeout(forceKill);
      abortSignal?.removeEventListener("abort", abort);
      reject(new DockerError(`Could not run ${binary}: ${error.message}. Is Docker installed and running?`));
    });
    child.on("close", (code, signal) => {
      if (timer !== undefined) clearTimeout(timer);
      if (forceKill !== undefined) clearTimeout(forceKill);
      abortSignal?.removeEventListener("abort", abort);
      // What a stream that ended inside a character left over.
      const rest = { stdout: decoders.stdout.end(), stderr: decoders.stderr.end() };
      stdout += rest.stdout; stderr += rest.stderr;
      streamLine("stdout", rest.stdout, true); streamLine("stderr", rest.stderr, true);
      resolve({ code: code ?? (signal === null ? 1 : 128), stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin?.on("error", () => {
        if (timer !== undefined) clearTimeout(timer);
        abortSignal?.removeEventListener("abort", abort);
        child.kill("SIGKILL");
        reject(new DockerError("Could not write Docker input."));
      });
      child.stdin?.end(input);
    }
    if (abortSignal?.aborted) abort();
    else abortSignal?.addEventListener("abort", abort, { once: true });
  });
}

/** Runs docker and returns its stdout, or throws with what it printed when it fails. */
export async function dockerOk(docker: DockerRunner, args: readonly string[], options?: DockerCallOptions): Promise<string> {
  const result = await docker(args, options);
  if (result.code !== 0) {
    const said = (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-12).join("\n");
    throw new DockerError(`docker ${args.slice(0, 2).join(" ")} failed (exit ${result.code}): ${said}`, result);
  }
  return result.stdout;
}
