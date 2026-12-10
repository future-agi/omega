// Test plumbing for the terminal agent pages (chat/index, setup-and-login, sessions-and-context,
// approvals-and-safety): run the checkout's built `omega` CLI the way a new user would, in a fresh
// home directory and project, with no model credential, no update check and no catalog refresh.
// Spawns are asynchronous, so a scripted model endpoint served by the same process can answer.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout's built CLI: `omega` on these pages means `node packages/cli/dist/index.js`. */
export const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));

/** The repository root, where the docs runner and `output-of` markers run from. */
export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));

const DROPPED = /^(?:OMEGA_(?!STORE_KEY$)|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_CLOUD_|.*_API_KEY$|.*_API_TOKEN$)/;

export interface Sandbox {
  /** The project directory: the chat's working directory and workspace. */
  readonly project: string;
  /** The home directory the CLI sees (its `~/.omega`). */
  readonly home: string;
  dispose(): void;
}

/** A fresh home and project. `git` makes the project a repository with one commit. */
export function sandbox(options: { git?: boolean; files?: Record<string, string> } = {}): Sandbox {
  // The real path: the CLI prints resolved paths (macOS temp directories sit under a /private link).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-chat-")));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project);
  mkdirSync(home);
  for (const [path, text] of Object.entries(options.files ?? {})) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  if (options.git === true) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("-c", "user.email=docs@example.com", "-c", "user.name=Docs", "commit", "-q", "--allow-empty", "-m", "init");
  }
  const dispose = () => {
    if (options.git === true) removeWorktrees(project);
    rmSync(root, { recursive: true, force: true });
  };
  return { project, home, dispose };
}

/** Remove the git worktrees a session's coder lanes added (they live under the temp directory). */
function removeWorktrees(project: string): void {
  try {
    const list = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: project, encoding: "utf8" });
    const paths = list.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9));
    for (const path of paths.slice(1)) {
      execFileSync("git", ["worktree", "remove", "--force", path], { cwd: project, stdio: "ignore" });
    }
  } catch {
    // not a repository any more, or nothing to remove
  }
}

/** The environment a new user has: no model keys, no Omega settings but the test's store key, HOME at `home`. */
export function cleanEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !DROPPED.test(key)) env[key] = value;
  }
  delete env.NODE_TEST_CONTEXT;
  return {
    ...env,
    HOME: home,
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_OFFLINE: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    ...extra
  };
}

export interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `omega <args>` in `cwd`, with `input` on stdin, and wait for it to exit (killed after `timeoutMs`, 90 s by default). */
export function omega(
  args: readonly string[],
  { cwd, env, input = "", timeoutMs = 90_000 }: { cwd: string; env: Record<string, string>; input?: string; timeoutMs?: number }
): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

/** Each stdout line of `omega chat --json`, parsed. */
export function records(stdout: string): Record<string, any>[] {
  return stdout
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, any>);
}

/** The first record that has `key` at its top level. */
export function recordOf(all: readonly Record<string, any>[], key: string): Record<string, any> | undefined {
  return all.find((record) => Object.hasOwn(record, key));
}

/** The turn records, in order. */
export function turns(all: readonly Record<string, any>[]): Record<string, any>[] {
  return all.filter((record) => typeof record.turn === "number");
}

/** Replace the random and machine-specific parts of CLI output. */
export function mask(text: string, box?: Sandbox): string {
  let out = text;
  if (box !== undefined) {
    out = out.split(box.project).join("/path/to/project").split(box.home).join("~");
  }
  return out
    .replace(/chat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "chat-<id>")
    .replace(/\brun_[\w-]{36}\b/g, "run_<id>")
    .replace(/\btrace_[\w-]{36}\b/g, "trace_<id>")
    .replace(/durable_run_[\w-]{36}/g, "durable_run_<id>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<time>")
    .replace(/[ \t]+$/gm, "");
}
