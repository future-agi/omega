// Plumbing for the terminal agent pages (chat/*): run the checkout's built `omega` CLI the way a new
// user would, in a fresh home directory and a fresh project, with no model credential and no update
// check. `ChatSession` drives `omega chat --json` one line at a time: it writes a line to stdin and
// reads the JSON records the chat prints for it, so a test can look at one command's receipt before it
// sends the next. The pages never show this file; they show the session files and commands it runs.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The repository root, and the checkout's built CLI (`omega` on these pages). */
export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const CLI = join(REPO, "packages/cli/dist/index.js");

/**
 * Variables that could reach a real model or a real account, or point the run at the caller's own skill folders
 * (CLAUDE_CONFIG_DIR); not passed to a keyless run.
 */
const DROPPED = /^(?:OMEGA_(?!STORE_KEY$)|GOOGLE_APPLICATION_CREDENTIALS$|CLAUDE_CONFIG_DIR$|.*_API_KEY$|.*_API_TOKEN$|.*_ACCESS_TOKEN$)/;

/** A JSON record the chat printed: one line of `omega chat --json` output. */
export type ChatRecord = Record<string, unknown>;

/** A throwaway HOME and project directory. */
export interface Workspace {
  readonly home: string;
  readonly project: string;
  readonly root: string;
  cleanup(): void;
}

/**
 * A new home directory and project directory under one temporary root. With `git`, the project is a
 * git repository with one commit holding `files` (coder lanes need a repository for their worktrees).
 */
export function makeWorkspace(options: { git?: boolean; files?: Record<string, string> } = {}): Workspace {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-chat-")));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  for (const [path, text] of Object.entries(options.files ?? {})) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  if (options.git) {
    const git = (...args: string[]) => {
      const run = spawnSync("git", ["-c", "user.name=Docs", "-c", "user.email=docs@example.com", ...args], {
        cwd: project,
        encoding: "utf8"
      });
      if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
    };
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "initial commit");
  }
  return { home, project, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** The environment a keyless run sees: the caller's minus credentials and OMEGA_* settings (the store key stays). */
export function keylessEnv(ws: Workspace, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !DROPPED.test(key)) env[key] = value;
  }
  return {
    ...env,
    HOME: ws.home,
    TMPDIR: join(ws.home, "tmp"),
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    TERM: "dumb",
    ...extra
  };
}

/**
 * For a live run only: the caller's environment, with its model key, minus the variables that would
 * move the run out of its throwaway home (so the run reads the workspace's config, not yours).
 */
export function liveEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !["HOME", "USERPROFILE", "TMPDIR", "OMEGA_HOME"].includes(key)) env[key] = value;
  }
  return env;
}

/** Run a non-chat `omega` command (`omega mcp add …`, `omega plugins add …`) in the project. */
export function omega(ws: Workspace, args: readonly string[], extra: Record<string, string> = {}) {
  mkdirSync(join(ws.home, "tmp"), { recursive: true });
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: ws.project,
    env: keylessEnv(ws, extra),
    encoding: "utf8",
    timeout: 60_000
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/**
 * Pipe `input` into `omega chat <args> --json` and return the records it printed, housekeeping
 * notices left out: what `omega chat --backend echo --json < file.session` prints.
 */
export function pipeChat(ws: Workspace, args: readonly string[], input: string, extra: Record<string, string> = {}) {
  mkdirSync(join(ws.home, "tmp"), { recursive: true });
  const run = spawnSync(process.execPath, [CLI, "chat", ...args, "--json"], {
    cwd: ws.project,
    env: keylessEnv(ws, extra),
    input,
    encoding: "utf8",
    timeout: 120_000
  });
  const all = run.stdout
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ChatRecord);
  const records = all.filter((record) => !isNotice(record));
  return { status: run.status, stderr: run.stderr, records, notices: all.filter(isNotice) };
}

/**
 * Records the chat prints on its own, at startup or between commands; they answer no command. The
 * config warnings come first when a project config asks for less safety than the user config allows.
 */
export function isNotice(record: ChatRecord): boolean {
  return (
    "worktreeSweep" in record ||
    "configWarnings" in record ||
    record["protocol"] === "omega-chat-startup-notice/v1"
  );
}

