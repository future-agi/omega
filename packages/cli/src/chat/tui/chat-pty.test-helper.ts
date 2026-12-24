/**
 * The real `omega` from this source tree (tsx) in a pseudo-terminal (scripts/tui-e2e/pty_bridge.py), for the tests of how
 * a chat starts and ends. The model is an Ollama stand-in on 127.0.0.1.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ENTRY = path.join(CLI_ROOT, "src", "index.ts");
const BRIDGE = path.join(CLI_ROOT, "scripts", "tui-e2e", "pty_bridge.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");
const MODEL = "stub-model:latest";

/**
 * `index.ts` takes the fast path only without Node flags, and running the sources needs one (`--import tsx`). This does
 * what `index.ts` does for the fast path, and fails when the launch would not have taken it.
 */
const FAST_ENTRY = `const { tryRunFastCommand } = await import(${JSON.stringify(
  pathToFileURL(path.join(CLI_ROOT, "src", "cli-fast-dispatch.ts")).href,
)});
if (!(await tryRunFastCommand(process.argv.slice(1)))) throw new Error("not a fast launch");`;

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function chunk(delta: object, finish: string | null = null): string {
  return `data: ${JSON.stringify({ id: "c1", model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

/** Streams a reply that takes a minute; a message that says `with a command` gets a slow shell call first. */
async function answer(response: ServerResponse, raw: string): Promise<void> {
  const body = JSON.parse(raw) as {
    readonly stream?: boolean;
    readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[];
  };
  if (body.stream !== true) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        id: "c1",
        model: MODEL,
        choices: [
          { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
        ],
      }),
    );
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  if (raw.includes("with a command") && !body.messages!.some((m) => m.role === "tool")) {
    const call = {
      name: "shell",
      arguments: JSON.stringify({ command: "touch started; sleep 60" }),
    };
    response.write(chunk({ role: "assistant", content: "Lamp 0. " }));
    response.write(
      chunk({ tool_calls: [{ index: 0, id: "t1", type: "function", function: call }] }),
    );
    response.end(`${chunk({}, "tool_calls")}data: [DONE]\n\n`);
    return;
  }
  for (let i = 0; i < 120 && !response.destroyed; i += 1) {
    response.write(chunk({ role: "assistant", content: `Lamp ${i}. ` }));
    await sleep(500);
  }
  response.end(`${chunk({}, "stop")}data: [DONE]\n\n`);
}

export interface ChatMachine {
  /** The last message of every streamed request the model got, in order. */
  readonly asked: string[];
  readonly start: (options: ChatLaunch) => PtyChat;
  readonly close: () => Promise<void>;
}

export interface ChatLaunch {
  /** After `omega chat --backend ollama --model <stub>`. */
  readonly flags: readonly string[];
  /** Through the launch path that paints first and loads the rest behind it (fast-boot.tsx). */
  readonly fast?: boolean;
  /** In the home and folder of this earlier chat, with what it saved there. */
  readonly after?: PtyChat;
  /** The shell that starts the chat ignores the hang-up signal, so only a failed write tells the chat. */
  readonly noHangUp?: boolean;
  /** Runs `omega` with these arguments instead of a chat. It prints `ready` once it has its terminal, before it loads. */
  readonly command?: readonly string[];
}

export interface PtyChat {
  readonly bridge: ChildProcessWithoutNullStreams;
  readonly work: string;
  readonly output: () => string;
  readonly until: (done: () => boolean, what: string, timeoutMs?: number) => Promise<void>;
  /** Types `text` a key at a time, then Enter. */
  readonly send: (text: string) => Promise<void>;
  /** Waits for the trust card and answers it with Enter: the folder runs reduced. */
  readonly answerTrustCard: () => Promise<void>;
  /** Signals the chat itself, and nothing else in its terminal. */
  readonly signal: (name: NodeJS.Signals) => void;
  /** What the bridge says at the end: `EXIT <wait status>`. */
  readonly exited: Promise<string>;
  readonly end: () => Promise<void>;
}

/** The wait status of a process that ended with `code`, as the bridge prints it. */
export const exitWith = (code: number): string => `EXIT ${code << 8}`;

export async function startChatMachine(): Promise<ChatMachine> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-chat-pty-"));
  const asked: string[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (part: Buffer) => {
      raw += part.toString("utf8");
    });
    request.on("end", () => {
      if (request.method === "POST") {
        const body = JSON.parse(raw) as {
          readonly stream?: boolean;
          readonly messages?: readonly { readonly content?: unknown }[];
        };
        if (body.stream === true) asked.push(JSON.stringify(body.messages?.at(-1)?.content ?? ""));
        void answer(response, raw);
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{ name: MODEL, model: MODEL }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    asked,
    start: (options) => startChat(root, (server.address() as AddressInfo).port, options),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function startChat(
  root: string,
  port: number,
  { flags, fast, after, noHangUp, command }: ChatLaunch,
): PtyChat {
  const base =
    after === undefined ? mkdtempSync(path.join(root, "machine-")) : path.dirname(after.work);
  const work = path.join(base, "work");
  for (const dir of ["home", "work", "brain", "tmp"])
    mkdirSync(path.join(base, dir), { recursive: true });
  const pidFile = path.join(base, "pid");
  const node = [process.execPath, "--no-warnings", "--import", pathToFileURL(TSX_LOADER).href];
  if (command !== undefined)
    node.push("--import", 'data:text/javascript,process.stdout.write("ready ")');
  const entry = fast === true ? ["--input-type=module", "-e", FAST_ENTRY, "--"] : [ENTRY];
  const shell =
    noHangUp === true ? `trap '' HUP; "$@"; exit $?` : `echo $$ > '${pidFile}'; exec "$@"`;
  const bridge = spawn(
    "python3",
    [
      ...["-I", BRIDGE, "100", "30", "--", "/bin/sh", "-c", shell, "sh", ...node, ...entry],
      ...(command ?? ["chat", "--backend", "ollama", "--model", MODEL, ...flags]),
    ],
    {
      cwd: work,
      env: {
        PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
        HOME: path.join(base, "home"),
        OMEGA_HOME: path.join(base, "home", ".omega"),
        OMEGA_BRAIN_DIR: path.join(base, "brain"),
        TMPDIR: `${path.join(base, "tmp")}/`,
        TERM: "xterm-256color",
        LANG: "en_US.UTF-8",
        TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
        OLLAMA_HOST: `127.0.0.1:${port}`,
        OMEGA_TELEMETRY: "0",
        OMEGA_MODELS_DEV_REFRESH: "0",
        OMEGA_NO_UPDATE_CHECK: "1",
        FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "127.0.0.1",
      },
    },
  );
  let output = "";
  bridge.stdout.on("data", (part: Buffer) => {
    output += part.toString("utf8");
  });
  let status = "";
  bridge.stderr.on("data", (part: Buffer) => {
    status += part.toString("utf8");
  });
  const exited = new Promise<string>((resolve) => bridge.on("close", () => resolve(status.trim())));
  const until: PtyChat["until"] = async (done, what, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!done()) {
      if (Date.now() > deadline)
        throw new Error(`timed out waiting for ${what}; the output:\n${output.slice(-3_000)}`);
      await sleep(50);
    }
  };
  return {
    bridge,
    work,
    output: () => output,
    exited,
    until,
    answerTrustCard: async () => {
      await until(() => output.includes("Trust check"), "the trust card", 240_000);
      await sleep(1_000);
      bridge.stdin.write("\r");
      await sleep(2_000); // the next key is for the chat, not for the card
    },
    send: async (text) => {
      for (const ch of text) bridge.stdin.write(ch);
      await sleep(500);
      bridge.stdin.write("\r");
    },
    signal: (name) => {
      process.kill(Number(readFileSync(pidFile, "utf8")), name);
    },
    end: async () => {
      bridge.stdin.end();
      await Promise.race([exited, sleep(10_000)]);
    },
  };
}

export function savedSessions(work: string): string {
  const records = path.join(work, ".omega", "chat-sessions.v2", "records");
  if (!existsSync(records)) return "";
  return readdirSync(records)
    .map((name) => readFileSync(path.join(records, name), "utf8"))
    .join("\n");
}
