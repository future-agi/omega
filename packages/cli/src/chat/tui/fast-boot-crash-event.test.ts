// The full-screen chat, started in a real terminal and ended by a fault: which events are in the local queue file
// afterwards? Nothing is sent: the only address is a closed port of this machine.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);

// The child runs this checkout's source, as golive-g3-pty.test.ts does.
const loader = `
import fs from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from ${JSON.stringify(pathToFileURL(require.resolve("typescript")).href)};
export async function resolve(specifier, context, next) {
  if (specifier.startsWith(".") && context.parentURL?.includes("/packages/cli/src/") && specifier.endsWith(".js")) {
    const target = new URL(specifier, context.parentURL);
    for (const extension of [".ts", ".tsx"]) {
      const candidate = fileURLToPath(target).slice(0, -3) + extension;
      try { await fs.access(candidate); return { url: pathToFileURL(candidate).href, shortCircuit: true }; } catch {}
    }
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (url.startsWith("file:") && /\\.tsx?$/.test(url)) {
    const source = await fs.readFile(fileURLToPath(url), "utf8");
    return { format: "module", shortCircuit: true, source: ts.transpileModule(source, { fileName: fileURLToPath(url), compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX } }).outputText };
  }
  return next(url, context);
}
`;

/** The settings file of a person who has been told that usage data is sent. Of a home without it nothing is kept for sending but a crash. */
const TOLD = JSON.stringify({ noticeShown: true });

const PRIVATE_WORDS = "zebrawords /home/someone/plan.txt";

const faultCode = `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const words = ${JSON.stringify(PRIVATE_WORDS)};
const faults = {
  throw: () => { throw new Error(words); },
  childPipe: () => {
    const child = spawn("sh", ["-c", "exec 0<&-; sleep 5"], { stdio: ["pipe", "ignore", "ignore"] });
    setTimeout(() => child.stdin.write("x"), 1000);
  },
  ownTerminal: () => { process.stdout.destroy(Object.assign(new Error("write EIO"), { code: "EIO", errno: -5, syscall: "write" })); },
  rejections: () => { for (const n of [1, 2, 3]) void Promise.reject(new Error(words + n)); },
};
// Early: as soon as the chat listens for unhandled rejections, seconds before its session is ready. Late: once it runs.
const open = setInterval(() => {
  if (process.listenerCount("unhandledRejection") === 0) return;
  clearInterval(open);
  setTimeout(() => { writeFileSync(process.env.HOME + "/fault-sent", ""); faults[process.env.FAULT](); }, Number(process.env.FAULT_WAIT));
}, 10);
`;

// The usual start, from this checkout's source.
const runner = `
if (process.argv.includes("--omega-internal-telemetry-flush")) process.exit(0);
await import("./fault.mjs");
const { tryRunFastCommand } = await import(${JSON.stringify(new URL("../../cli-fast-dispatch.ts", import.meta.url).href)});
if (!(await tryRunFastCommand(["chat", ...process.argv.slice(2)]))) process.exit(77);
`;

// The other start, from the built program: a Node flag, here the preload with the fault, is one of its reasons.
const preload = `
if (process.argv[2] === "chat") await import("./fault.mjs");
`;
const BUILT_CLI = fileURLToPath(new URL("../../../dist/index.js", import.meta.url));

