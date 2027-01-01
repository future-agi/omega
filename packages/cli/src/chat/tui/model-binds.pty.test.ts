import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Terminal } from "@xterm/headless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { loopbackOnlyNodeOptions } from "./loopback-only.test-helper.js";

/**
 * TUI-B06 "the model you pick binds" (plan X09, X10, X11, X14; audit FR-03, PWR-19, FR-02, FR-04, FR-05), in a
 * real terminal: the real `omega chat` and `omega setup`, from this source tree (tsx), in a pseudo-terminal
 * (scripts/tui-e2e/pty_bridge.py), read through a headless terminal of the same size, on a brand-new machine
 * (fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR).
 *
 * The only server is an Ollama stand-in this file starts on 127.0.0.1: `GET /api/tags` lists one model and
 * `POST /v1/chat/completions` answers. HTTP and HTTPS go through a proxy address nothing listens on, so any
 * other request fails instead of leaving the machine; no provider is contacted and no key is real.
 *
 * Before this fix, at 80x24:
 *   - s42: /model → 14. Together AI → its first model answered "Model switch couldn't complete.
 *     [TUI-PROVIDER-001] Together AI is not configured; log in before switching to it." The key typed next
 *     went to the model as a chat message.
 *   - p21: `/model openai gpt-4o` answered the same refusal for OpenAI.
 *   - s13/s14: /model → 18. Ollama (local) → llama3.3 answered "Ollama (local) is not configured; log in before
 *     switching to it.", and the stand-in never saw a request.
 *   - s31: `omega setup` → ollama → Enter printed "Nothing stored", and the next `omega chat` had no model.
 *   - s47: with OPENAI_API_KEY set, Esc on setup said "OpenAI is ready.", then the first reply said "No AI
 *     model is connected yet".
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(here, "../../..");
const ENTRY = path.join(CLI_ROOT, "src", "index.ts");
const BRIDGE = path.join(CLI_ROOT, "scripts", "tui-e2e", "pty_bridge.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");

const ENTER = "\r";
const ESC = "\u001b";
const DOWN = "\u001b[B";
const LOCAL_MODEL = "stub-model:latest";
const LOCAL_REPLY = "Hello from the local stand-in.";

const seen: string[] = [];
let server: Server;
let ollamaHost = "";
let root = "";
let sharedTmp = "";

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "omega-model-binds-pty-"));
  // One TMPDIR for every run in this file, so tsx compiles the CLI once, not once per launch.
  sharedTmp = path.join(root, "tmp");
  mkdirSync(sharedTmp, { recursive: true });
  server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    if (request.method === "GET" && request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ models: [{ name: LOCAL_MODEL, model: LOCAL_MODEL }] }));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      let body = "";
      request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
      request.on("end", () => {
        const parsed = JSON.parse(body) as { readonly stream?: boolean; readonly model?: string };
        seen.push(`model=${parsed.model ?? ""}`);
        if (parsed.stream === true) {
          const event = { id: "chatcmpl-pty", model: parsed.model, choices: [{ index: 0, delta: { role: "assistant", content: LOCAL_REPLY }, finish_reason: "stop" }] };
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "chatcmpl-pty", model: parsed.model, choices: [{ index: 0, message: { role: "assistant", content: LOCAL_REPLY }, finish_reason: "stop" }] }));
      });
      return;
    }
    response.writeHead(404, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  ollamaHost = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

interface Machine {
  readonly env: Record<string, string>;
  readonly work: string;
  readonly omegaHome: string;
}

function freshMachine(extra: Record<string, string> = {}): Machine {
  const base = mkdtempSync(path.join(root, "machine-"));
  const home = path.join(base, "home");
  const work = path.join(base, "work");
  const brain = path.join(base, "brain");
  for (const dir of [home, work, brain]) mkdirSync(dir, { recursive: true });
  const env: Record<string, string> = {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_BRAIN_DIR: brain,
    TMPDIR: `${sharedTmp}/`,
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
    OLLAMA_HOST: ollamaHost,
    // Loopback only: no catalog refresh, no update check, no license server; any other request is refused in the
    // process (NODE_OPTIONS), and where Node reads the proxy variables it goes to an address nothing listens on.
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1",
    NODE_OPTIONS: loopbackOnlyNodeOptions(base),
    ...extra,
  };
  return { env, work, omegaHome: env.OMEGA_HOME! };
}

/** Text with box borders removed and every run of whitespace (wrapping included) made one space. */
function flat(text: string): string {
  return text.replace(/[│╭╮╰╯─]/g, " ").replace(/\s+/g, " ");
}

