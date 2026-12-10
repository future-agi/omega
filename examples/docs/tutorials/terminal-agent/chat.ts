// Test plumbing for the terminal-agent tutorial: run the checkout's built `omega chat --json` the way
// the reader runs `omega chat`, in a clean environment, and type the tutorial's lines into it one at
// a time. After each line the driver asks `/tasks --json` until no background lane is still running,
// so a checkpoint never depends on how fast a lane finishes. It returns the JSON records each line
// produced.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout's built CLI: `omega` in the tutorial means `node packages/cli/dist/index.js`. */
export const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));
/** The script that writes the tutorial's `greet` project. */
export const PROJECT_SCRIPT = fileURLToPath(new URL("./project.sh", import.meta.url));

/** A JSON record `omega chat --json` prints: a turn, or one line keyed by the slash command. */
export type ChatRecord = Record<string, unknown>;

export interface LineOutput {
  readonly line: string;
  readonly records: readonly ChatRecord[];
}

export interface ChatSession {
  /** Records printed before the first line, such as the `resume` record of `--continue`. */
  readonly startup: readonly ChatRecord[];
  readonly lines: readonly LineOutput[];
  readonly exitCode: number | null;
  readonly stderr: string;
}

export interface ChatOptions {
  readonly cwd: string;
  readonly home: string;
  /** Arguments after `chat --json`, such as `["--backend", "echo"]`. */
  readonly args: readonly string[];
  /** Extra environment variables, such as `OMEGA_MODEL_BASE_URL`. */
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** Change a line just before it is typed, given what the earlier lines printed. */
  readonly rewrite?: (line: string, earlier: readonly LineOutput[]) => string;
}

const DROPPED = /^(?:OMEGA_(?!STORE_KEY$)|GOOGLE_APPLICATION_CREDENTIALS$|.*_API_KEY$)/;

/** A new directory under the OS temp directory, with symlinks resolved. */
export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** The environment a fresh user has: no model credentials, no Omega settings but the store key, no update check. */
export function cleanEnv(home: string, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !DROPPED.test(key)) env[key] = value;
  }
  return { ...env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1", ...extra };
}

/** Run `project.sh` in `parent`; it writes `<parent>/greet` and commits it. Returns the project path. */
export function createProject(parent: string, home: string): string {
  const identity = { GIT_AUTHOR_NAME: "Reader", GIT_AUTHOR_EMAIL: "reader@example.com", GIT_COMMITTER_NAME: "Reader", GIT_COMMITTER_EMAIL: "reader@example.com" };
  const run = spawnSync("sh", [PROJECT_SCRIPT, parent], { encoding: "utf8", env: cleanEnv(home, identity) });
  if (run.status !== 0) throw new Error(`project.sh failed: ${run.stderr}`);
  return join(parent, "greet");
}

const running = (record: ChatRecord): boolean =>
  Array.isArray(record.tasks) && (record.tasks as { status?: string }[]).some((task) => task.status === "running" || task.status === "queued");

/** Type `lines` into one `omega chat --json` process, in order, and collect each line's records. */
export async function runChat(lines: readonly string[], options: ChatOptions): Promise<ChatSession> {
  const child = spawn(process.execPath, [CLI, "chat", "--json", ...options.args], {
    cwd: options.cwd,
    env: cleanEnv(options.home, options.env),
    stdio: ["pipe", "pipe", "pipe"]
  });
  const records: ChatRecord[] = [];
  const waiters: (() => void)[] = [];
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const text = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (text.startsWith("{")) records.push(JSON.parse(text) as ChatRecord);
      newline = buffer.indexOf("\n");
    }
    for (const wake of waiters.splice(0)) wake();
  });
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  const deadline = Date.now() + (options.timeoutMs ?? 90_000);

  // Wait until `count` records have arrived, or fail at the deadline.
  const until = async (count: number): Promise<void> => {
    while (records.length < count) {
      // A chat that cannot start answers every command with a setup record; fail now, not at the deadline.
      const refused = records.find((record) => "setupRequired" in record || "startupBlockedCommand" in record);
      if (refused !== undefined) {
        const info = (refused.setupRequired ?? refused.startupBlockedCommand) as { cause?: string; reason?: string; detail?: string };
        throw new Error(`omega chat refused to start (${info.cause ?? info.reason ?? "setup required"}): ${(info.detail ?? "").slice(0, 400)}`);
      }
      if (Date.now() > deadline) throw new Error(`omega chat timed out; stderr:\n${stderr}`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 250);
      });
    }
  };
  // Send a command-only slash command and take its one record out of the stream. The chat prints it
  // after everything the line before it printed.
  const ask = async (command: string, key: string): Promise<ChatRecord> => {
    let seen = records.length;
    child.stdin.write(`${command}\n`);
    for (;;) {
      await until(seen + 1);
      const index = records.findIndex((record, i) => i >= seen && key in record);
      if (index >= 0) return records.splice(index, 1)[0]!;
      seen = records.length;
    }
  };
  // The line is finished when `/status` answers (the tutorial never types `/status`), and settled
  // when `/tasks` shows no lane still running.
  const settle = async (): Promise<void> => {
    await ask("/status --json", "status");
    while (running(await ask("/tasks --json", "tasks"))) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  };

  try {
    await settle();
    const startup = records.splice(0);
    const outputs: LineOutput[] = [];
    for (const planned of lines) {
      const line = options.rewrite?.(planned, outputs) ?? planned;
      child.stdin.write(`${line}\n`);
      await settle();
      outputs.push({ line, records: records.splice(0) });
    }
    child.stdin.end();
    const exitCode = await exited;
    return { startup, lines: outputs, exitCode, stderr };
  } catch (error) {
    // A chat that refused to start keeps waiting for input; stop it so nothing outlives the driver.
    child.kill();
    throw error;
  }
}

/** One echo turn in a new greet project, as a smoke test of the driver. */
export async function main() {
  const home = tempDir("omega-terminal-agent-home-");
  const parent = tempDir("omega-terminal-agent-");
  try {
    return await runChat(["hello"], { cwd: createProject(parent, home), home, args: ["--backend", "echo"] });
  } finally {
    for (const dir of [parent, home]) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