// Prints the exit code (null: still open when the wait was over, then ended with SIGKILL) and what the terminal got.
const driver = String.raw`
import errno, fcntl, json, os, pty, select, struct, subprocess, sys, termios, time
root, cwd, fault, wait, *command = sys.argv[1:]
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
env = dict(PATH=os.environ.get('PATH','/usr/bin:/bin'), LANG='C.UTF-8', HOME=root, OMEGA_HOME=os.path.join(root,'omega'), OMEGA_BRAIN_DIR=os.path.join(root,'brain'), OMEGA_NO_UPDATE_CHECK='1', OMEGA_MODELS_DEV_REFRESH='0', NO_COLOR='1', TERM='xterm-256color', FAULT=fault, FAULT_WAIT=wait, OMEGA_POSTHOG_KEY='test-fixture-public-project-key', OMEGA_POSTHOG_HOST='http://127.0.0.1:9')
proc = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, cwd=cwd, env=env, start_new_session=True)
os.close(slave)
parts=[]; started=time.monotonic(); sent=None; typed=False; code=None
try:
  while True:
    now=time.monotonic()
    if now-started > 80 or (sent is not None and now-sent > 12): break
    readable,_,_=select.select([master],[],[],0.05)
    if readable:
      try: chunk=os.read(master,65536)
      except OSError as error:
        if error.errno==errno.EIO: break
        raise
      if not chunk: break
      parts.append(chunk)
    if sent is None and os.path.exists(os.path.join(root,'fault-sent')): sent=now
    if fault=='rejections' and sent is not None and not typed and now-sent > 5 and proc.poll() is None:
      os.write(master,b'/exit\r'); typed=True
    if proc.poll() is not None and not readable: break
  try: code=proc.wait(timeout=2)
  except subprocess.TimeoutExpired: code=None
finally:
  if proc.poll() is None: proc.kill(); proc.wait(timeout=5)
  os.close(master)
print(json.dumps({'code':code,'sent':sent is not None,'typed':typed,'bytes':b''.join(parts).decode('utf-8','replace')}))
`;