/** One program in a real terminal: keys in, the screen read back through a headless terminal. */
class TerminalSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly terminal: Terminal;
  private pending = Promise.resolve();
  private readonly exited: Promise<number | null>;

  constructor(machine: Machine, args: readonly string[], readonly cols: number, readonly rows: number) {
    this.terminal = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    const argv = [process.execPath, "--no-warnings", "--import", pathToFileURL(TSX_LOADER).href, ENTRY, ...args];
    this.child = spawn("python3", ["-I", BRIDGE, String(cols), String(rows), "--", ...argv], { cwd: machine.work, env: machine.env });
    this.child.stdout.on("data", (chunk: Buffer) => {
      this.pending = this.pending.then(() => new Promise<void>((resolve) => this.terminal.write(new Uint8Array(chunk), resolve)));
    });
    this.child.stderr.resume();
    this.exited = new Promise((resolve) => this.child.on("exit", (code) => resolve(code)));
  }

  /** Every row the terminal holds (scrollback first), flattened. */
  async text(): Promise<string> {
    await this.pending;
    const buffer = this.terminal.buffer.active;
    return flat(Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "").join("\n"));
  }

  /** Every row the terminal holds, scrollback first, as the terminal shows them (not flattened). */
  async rowsWithHistory(): Promise<readonly string[]> {
    await this.pending;
    const buffer = this.terminal.buffer.active;
    return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "");
  }

  /** The rows on screen now, as the terminal shows them. */
  async viewport(): Promise<string> {
    await this.pending;
    const buffer = this.terminal.buffer.active;
    return Array.from({ length: this.rows }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? "").join("\n");
  }

  async until(needle: string | RegExp, timeoutMs = 30_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const text = await this.text();
      if (typeof needle === "string" ? text.includes(needle) : needle.test(text)) return text;
      if (Date.now() > deadline) {
        throw new Error(`timed out after ${timeoutMs} ms waiting for ${String(needle)}; the screen:\n${await this.viewport()}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Reads the rows on screen until `ready` holds for them, and returns them; at the deadline it fails, naming `what`, with that screen. */
  async untilScreen(ready: (screen: string) => boolean, what: string, timeoutMs = 30_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const screen = await this.viewport();
      if (ready(screen)) return screen;
      if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; the screen:\n${screen}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async send(keys: string, settleMs = 400): Promise<void> {
    this.child.stdin.write(keys);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
  }

  async type(text: string): Promise<void> {
    for (const ch of text) this.child.stdin.write(ch);
    await new Promise((resolve) => setTimeout(resolve, 600));
  }

  /** Waits for the program to exit by itself (`omega setup`), or ends it. */
  async close(waitForExit = false): Promise<number | null> {
    if (!waitForExit) this.child.stdin.end();
    const code = await Promise.race([this.exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 20_000))]);
    this.terminal.dispose();
    return code;
  }
}

/** Opens `omega chat` with no first questions and the trust question answered; returns at the composer. */
async function chatAtComposer(machine: Machine, cols = 80, rows = 24): Promise<TerminalSession> {
  const session = new TerminalSession(machine, ["chat", "--no-onboarding", "--trust-directory", "reduced"], cols, rows);
  await session.until(/Ask anything|First connect a model/u, 240_000);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return session;
}

/** Whether `line` stands in the message box, whole and alone in its row behind `❯`. */
const isInBox = (screen: string, line: string): boolean => screen.split("\n").some((row) => row.replace(/^ *❯ *| *$/gu, "") === line);

/**
 * Types a slash line and submits it: Esc closes the slash dropdown (the line stays), then Enter. Each key waits until the screen shows what
 * the one before it did, never for a fixed time: a busy program reads Esc and an Enter behind it together, and that is Alt+Enter, a new line.
 */
async function submitSlash(session: TerminalSession, line: string): Promise<void> {
  await session.type(line);
  await session.untilScreen((screen) => isInBox(screen, line) && screen.includes("Esc back"), `the dropdown of "${line}"`);
  await session.send(ESC, 0);
  await session.untilScreen((screen) => isInBox(screen, line) && !screen.includes("Esc back"), `"${line}" without its dropdown`);
  await new Promise((resolve) => setTimeout(resolve, 100)); // an Enter within 40 ms of that Esc is Alt+Enter as well
  await session.send(ENTER);
}

/** The marked line of the open list, without the side of its frame, when the list is drawn whole on `screen`: its title, its hint and between them one `❯`. */
function markedLine(screen: string): string | undefined {
  const rows = screen.split("\n");
  const [title, hint] = [rows.findIndex((row) => row.includes("Choose a model")), rows.findIndex((row) => /Enter chooses · .*Esc back/u.test(row))];
  const lines = rows.slice(title, Math.max(0, hint)).filter((line) => /^ *│?❯ /u.test(line));
  const whole = title >= 0 && hint > title;
  return whole && lines.length === 1 ? lines[0]!.replace(/^ *│?❯ *| *│? *$/gu, "") : undefined;
}

/**
 * Sends `key` to the open list and waits until the key is drawn: the list whole on screen with its mark off the line
 * `from`. Returns that screen, so nothing is read after a fixed pause, which under load can end too soon.
 */
async function moveInList(session: TerminalSession, key: string, from: string): Promise<string> {
  await session.send(key, 0);
  return session.untilScreen((screen) => { const line = markedLine(screen); return line !== undefined && line !== from; },
    `the list drawn whole with its mark off "${from}"`);
}

/** `/model`, then the name typed: the first line that is found is marked. */
async function findInList(session: TerminalSession, name: string): Promise<string> {
  await submitSlash(session, "/model");
  await session.untilScreen((screen) => markedLine(screen) !== undefined, "the list of models drawn whole");
  await session.type(name);
  return session.untilScreen((screen) => screen.includes(`Search: ${name}`) && markedLine(screen)?.toLowerCase().includes(name.toLowerCase()) === true, `${name} found`);
}

describe.skipIf(process.platform === "win32")("the model you pick binds, in a real terminal (TUI-B06)", () => {
  it("s42 + p21: a provider with no key opens its key field; the key is stored, hidden, and the switch completes", async () => {
    const machine = freshMachine();
    const session = await chatAtComposer(machine);
    try {
      const found = await findInList(session, "Together AI");
      expect(markedLine(found)).toMatch(/^Together AI +needs a key/u);
      await session.send(ENTER);
      const asked = await session.until("A key of Together AI");
      expect(asked).not.toContain("not configured");
      expect(asked).not.toContain("TUI-PROVIDER-001");

      // Not secret-shaped: a test value, built from parts.
      const key = ["tg", "pty", "0000", "test"].join("");
      await session.type(key);
      await session.send(ENTER);
      // No model was in use, so the marked one of Together AI is taken without another list.
      const switched = await session.until(" answers. ", 60_000);
      expect(switched).toContain("✓ Together AI API key saved.");
      expect(switched).not.toContain("is connected. Choose a model");
      expect(switched).not.toContain(key);
      expect(switched).not.toContain("Echo:");
      const stored = JSON.parse(readFileSync(path.join(machine.omegaHome, "connect.json"), "utf8")) as Record<string, unknown>;
      expect(JSON.stringify(stored)).toContain("\"together\"");

      // p21: the typed form for another provider with no key asks for that provider's key; Esc changes nothing.
      await submitSlash(session, "/model openai gpt-4o");
      await session.until("A key of OpenAI, for gpt-4o");
      await session.send(ESC);
      await session.until("no key saved — the model is unchanged.");
    } finally {
      await session.close();
    }
  }, 600_000);

  it("s13 + s14: a running Ollama shows as running with its installed model, binds with no key, and answers the next turn", async () => {
    seen.length = 0;
    const machine = freshMachine();
    const session = await chatAtComposer(machine);
    try {
      await submitSlash(session, "/model");
      // Its models are lines of the list once the probe that the list started has come back.
      const screen = await session.untilScreen((shown) => markedLine(shown) !== undefined && shown.includes(LOCAL_MODEL), "the model of the local server");
      expect(screen).toContain("Connect another account or service");
      expect(seen).toContain("GET /api/tags");
      await session.type(LOCAL_MODEL);
      await session.untilScreen((shown) => markedLine(shown)?.startsWith(LOCAL_MODEL) === true, "that model marked");
      await session.send(ENTER);
      const bound = await session.until(`✓ ${LOCAL_MODEL} answers`, 60_000);
      expect(bound).not.toContain("is not configured");

      await session.type("hello there");
      await session.send(ENTER);
      const answered = await session.until(LOCAL_REPLY, 120_000);
      expect(answered).not.toContain("Offline echo only");
      expect(seen).toContain(`model=${LOCAL_MODEL}`);
    } finally {
      await session.close();
    }
  }, 600_000);

  it("s31: `omega setup` → the model on this computer saves backend and model; the next `omega chat` runs on it", async () => {
    seen.length = 0;
    const machine = freshMachine();
    const setup = new TerminalSession(machine, ["setup"], 100, 30);
    try {
      const ways = await setup.until("Ollama", 240_000);
      expect(ways).not.toContain("connect.json");
      expect(ways).not.toContain("Configure which?");
      await setup.send("", 1_500); // an Enter in the first moment of a list chooses nothing
      await setup.send(ENTER); // what runs on this computer stands first
      const saved = await setup.until(`Saved: \`omega chat\` now uses ollama/${LOCAL_MODEL}.`, 60_000);
      expect(saved).toContain(`ollama is running at http://${ollamaHost} (1 model installed).`);
      expect(saved).not.toContain("Nothing stored");
    } finally {
      expect(await setup.close(true)).toBe(0);
    }
    expect(JSON.parse(readFileSync(path.join(machine.omegaHome, "config.json"), "utf8"))).toEqual({ _configVersion: 1, backend: "ollama", model: LOCAL_MODEL });
    expect(existsSync(path.join(machine.omegaHome, "connect.json"))).toBe(false);

    // The next plain `omega chat` asks nothing any more: the row below names the model before anything is typed.
    const chat = new TerminalSession(machine, ["chat", "--trust-directory", "reduced"], 100, 30);
    try {
      const opened = await chat.until("Ask anything", 240_000);
      expect(opened).not.toMatch(/Connect a model|step 1\/6/u);
      const lastRow = (screen: string): string => screen.split("\n").filter((row) => row.trim().length > 0).at(-1) ?? "";
      const named = await chat.untilScreen((screen) => lastRow(screen).includes(LOCAL_MODEL), "the model in the lowest row");
      expect(lastRow(named)).not.toContain("no model");
      await chat.type("hello there");
      await chat.send(ENTER);
      await chat.until(LOCAL_REPLY, 120_000);
      expect(seen).toContain(`model=${LOCAL_MODEL}`);
    } finally {
      await chat.close();
    }
  }, 600_000);

  it.each([[60, 20], [120, 40]])("%ix%i: `/model ollama` binds the running server; `/model together` opens the whole key field on screen", async (cols, rows) => {
    seen.length = 0;
    const machine = freshMachine();
    const session = await chatAtComposer(machine, cols, rows);
    try {
      await submitSlash(session, "/model ollama");
      await session.until(`✓ ${LOCAL_MODEL} answers`, 60_000);
      expect(seen).toContain("GET /api/tags");
      await submitSlash(session, "/model together");
      await session.until("A key of Together AI");
      // The screen once the field is drawn whole (the hint is its last row), not after a fixed pause.
      const field = await session.untilScreen((screen) => screen.includes("A key of Together AI") && flat(screen).includes("Esc back"), "the whole key field on screen");
      expect(field).toContain("It stays hidden");
      expect(flat(field)).toContain("Enter saves · Esc back");
      await session.send(ESC);
      await session.until("no key saved — the model is unchanged.");
    } finally {
      await session.close();
    }
  }, 600_000);

  it("s47: with OPENAI_API_KEY set and not taken, nothing calls the key ready, and a message waits for a model", async () => {
    // Not secret-shaped: a test value, built from parts.
    const value = ["sk", "dummy", "not", "a", "real", "key", "0000"].join("-");
    const machine = freshMachine({ OPENAI_API_KEY: value });
    const session = new TerminalSession(machine, ["chat", "--trust-directory", "reduced"], 80, 24);
    try {
      await session.until(/Esc no|❯ Use it/u, 240_000);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await session.send(ESC, 1000);
      await session.until("Connect a model", 60_000);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await session.send(ESC, 1000);
      const box = await session.until("First connect a model");
      expect(box).not.toMatch(/OpenAI is (?:ready|connected)/u);
      expect(box).toContain("no model yet");
      await session.type("hi");
      await session.send(ENTER);
      const reply = await session.until("Your message is kept", 60_000);
      expect(reply).not.toContain("Echo:");
      expect(reply).not.toContain(value);
    } finally {
      await session.close();
    }
  }, 600_000);
});

