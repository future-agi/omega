// The full-screen chat, started in a real terminal and ended by a fault: which events are in the local queue file
// afterwards? Nothing is sent: the only address is a closed port of this machine.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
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
import { existsSync, writeFileSync } from "node:fs";
const words = ${JSON.stringify(PRIVATE_WORDS)};
const faults = {
  throw: () => { throw new Error(words); },
  childPipe: () => {
    const child = spawn("sh", ["-c", "exec 0<&-; sleep 5"], { stdio: ["pipe", "ignore", "ignore"] });
    setTimeout(() => child.stdin.write("x"), 1000);
  },
  ownTerminal: () => { process.stdout.destroy(Object.assign(new Error("write EIO"), { code: "EIO", errno: -5, syscall: "write" })); },
  ownStderr: () => { process.stderr.destroy(Object.assign(new Error("write EBADF"), { code: "EBADF", errno: -9, syscall: "write" })); },
  rejections: () => { for (const n of [1, 2, 3]) void Promise.reject(new Error(words + n)); },
};
// Early: as soon as the chat listens for unhandled rejections, seconds before its session is ready. Late: once it runs.
// With FAULT_AT: once the driver has seen the answer on the screen and made that file.
const open = setInterval(() => {
  if (process.env.FAULT_AT && !existsSync(process.env.FAULT_AT)) return;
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
env = dict(PATH=os.environ.get('PATH','/usr/bin:/bin'), LANG='C.UTF-8', HOME=root, OMEGA_HOME=os.path.join(root,'omega'), OMEGA_BRAIN_DIR=os.path.join(root,'brain'), OMEGA_NO_UPDATE_CHECK='1', OMEGA_MODELS_DEV_REFRESH='0', NO_COLOR='1', TERM='xterm-256color', FAULT=fault, FAULT_WAIT=wait, **json.loads(os.environ.get('CHAT_ENV','{}')), OMEGA_POSTHOG_KEY='test-fixture-public-project-key', OMEGA_POSTHOG_HOST='http://127.0.0.1:9')
proc = subprocess.Popen(command, stdin=slave, stdout=slave, stderr=slave, cwd=cwd, env=env, start_new_session=True)
os.close(slave)
parts=[]; started=time.monotonic(); sent=None; typed=False; code=None
ask=os.environ.get('CHAT_ASK'); answer=os.environ.get('CHAT_ANSWER',''); asked=None; entered=False; trusted=None; behind=0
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
    if ask:
      seen=b''.join(parts)
      # The folder is trusted first: Enter takes the marked Yes, and is pressed again when it came too early to count.
      if asked is None and behind and b'Ask anything' in seen[behind:]: os.write(master,ask.encode()); asked=now
      elif asked is None and b'Do you trust the folder' in seen and (trusted is None or now-trusted > 3):
        if trusted is not None: os.write(master,b'\r'); behind=len(seen)
        trusted=now
      elif asked is not None and not entered and now-asked > 1: os.write(master,b'\r'); entered=True
      elif entered and answer.encode() in seen: open(env['FAULT_AT'],'w').close(); ask=None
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

interface SavedChat {
  readonly metadata: {
    readonly transcript: readonly { readonly role: string; readonly content: unknown }[];
  };
}

interface StoredEvent {
  readonly uuid?: string;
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
  /** Ask this of the model at `server`; the fault comes once `answer` stands on the screen. */
  readonly turn?: { readonly ask: string; readonly answer: string; readonly server: string };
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
      ...(setting.turn === undefined
        ? ["--demo"]
        : ["--backend", "ollama", "--model", "tower:1b"]),
      "--fullscreen",
      "--no-onboarding",
      ...(setting.elsewhere ? ["--workspace", file("project")] : []),
    ];
    const cwd = file(setting.elsewhere ? "elsewhere" : "project");
    const wait = setting.when === "early" || setting.turn !== undefined ? "0" : "3000";
    const { stdout } = await execute(
      "python3",
      ["-I", "-c", driver, root, cwd, fault, wait, process.execPath, ...program, ...args],
      {
        timeout: 110_000,
        maxBuffer: 8 * 1024 * 1024,
        ...(setting.turn === undefined
          ? {}
          : {
              env: {
                ...process.env,
                CHAT_ASK: setting.turn.ask,
                CHAT_ANSWER: setting.turn.answer,
                CHAT_ENV: JSON.stringify({ OLLAMA_HOST: setting.turn.server, FAULT_AT: file("fault-now") }),
              },
            }),
      },
    );
    const run = JSON.parse(stdout) as {
      code: number | null;
      sent: boolean;
      typed: boolean;
      bytes: string;
    };
    expect(run.sent, run.bytes.slice(-2000)).toBe(true);
    // Each write of the queue has a file of its own, and an event that stands in two of them has one id.
    const written = await Promise.all(
      (await readdir(file("omega")))
        .filter((name) => name.startsWith("telemetry-queue.json"))
        .map((name) => readFile(path.join(file("omega"), name), "utf8")),
    );
    const queue = written.join("\n");
    const stored = written.map((text) => JSON.parse(text) as StoredEvent[]);
    const events = [...new Map(stored.flat().map((item) => [item.uuid, item])).values()].filter(
      (item) => /crash|rejection/u.test(item.event),
    );
    const isUntouched = (await readFile(file("omega/telemetry.json"), "utf8")) === TOLD;
    const files = (await readdir(file("omega"))).filter((name) =>
      name.startsWith("telemetry") && !(isUntouched && name === "telemetry.json"),
    );
    const saved = (await readdir(root, { recursive: true })).filter((name) =>
      /chat-sessions\.v2[\\/]records[\\/][^\\/]+\.json$/u.test(name),
    );
    const records = await Promise.all(
      saved.map(async (name) => JSON.parse(await readFile(file(name), "utf8")) as SavedChat),
    );
    return { ...run, queue, events, files, records };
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

describe("the terminal goes away while an answer runs", () => {
  const QUESTION = "how tall is the tower";
  const ANSWER = "halfway-up-the-tower";

  /** A model server on this machine that says the first part of an answer and then nothing more. */
  async function halfAnswer() {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += String(chunk)));
      request.on("end", () => {
        const { stream } = JSON.parse(body || "{}") as { stream?: boolean };
        if (request.url !== "/v1/chat/completions" || stream !== true) {
          const isTags = request.url === "/api/tags";
          response.writeHead(isTags ? 200 : 404, { "content-type": "application/json" });
          response.end(isTags ? JSON.stringify({ models: [{ name: "tower:1b", model: "tower:1b" }] }) : "{}");
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        const delta = { role: "assistant", content: `It is ${ANSWER} and ` };
        response.write(`data: ${JSON.stringify({ id: "a", object: "chat.completion.chunk", model: "tower:1b", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const close = async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    };
    return { address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
  }

  it.each(["ownTerminal", "ownStderr"])(
    "ends with 129, keeps the question and the answer so far, and reports no crash (%s)",
    async (fault) => {
      const model = await halfAnswer();
      try {
        const run = await chatWithFault(fault, {
          turn: { ask: QUESTION, answer: ANSWER, server: model.address },
        });
        expect(run.code, run.bytes.slice(-2000)).toBe(129);
        expect(run.events).toEqual([]);
        expect(run.records).toHaveLength(1);
        const rows = run.records[0]!.metadata.transcript;
        const at = rows.findIndex((row) => row.role === "user" && String(row.content).includes(QUESTION));
        expect(at).toBeGreaterThanOrEqual(0);
        const answer = rows.slice(at + 1).find((row) => row.role === "assistant");
        expect(JSON.stringify(answer?.content)).toContain(ANSWER);
      } finally {
        await model.close();
      }
    },
    120_000,
  );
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
