import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { registerLiveSession } from "./live-sessions.js";

/**
 * The real `omega chat` from this source tree (tsx) beside another open chat in the same git project, on a fresh machine
 * with the offline echo model. A person's chat, in a real pseudo-terminal, says so once. A script's chat behaves as if it
 * were alone: the same exit code and output, and nothing more on stderr.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(here, "../..");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "discovery_pty.py");
const CHAT = [
  process.execPath,
  "--import",
  pathToFileURL(createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx")).href,
  path.join(CLI_ROOT, "src", "index.ts"),
  "chat",
  "--backend",
  "echo",
  "--trust-directory",
  "trusted",
];
const NOTICE = "Another chat is open in this folder. Both can change the same files.";
const HOW_TO_PART = "To give a chat its own copy, start it with omega chat --worktree <name>.";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fresh machine with a git project, and a chat open there when `beside` is set: this test's own process stands for it. */
function machine(beside: boolean): { readonly env: Record<string, string>; readonly work: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-another-chat-"));
  roots.push(root);
  const work = path.join(root, "work");
  for (const dir of ["work", "home", "brain", "tmp"]) mkdirSync(path.join(root, dir));
  const env: Record<string, string> = {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: path.join(root, "home"),
    OMEGA_HOME: path.join(root, "home", ".omega"),
    OMEGA_BRAIN_DIR: path.join(root, "brain"),
    TMPDIR: `${path.join(root, "tmp")}/`,
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_OFFLINE: "1",
    OLLAMA_HOST: "127.0.0.1:9",
    FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
  };
  execFileSync("git", ["init", "-q"], { cwd: work });
  if (beside)
    registerLiveSession({
      sessionId: "other",
      workspace: work,
      surface: "fullscreen",
      env,
      pid: process.pid,
    });
  return { env, work };
}

/** Run a program to its end without blocking the test worker, which would lose its own connection to the runner. */
function run(
  file: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: Record<string, string> },
  input = "",
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], { ...options, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr += text;
    });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** Open the chat in a terminal and return its text, escape sequences, borders and wrapping removed. */
async function open(flags: readonly string[], ready: string): Promise<string> {
  const { env, work } = machine(true);
  const spec = {
    argv: [...CHAT, "--no-onboarding", ...flags],
    cwd: work,
    env,
    cols: 100,
    rows: 30,
    steps: [
      ["wait", ready, 150],
      ["quiet", 2, 30],
    ],
  };
  const { failedWait, raw } = JSON.parse(
    (await run("python3", ["-I", DRIVER, JSON.stringify(spec)], {})).stdout,
  ) as { failedWait: string | null; raw: string };
  const text = Buffer.from(raw, "base64")
    .toString("utf8")
    .replace(
      /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()][0-9A-Za-z]|\u001b[=>78DEHMNOZc]/gu,
      "",
    )
    .replace(/\s+/gu, " ");
  expect(failedWait, text.slice(-2_000)).toBeNull();
  return text;
}

async function script(
  flags: readonly string[],
  beside: boolean,
  input: string,
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  const { env, work } = machine(beside);
  const result = await run(
    CHAT[0]!,
    [...CHAT.slice(1), "--session", "one", ...flags],
    { cwd: work, env },
    input,
  );
  const plain = (text: string): string =>
    text
      .replaceAll(path.dirname(work), "<root>")
      .replace(
        /\d+(?:\.\d+)?(?= ?ms\b)|(?<="(?:durationMs|latencyMs|startedAt|completedAt|createdAt|updatedAt|timestamp)":)[^,}]+/gu,
        "<n>",
      );
  return { status: result.status, stdout: plain(result.stdout), stderr: plain(result.stderr) };
}

describe("omega chat beside another chat in the same project", () => {
  it("the full-screen and the line chat say it once, and --shared hides it", async () => {
    for (const [flags, ready] of [
      [[], "Ask anything"],
      [["--no-tui"], "Write what you want done, for example:"],
    ] as const) {
      const [said, hidden] = await Promise.all([
        open(flags, ready),
        open([...flags, "--shared"], ready),
      ]);
      expect(said.split(NOTICE), flags.join(" ")).toHaveLength(2);
      expect(said.includes(`${NOTICE} ${HOW_TO_PART}`), flags.join(" ")).toBe(flags.length > 0); // the full screen says it in one line
      expect(hidden, flags.join(" ")).not.toContain("Another chat");
    }
  }, 600_000);

  it("a question, --json and piped input run as if they were alone", async () => {
    for (const [flags, input] of [
      [["say hi"], ""],
      [["-p", "say hi"], ""],
      [["--json", "say hi"], ""],
      [[], "say hi\n"],
    ] as const) {
      const [alone, beside] = await Promise.all([
        script(flags, false, input),
        script(flags, true, input),
      ]);
      expect(alone.status, alone.stderr).toBe(0);
      expect({ status: beside.status, stderr: beside.stderr }, flags.join(" ")).toEqual({
        status: 0,
        stderr: alone.stderr,
      });
      expect(beside.stdout, flags.join(" ")).not.toContain("nother");
      if (!flags.includes("--json" as never)) expect(beside.stdout).toBe(alone.stdout);
    }
  }, 600_000);
});
