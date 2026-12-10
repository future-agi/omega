// Test-only: the asynchronous forms of spawnSync and execFileSync. The child gets the same command, arguments,
// cwd and environment, stdin is closed at once as spawnSync closes it, and the result (or the thrown error) carries
// the same fields and values the synchronous call gives. The difference is that this process's event loop keeps
// turning while the child works.
import { spawn, type ChildProcessWithoutNullStreams, type SpawnSyncReturns } from "node:child_process";
import { getSystemErrorMap } from "node:util";

export interface ChildOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly encoding?: BufferEncoding;
  readonly timeout?: number;
  readonly killSignal?: NodeJS.Signals;
  readonly maxBuffer?: number;
}

/** spawnSync's default maxBuffer for stdout and stderr together. */
const DEFAULT_MAX_BUFFER = 1024 * 1024;

/** The error spawnSync reports for a refused start, a timeout or an overfull pipe: `spawnSync <command> <CODE>`. */
function syncError(code: string, command: string, args: readonly string[]): Error {
  let errno: number | undefined;
  for (const [value, [name]] of getSystemErrorMap()) if (name === code) { errno = value; break; }
  return Object.assign(new Error(`spawnSync ${command} ${code}`), {
    errno, code, syscall: `spawnSync ${command}`, path: command, spawnargs: [...args]
  });
}

function run(command: string, args: readonly string[], options: ChildOptions): Promise<SpawnSyncReturns<string | Buffer>> {
  return new Promise((resolve) => {
    const killSignal: NodeJS.Signals = options.killSignal ?? "SIGTERM";
    const maxBuffer: number = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
    const encoding: BufferEncoding | undefined = options.encoding;
    // A process that never started: spawnSync returns its error with no output and pid 0 (it does not throw).
    const notStarted = (error: NodeJS.ErrnoException): void => {
      resolve({ error: syncError(String(error.code), command, args), status: null, signal: null, output: null, pid: 0, stdout: null, stderr: null } as
        unknown as SpawnSyncReturns<string | Buffer>);
    };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, { cwd: options.cwd, env: options.env });
    } catch (error: unknown) {
      if (typeof (error as NodeJS.ErrnoException).errno !== "number") throw error;
      notStarted(error as NodeJS.ErrnoException);
      return;
    }
    const started: ChildProcessWithoutNullStreams = child;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let buffered = 0;
    let failure: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A timeout or an overfull pipe: kill the child with killSignal and stop reading, then wait for it to exit.
    const stop = (code: string): void => {
      if (failure !== undefined) return;
      failure = code;
      started.kill(killSignal);
      started.stdout.destroy();
      started.stderr.destroy();
    };
    const collect = (into: Buffer[]) => (chunk: Buffer): void => {
      into.push(chunk);
      buffered += chunk.length;
      if (maxBuffer > 0 && buffered > maxBuffer) stop("ENOBUFS");
    };
    started.on("error", (error: Error): void => {
      if (started.pid !== undefined) return;
      if (timer !== undefined) clearTimeout(timer);
      started.stdout.destroy();
      started.stderr.destroy();
      notStarted(error as NodeJS.ErrnoException);
    });
    started.stdout.on("data", collect(stdout));
    started.stderr.on("data", collect(stderr));
    started.stdin.on("error", (): void => undefined);
    started.stdin.end();
    if (options.timeout !== undefined && options.timeout > 0) timer = setTimeout((): void => stop("ETIMEDOUT"), options.timeout);
    started.once("close", (status: number | null, signal: NodeJS.Signals | null): void => {
      if (timer !== undefined) clearTimeout(timer);
      const pid: number | undefined = started.pid;
      if (pid === undefined) return;
      const decode = (chunks: Buffer[]): string | Buffer => encoding === undefined ? Buffer.concat(chunks) : Buffer.concat(chunks).toString(encoding);
      const out: string | Buffer = decode(stdout);
      const err: string | Buffer = decode(stderr);
      const fields = { status, signal, output: [null, out, err], pid, stdout: out, stderr: err };
      resolve(failure === undefined ? fields : { error: syncError(failure, command, args), ...fields });
    });
  });
}

/** Asynchronous spawnSync: resolves to the object spawnSync returns (status, signal, output, pid, stdout, stderr, error). */
export function spawnChild(command: string, args: readonly string[], options: ChildOptions & { readonly encoding: BufferEncoding }): Promise<SpawnSyncReturns<string>>;
export function spawnChild(command: string, args: readonly string[], options?: ChildOptions): Promise<SpawnSyncReturns<Buffer>>;
export function spawnChild(command: string, args: readonly string[], options: ChildOptions = {}): Promise<SpawnSyncReturns<string | Buffer>> {
  return run(command, args, options);
}

/**
 * Asynchronous execFileSync: resolves to the child's stdout, or rejects with the error execFileSync throws (a start
 * failure, timeout or overfull pipe, or `Command failed: <file> <args>` and its stderr for a non-zero exit, with the
 * spawnSync fields on it). As execFileSync does, the child's stderr is written to this process's stderr.
 */
export function execFileChild(file: string, args: readonly string[], options: ChildOptions & { readonly encoding: BufferEncoding }): Promise<string>;
export function execFileChild(file: string, args: readonly string[], options?: ChildOptions): Promise<Buffer>;
export async function execFileChild(file: string, args: readonly string[], options: ChildOptions = {}): Promise<string | Buffer> {
  const result: SpawnSyncReturns<string | Buffer> = await run(file, args, options);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error !== undefined) throw Object.assign(result.error, result);
  if (result.status !== 0) {
    const detail: string = result.stderr && result.stderr.length > 0 ? `\n${result.stderr.toString()}` : "";
    throw Object.assign(new Error(`Command failed: ${[file, ...args].join(" ")}${detail}`), result);
  }
  return result.stdout;
}
