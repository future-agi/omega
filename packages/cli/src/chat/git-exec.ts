import { gitWith, spawn, spawnSync } from "../own-programs.js";
import path from "node:path";
import { createGitGuard, NO_HOOKS } from "./git-programs.js";
import { routeWslProcess } from "@omega/core";

/**
 * Run `git` OFF the event loop, with a hard deadline.
 *
 * The chat surfaces used `execFileSync("git", …)` for background-lane worktrees and `/review`
 * diffs. In the TUI that call runs on the same thread that renders Ink and reads keys, so a full
 * checkout, a large diff, a held `index.lock` or a slow post-checkout hook froze the screen and
 * dropped keystrokes — with no timeout at all on the worktree path.
 *
 * `execGit` spawns git asynchronously in its own process group. On the deadline the WHOLE group is
 * killed (a hook's children included) and the promise rejects at once, without waiting for pipes a
 * surviving grandchild could hold open. It rejects like `execFileSync` throws, so a caller's
 * fail-soft `try/catch` keeps its shape.
 */

export interface GitExecOptions {
  readonly cwd: string;
  /** Hard deadline for the whole command. */
  readonly timeoutMs: number;
  /** Stdout beyond this many bytes is an error, as with `execFileSync`'s `maxBuffer`. */
  readonly maxBufferBytes?: number;
  /** Extra environment for this git call only, such as `GIT_INDEX_FILE` for a scratch index. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** How stdout is decoded. `latin1` keeps every byte. Default `utf8`. */
  readonly encoding?: "utf8" | "latin1";
  /** Text for the command's standard input. */
  readonly input?: string;
  /** Runs the project's own hooks, for a call the person asked for. */
  readonly projectHooks?: boolean;
  /**
   * Holds what was read of the project's settings, so that each call does not read them again. One for a few calls
   * right after each other, while no program of the project or the model runs that could change them. The calls use
   * the same index, or a copy of it.
   */
  readonly readings?: Map<string, Promise<unknown>>;
  /** Counts `timeoutMs` from git's last output, not from the start: for a call that prints a line for each file. */
  readonly idleTimeout?: boolean;
  /** Exit codes that still return stdout, such as `git diff --no-index` returning 1 for differences. */
  readonly allowedExitCodes?: readonly number[];
  /** Ends git at once, and its group with it. */
  readonly signal?: AbortSignal;
}

export class GitExecError extends Error {
  constructor(
    message: string,
    readonly timedOut: boolean,
    readonly exitCode: number | undefined,
    readonly stderr: string
  ) {
    super(message);
    this.name = "GitExecError";
  }
}

const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const STDERR_CAP_BYTES = 16 * 1024;

const guard = createGitGuard((args, options) => spawnGit(args, options));

/** Runs git as described above. It starts no program that only the project names: see `git-programs.ts`. */
export async function execGit(args: readonly string[], options: GitExecOptions): Promise<string> {
  await gitLookEnds(args, options.cwd, options.signal); const safe = await guard(args, options);
  return spawnGit(safe.args, { ...options, env: safe.env }, args);
}

/** `named` is the call as the caller wrote it, for messages. */
function spawnGit(args: readonly string[], options: GitExecOptions, named = args): Promise<string> {
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    // Windows cannot give a Linux process a `\\wsl$` cwd. Route Git through the matching
    // distribution and translate path arguments at the process boundary instead.
    const env = { ...process.env, ...options.env, GIT_TERMINAL_PROMPT: "0" };
    // To the git inside WSL a Windows path is a folder of the project.
    const routed = routeWslProcess("git", args.map((arg) => (arg === NO_HOOKS ? "core.hooksPath=/dev/null" : arg)), options.cwd, env);
    const child = spawn(routed?.command ?? "git", routed === undefined ? [...args] : [...routed.args], {
      cwd: routed?.cwd ?? options.cwd,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached,
      // Never stop to ask for credentials: nobody can answer a prompt from here.
      env: routed?.env ?? env
    });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;
    const label = `git ${named.join(" ")}`;

    const killGroup = (): void => {
      try {
        if (detached && child.pid !== undefined) {
          process.kill(-child.pid, "SIGKILL");
          return;
        }
        // On Windows the `git` on PATH only starts the real git, which goes on without it.
        const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
        if (child.pid !== undefined) spawnSync(taskkill, ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 2_000 });
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    };
    const settle = (error: GitExecError | Error | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve(Buffer.concat(stdout).toString(options.encoding ?? "utf8"));
    };
    const timer = setTimeout(() => {
      killGroup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      settle(new GitExecError(`timed out after ${Math.max(1, Math.round(options.timeoutMs / 1000))}s — ${label}`, true, undefined, stderr));
    }, options.timeoutMs);

    const stop = (): void => {
      killGroup();
      settle(new GitExecError(`stopped — ${label}`, false, undefined, stderr));
    };
    options.signal?.addEventListener("abort", stop);
    if (options.signal?.aborted === true) stop();

    // Git may end before it has read all of it.
    child.stdin?.on("error", () => undefined).end(options.input);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (options.idleTimeout === true) timer.refresh();
      if (stdoutBytes > maxBufferBytes) {
        killGroup();
        settle(new GitExecError(`output exceeded ${maxBufferBytes} bytes — ${label}`, false, undefined, stderr));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < STDERR_CAP_BYTES) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => settle(error));
    child.on("close", (code, signal) => {
      if (code === 0 || (code !== null && options.allowedExitCodes?.includes(code) === true)) {
        settle(undefined);
        return;
      }
      // The cause leads, so a caller that truncates the message still shows it.
      const detail = stderr.trim().split("\n")[0] ?? "";
      settle(new GitExecError(
        `${detail.length > 0 ? detail : `exited ${code ?? signal ?? "unknown"}`} — ${label}`,
        false,
        code ?? undefined,
        stderr
      ));
    });
  });
}

/** Git processes that may run at the same time where one is needed for each file. */
const GIT_PROCESSES_AT_ONCE = 8;

/**
 * `run`, which starts one git process, for every item: a few at a time, however many items there are. The results are in
 * the order of the items. After a result that `stop` accepts nothing more is started, and the later results are missing.
 */
export async function eachWithGit<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
  stop: (result: R) => boolean = () => false
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let stopped = false;
  const lane = async (): Promise<void> => {
    while (!stopped && next < items.length) {
      const index = next++;
      const result = await run(items[index]!);
      results[index] = result;
      if (stop(result)) stopped = true;
    }
  };
  await Promise.all(Array.from({ length: GIT_PROCESSES_AT_ONCE }, lane));
  return results;
}

/** Longer than the look through the largest projects takes (100,000 folders: 6 s). */
const GIT_LOOK_TIMEOUT_MS = 60_000;
/**
 * On Windows git of Omega may not run, in a folder that nobody trusts yet, before a look through the project has shown that it stays
 * on this computer. The look goes on beside the chat, so whoever needs git waits here for its end instead of doing without git.
 */
export async function gitLookEnds(args: readonly string[], cwd: string, signal?: AbortSignal): Promise<void> {
  const end = performance.now() + GIT_LOOK_TIMEOUT_MS;
  while (gitWith(args, cwd) === "looking" && signal?.aborted !== true && performance.now() < end)
    await new Promise((resolve) => setTimeout(resolve, 25));
}