/** Ruling 717: assert the CURRENT screen, never a highlighted row left in scrollback. */
describe.skipIf(process.platform === "win32")("/model refresh in a real terminal", () => {
  it("answers in the transcript and opens no picker; with the refresh switched off it sends no request", async () => {
    // freshMachine sets OMEGA_MODELS_DEV_REFRESH=0, the same switch as OMEGA_OFFLINE=1 for the model list.
    const session = await chatAtComposer(freshMachine(), 120, 40);
    try {
      await submitSlash(session, "/model refresh");
      const screen = await session.until("model list not refreshed: offline mode", 60_000);
      expect(screen).not.toContain("Choose a model");
      expect(screen).not.toContain("Unknown model");
    } finally {
      await session.close();
    }
  }, 600_000);
});

describe.skipIf(process.platform === "win32")("the list of models fits the terminal", () => {
  it.each([24, 20, 60])("80x%i: title, mark and hint stay visible from the first line to the last one and back", async (rows) => {
    const machine = freshMachine();
    await new OmegaConnectStore({ dir: machine.omegaHome }).setCredential({ vendor: "openai", authMode: "apiKey", secret: new RedactedSecret("placeholder-value") });
    const session = await chatAtComposer(machine, 80, rows);
    try {
      await submitSlash(session, "/model");
      // The lines name their provider once the local server has answered too: the walk begins when no line changes any more.
      let screen = await session.untilScreen((shown) => markedLine(shown)?.includes("OpenAI") === true, "the list of models drawn whole");
      const last = "Connect another account or service"; // the last one of these; the line for the speed below it is reached with Down only
      const lines = [markedLine(screen)!];
      expect(lines[0]).toMatch(/ now$/u);
      while (lines.at(-1) !== last && lines.length < 300) {
        expect(screen).toContain(last);
        screen = await moveInList(session, DOWN, lines.at(-1)!);
        lines.push(markedLine(screen)!);
      }
      expect(lines.at(-1)).toBe(last);
      expect(lines.length).toBeGreaterThan(20);
      expect(new Set(lines).size).toBe(lines.length);
      for (let i = lines.length - 2; i >= 0; i -= 1) {
        expect(markedLine(await moveInList(session, "\u001b[A", lines[i + 1]!))).toBe(lines[i]);
      }
      // Up on the first line goes to the last one, so nothing is far away.
      expect(markedLine(await moveInList(session, "\u001b[A", lines[0]!))).toBe(last);
      await session.send(ESC);
    } finally {
      await session.close();
    }
  }, 600_000);
});