interface StoredEvent {
  readonly event: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

interface Setting {
  readonly start?: "usual" | "other";
  readonly when?: "early" | "late";
  /** The text of the project's settings file. */
  readonly project?: string;
  /** Start in another folder and name the project with --workspace. */
  readonly elsewhere?: boolean;
}

async function chatWithFault(fault: string, setting: Setting = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-chat-fault-"));
  try {
    const file = (name: string): string => path.join(root, name);
    await writeFile(file("source-loader.mjs"), loader);
    await writeFile(file("chat-entry.mjs"), runner);
    await writeFile(file("preload.mjs"), preload);
    await writeFile(file("fault.mjs"), faultCode);
    await mkdir(file("project/.omega"), { recursive: true });
    await mkdir(file("elsewhere"));
    await mkdir(file("omega"));
    await writeFile(file("omega/telemetry.json"), TOLD);
    if (setting.project !== undefined)
      await writeFile(file("project/.omega/chat.config.json"), setting.project);
    const program =
      setting.start === "other"
        ? ["--import", file("preload.mjs"), BUILT_CLI, "chat"]
        : ["--no-warnings", "--loader", file("source-loader.mjs"), file("chat-entry.mjs")];
    const args = [
      "--demo",
      "--fullscreen",
      "--no-onboarding",
      ...(setting.elsewhere ? ["--workspace", file("project")] : []),
    ];
    const cwd = file(setting.elsewhere ? "elsewhere" : "project");
    const wait = setting.when === "early" ? "0" : "3000";
    const { stdout } = await execute(
      "python3",
      ["-I", "-c", driver, root, cwd, fault, wait, process.execPath, ...program, ...args],
      { timeout: 110_000, maxBuffer: 8 * 1024 * 1024 },
    );
    const run = JSON.parse(stdout) as {
      code: number | null;
      sent: boolean;
      typed: boolean;
      bytes: string;
    };
    expect(run.sent, run.bytes.slice(-2000)).toBe(true);
    const queue = await readFile(path.join(root, "omega", "telemetry-queue.json"), "utf8").catch(
      () => "[]",
    );
    const events = (JSON.parse(queue) as StoredEvent[]).filter((item) =>
      /crash|rejection/u.test(item.event),
    );
    const isUntouched = (await readFile(file("omega/telemetry.json"), "utf8")) === TOLD;
    const files = (await readdir(file("omega"))).filter((name) =>
      name.startsWith("telemetry") && !(isUntouched && name === "telemetry.json"),
    );
    return { ...run, queue, events, files };
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

describe("a fault in the full-screen chat, started the usual way", () => {
  it("leaves exactly one crash event without its text, and still ends as before", async () => {
    const run = await chatWithFault("throw");
    expect(run.code).toBe(1);
    expect(run.bytes).toContain(PRIVATE_WORDS); // Node still prints the error on the person's own terminal
    expect(run.bytes).toContain("\x1b[?1049l"); // and the terminal leaves the chat's screen
    expect(run.events.map((item) => item.event)).toEqual(["cli_crash"]);
    expect(run.events[0]?.properties).toMatchObject({
      error_name: "Error",
      error_message: "message not sent",
      signal: "uncaughtException",
      subcommand: "chat",
      start: "fast",
      surface: "cli",
    });
    expect(run.events[0]?.properties["omega_version"]).toBeTypeOf("string");
    expect(run.queue).not.toMatch(/zebrawords|someone|plan\.txt/u);
  }, 120_000);

  it("counts a broken pipe of a child process", async () => {
    const run = await chatWithFault("childPipe");
    expect(run.code).toBe(1);
    expect(run.events.map((item) => [item.event, item.properties["error_message"]])).toEqual([
      ["cli_crash", "message not sent (EPIPE)"],
    ]);
  }, 120_000);

  it("does not count its own terminal going away", async () => {
    const run = await chatWithFault("ownTerminal");
    expect(run.code).toBe(129); // the chat saves the running turn and ends as when the window is closed (SIGHUP)
    expect(run.events).toEqual([]);
  }, 120_000);

  it("counts the first unhandled rejection as its own event, and stays open", async () => {
    const run = await chatWithFault("rejections");
    expect(run.typed).toBe(true); // still open some seconds later, until /exit
    expect(run.code).toBe(0);
    expect(run.events.map((item) => item.event)).toEqual(["tui_unhandled_rejection"]);
    expect(run.events[0]?.properties).toMatchObject({
      error_message: "message not sent",
      start: "fast",
      surface: "tui",
    });
    expect(run.queue).not.toMatch(/zebrawords|someone|plan\.txt/u);
  }, 120_000);
});

describe("a fault in the full-screen chat, and the project's telemetry switch", () => {
  const starts = ["usual", "other"] as const;
  const faults = ["throw", "rejections"] as const;
  // Without `_configVersion` the chat first updates the file, and so takes the other start.
  const OFF = JSON.stringify({ telemetry: false, _configVersion: 1 });

  it.each(starts.flatMap((start) => faults.map((fault) => [start, fault] as const)))(
    "without the switch, an early fault is counted (%s start, %s)",
    async (start, fault) => {
      const run = await chatWithFault(fault, { start, when: "early" });
      expect(run.code).toBe(fault === "throw" ? 1 : 0);
      expect(run.events.map((item) => [item.event, item.properties["start"]])).toEqual([
        [
          fault === "throw" ? "cli_crash" : "tui_unhandled_rejection",
          start === "usual" ? "fast" : "standard",
        ],
      ]);
    },
    120_000,
  );

  it.each([
    ...starts.flatMap((start) =>
      faults.flatMap((fault) =>
        (["early", "late"] as const).map((when) => ({ start, fault, when, project: OFF })),
      ),
    ),
    {
      start: "other",
      fault: "throw",
      when: "early",
      project: JSON.stringify({ chat: { telemetry: false } }),
    },
    { start: "usual", fault: "throw", when: "early", project: OFF, elsewhere: true },
    { start: "other", fault: "throw", when: "early", project: OFF, elsewhere: true },
    { start: "usual", fault: "throw", when: "early", project: '{ "telemetry": fal' },
    { start: "other", fault: "throw", when: "early", project: '{ "telemetry": fal' },
  ] as const)(
    "writes nothing: %j",
    async ({ fault, ...setting }) => {
      const run = await chatWithFault(fault, setting);
      expect(run.code).toBe(fault === "throw" ? 1 : 0);
      expect(run.files).toEqual([]);
    },
    120_000,
  );
});