/** One `omega chat --json` process, driven a line at a time. */
export class ChatSession {
  readonly notices: ChatRecord[] = [];
  readonly transcript: { line: string; records: ChatRecord[] }[] = [];
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly queue: ChatRecord[] = [];
  private waiter: (() => void) | undefined;
  private buffer = "";
  private stderr = "";
  private exited = false;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line.length === 0) continue;
        const record = JSON.parse(line) as ChatRecord;
        if (isNotice(record)) this.notices.push(record);
        else this.queue.push(record);
        this.waiter?.();
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
    child.on("exit", () => {
      this.exited = true;
      this.waiter?.();
    });
  }

  /** Start `omega chat --json <args>` in the project, with the keyless environment plus `extra`. */
  static start(ws: Workspace, args: readonly string[] = ["--backend", "echo"], extra: Record<string, string> = {}) {
    mkdirSync(join(ws.home, "tmp"), { recursive: true });
    const child = spawn(process.execPath, [CLI, "chat", ...args, "--json"], {
      cwd: ws.project,
      env: keylessEnv(ws, extra),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true
    });
    return new ChatSession(child);
  }

  /**
   * Send one line and collect the records it prints, up to and including the first one `until`
   * accepts (by default, the first record).
   */
  async send(line: string, until: (record: ChatRecord) => boolean = () => true, timeoutMs = 60_000) {
    this.child.stdin.write(`${line}\n`);
    return this.collect(line, until, timeoutMs);
  }

  /**
   * Read the records answering `line`, up to and including the first one `until` accepts. A line gets 60 s,
   * or OMEGA_DOCS_LIVE_CHAT_TIMEOUT_MS (a small local model on a busy machine can take minutes to plan).
   */
  private async collect(line: string, until: (record: ChatRecord) => boolean, timeoutMs = Number(process.env.OMEGA_DOCS_LIVE_CHAT_TIMEOUT_MS) || 60_000) {
    const records: ChatRecord[] = [];
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const record = this.queue.shift();
      if (record !== undefined) {
        records.push(record);
        if (until(record)) break;
        continue;
      }
      if (this.exited) throw new Error(`omega chat exited while answering ${line}\n${this.stderr}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`no answer to ${line} within ${timeoutMs} ms\n${this.stderr}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiter = () => {
          clearTimeout(timer);
          this.waiter = undefined;
          resolve();
        };
      });
    }
    this.transcript.push({ line, records });
    return records;
  }

  /**
   * Write every line to stdin at once, as a shell pipe does, then collect each line's records in
   * order. A line the model answers (text, or `/merge-task`) ends at its turn record.
   */
  async pipe(lines: readonly string[]) {
    this.child.stdin.write(lines.map((line) => `${line}\n`).join(""));
    const out: { line: string; records: ChatRecord[] }[] = [];
    for (const line of lines) {
      const answeredByModel = !line.startsWith("/") || line.startsWith("/merge-task");
      out.push({ line, records: await this.collect(line, answeredByModel ? (record) => "turn" in record : () => true) });
    }
    return out;
  }

  /** Send a slash command and return the one record it prints. */
  async command(line: string) {
    const [record] = await this.send(line);
    return record!;
  }

  /** Send a line the model answers, and return the turn record (`/merge-task` prints one first). */
  async turn(line: string) {
    const records = await this.send(line, (record) => "turn" in record);
    return records[records.length - 1]!;
  }

  /**
   * End the session. EOF ends a chat with no MCP server; a chat with a connected stdio MCP server
   * stays up, so after a short wait the whole process group (the chat and its servers) is stopped.
   */
  async close() {
    this.child.stdin.end();
    const exited = new Promise<void>((resolve) => {
      if (this.exited) resolve();
      else this.child.once("exit", () => resolve());
    });
    const timeout = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 3_000).unref());
    if ((await Promise.race([exited, timeout])) === "timeout") {
      try {
        process.kill(-this.child.pid!, "SIGTERM");
      } catch {
        // The group is already gone.
      }
      await exited;
    }
  }
}

/** A value at a dotted path of a record, for assertions (`at(record, "taskTree.result.phase")`). */
export function at(record: unknown, path: string): unknown {
  let value: unknown = record;
  for (const key of path.split(".")) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export async function main() {
  const ws = makeWorkspace();
  const chat = ChatSession.start(ws);
  try {
    return await chat.turn("hello there");
  } finally {
    await chat.close();
    ws.cleanup();
  }
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main()));
