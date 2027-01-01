import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Terminal } from "@xterm/headless";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * From a new computer to the first answer, in a real terminal: the real `omega chat` in a pseudo-terminal, with a new HOME, and model servers on
 * this computer that answer as a proxy does (the ways of OpenAI and of Anthropic, a list of models, streamed answers). A small preload sends
 * every request to a company to the same stand-in, so nothing leaves the machine and no real account is touched.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(here, "../../..");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "screen_pty.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");
const COLS = 100;
const ROWS = 44;

const PROXY_KEY = ["made", "up", "proxy", "key", "0001"].join("-");
const API_KEY = ["sk", "ant", "api03", "MadeUpForThisTest".repeat(5), "AA"].join("-");
const CLAUDE_TOKEN = ["made", "up", "claude", "token"].join("-");
const CODEX_TOKEN = ["made", "up", "codex", "token"].join("-");

interface Asked {
  readonly host: string;
  readonly at: string;
  readonly key: string;
}
const asked: Asked[] = [];
let openAiWay: http.Server;
let anthropicWay: http.Server;
let companies: http.Server;
const roots: string[] = [];

const events = (list: readonly (readonly [string, object])[]): string =>
  list
    .map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    .join("");

/** The answer of a model, in pieces, in the form that the path asks for. */
function streamed(url: string, model: string, text: string): string {
  if (url.endsWith("/messages"))
    return events([
      [
        "message_start",
        {
          message: {
            id: "m",
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 5, output_tokens: 0 },
          },
        },
      ],
      ["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { index: 0, delta: { type: "text_delta", text } }],
      ["content_block_stop", { index: 0 }],
      ["message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }],
      ["message_stop", {}],
    ]);
  if (url.endsWith("/responses")) {
    const item = {
      type: "message",
      id: "i",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    };
    const response = {
      id: "r",
      object: "response",
      status: "completed",
      model,
      output: [item],
      usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
    };
    return events([
      ["response.created", { response: { ...response, status: "in_progress", output: [] } }],
      ["response.output_item.added", { output_index: 0, item: { ...item, content: [] } }],
      [
        "response.output_text.delta",
        { item_id: "i", output_index: 0, content_index: 0, delta: text },
      ],
      ["response.output_item.done", { output_index: 0, item }],
      ["response.completed", { response }],
    ]);
  }
  const chunk = (choice: object, more: object = {}): string =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model, choices: [{ index: 0, ...choice }], ...more })}\n\n`;
  return `${chunk({ delta: { content: text } })}${chunk({ delta: {}, finish_reason: "stop" }, { usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}data: [DONE]\n\n`;
}

/** `paths`: the chat paths it has. `key`: the one it takes; undefined takes every one. */
function modelServer(paths: RegExp, key: string | undefined): http.Server {
  return http.createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += String(part)));
    request.on("end", () => {
      const url = (request.url ?? "").split("?")[0]!;
      const given =
        request.headers.authorization?.replace(/^Bearer /u, "") ??
        String(request.headers["x-api-key"] ?? "");
      const host = String(request.headers["x-real-host"] ?? "own server");
      asked.push({ host, at: `${request.method} ${url}`, key: given });
      const json = (status: number, said: object): void => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(said));
      };
      if (key !== undefined && given !== key) return json(401, { error: { message: "wrong key" } });
      if (request.method === "GET" && url.endsWith("/models"))
        return json(200, {
          object: "list",
          data: [{ id: "claude-opus-5-6" }, { id: "team-model" }],
        });
      if (request.method !== "POST" || !paths.test(url))
        return json(404, { error: { message: "no such path" } });
      const { model } = JSON.parse(body || "{}") as { model?: string };
      if (model === undefined) return json(400, { error: { message: "a model is missing" } });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(streamed(url, model, `PONG from ${host}`));
    });
  });
}
const portOf = (server: http.Server): number => (server.address() as AddressInfo).port;

beforeAll(async () => {
  openAiWay = modelServer(/\/chat\/completions$/u, PROXY_KEY);
  anthropicWay = modelServer(/\/messages$/u, PROXY_KEY);
  companies = modelServer(/\/(?:messages|responses|chat\/completions)$/u, undefined);
  await Promise.all(
    [openAiWay, anthropicWay, companies].map(
      (server) => new Promise<void>((done) => server.listen(0, "127.0.0.1", done)),
    ),
  );
});
afterAll(async () => {
  for (const server of [openAiWay, anthropicWay, companies]) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

interface Machine {
  readonly root: string;
  readonly home: string;
  readonly work: string;
  readonly env: Record<string, string>;
}

function newMachine(): Machine {
  const root = mkdtempSync(path.join(tmpdir(), "omega-connect-pty-"));
  roots.push(root);
  const [home, work, brain, bin, tmp] = ["home", "work", "brain", "bin", "tmp"].map((name) =>
    path.join(root, name),
  ) as [string, string, string, string, string];
  for (const dir of [home, work, brain, bin, tmp]) mkdirSync(dir);
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, name), 0o755);
  }
  const preload = path.join(root, "to-this-computer.mjs");
  writeFileSync(
    preload,
    `const real = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (/^(?:127\\.|localhost$)/.test(url.hostname)) return real(input, init);
  const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set("x-real-host", url.host);
  const { dispatcher: _, ...rest } = init;
  return real("http://127.0.0.1:${portOf(companies)}" + url.pathname, { ...rest, headers });
};\n`,
  );
  return {
    root,
    home,
    work,
    env: {
      PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: brain,
      TMPDIR: `${tmp}/`,
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      OLLAMA_HOST: "127.0.0.1:9",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
    },
  };
}

type Step = readonly [string, ...(string | number)[]];
const paste = (text: string): Step => ["send", `\\x1b[200~${text}\\x1b[201~`];
/** A question takes no key in its first moment: it could have been meant for what stood there before. */
const settled: readonly Step[] = [
  ["quiet", 0.8, 15],
  ["sleep", 1.5],
];
const enter: readonly Step[] = [...settled, ["send", "\\r"]];
const typedLine = (text: string): readonly Step[] => [
  ["send", text],
  ["sleep", 1],
  ["send", "\\r"],
];
const FIRST_SCREEN: readonly Step[] = [
  ["wait", "Do you trust the folder", 150],
  ...enter,
  ["wait", "Connect a model", 60],
  ...settled,
];

/** The screens, in the order of the `mark` steps. The servers answer meanwhile, so this must not block. */
async function play(
  machine: Machine,
  steps: readonly Step[],
): Promise<{ readonly screens: readonly string[]; readonly raw: string }> {
  const spec = {
    argv: [
      process.execPath,
      "--import",
      pathToFileURL(TSX_LOADER).href,
      path.join(CLI_ROOT, "src", "index.ts"),
      "chat",
    ],
    cwd: machine.work,
    env: machine.env,
    cols: COLS,
    rows: ROWS,
    steps,
  };
  const child = spawn("python3", ["-I", DRIVER, JSON.stringify(spec)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  let printed = "";
  child.stdout.on("data", (part) => (printed += String(part)));
  await new Promise((done) => child.on("close", done));
  const { marks, raw, failedWait } = JSON.parse(printed) as {
    marks: number[];
    raw: string;
    failedWait: string | null;
  };
  const bytes = Buffer.from(raw, "base64");
  const terminal = new Terminal({
    cols: COLS,
    rows: ROWS,
    scrollback: 2_000,
    allowProposedApi: true,
  });
  const screens: string[] = [];
  let at = 0;
  const readTo = async (end: number): Promise<string> => {
    await new Promise<void>((done) =>
      terminal.write(new Uint8Array(bytes.subarray(at, end)), done),
    );
    at = end;
    const { active } = terminal.buffer;
    return Array.from(
      { length: ROWS },
      (_, row) => active.getLine(active.baseY + row)?.translateToString(true) ?? "",
    ).join("\n");
  };
  const kinds = steps.filter(([kind]) => kind === "wait" || kind === "mark").map(([kind]) => kind);
  for (const [index, mark] of marks.entries())
    if (kinds[index] === "mark") screens.push(await readTo(mark));
  if (failedWait !== null)
    expect.fail(`"${failedWait}" never came:\n${await readTo(bytes.length)}`);
  terminal.dispose();
  return { screens, raw: bytes.toString("utf8") };
}

/** Every file below a folder, as text. */
function filesBelow(dir: string): readonly (readonly [name: string, text: string])[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(
      (entry) =>
        [entry.name, readFileSync(path.join(entry.parentPath, entry.name), "utf8")] as const,
    );
}

describe.skipIf(process.platform === "win32")(
  "from a new computer to the first answer, in a real terminal",
  () => {
    it.each([
      ["the way of OpenAI", () => openAiWay, "POST /v1/chat/completions"],
      ["only the way of Anthropic", () => anthropicWay, "POST /v1/messages"],
    ])(
      "a proxy that speaks %s: its address pasted on the first card, its key, and it answers",
      async (_way, server, chatPath) => {
        const machine = newMachine();
        asked.length = 0;
        const { screens, raw } = await play(machine, [
          ...FIRST_SCREEN,
          paste(`http://127.0.0.1:${portOf(server())}`),
          ["wait", "The key for", 30],
          ...settled,
          paste(PROXY_KEY),
          ["quiet", 0.8, 10],
          ["mark"],
          ["send", "\\r"],
          ["wait", "Ask anything", 60],
          ...settled,
          ...typedLine("hello"),
          ["wait", "PONG from own server", 60],
          ["quiet", 1, 20],
          ["mark"],
          ...typedLine("/doctor"),
          ["wait", "Every check", 60],
          ["quiet", 1, 20],
          ["mark"],
        ]);
        const [key, answer, doctor] = screens;
        expect(key).toContain("•".repeat(8));
        expect(raw).not.toContain(PROXY_KEY);
        expect(answer).toContain("PONG from own server");
        expect(doctor).toContain("Everything works.");
        expect(asked.some(({ at, key: sent }) => at === chatPath && sent === PROXY_KEY)).toBe(true);
        expect(asked.every(({ host }) => host === "own server")).toBe(true);
        const holders = filesBelow(machine.env.OMEGA_HOME!)
          .filter(([, text]) => text.includes(PROXY_KEY))
          .map(([name]) => name);
        expect(holders).toEqual(["providers.json"]);
      },
      420_000,
    );

    it("an API key pasted on the first card: hidden, tested with its company, and the chat answers", async () => {
      const machine = newMachine();
      asked.length = 0;
      const { screens, raw } = await play(machine, [
        ...FIRST_SCREEN,
        paste(API_KEY),
        ["wait", "Enter saves", 30],
        ["quiet", 0.8, 10],
        ["mark"],
        ...enter,
        ["wait", "Ask anything", 60],
        ...settled,
        ...typedLine("hello"),
        ["wait", "PONG from api.anthropic.com", 60],
        ["quiet", 1, 20],
        ...typedLine("/doctor"),
        ["wait", "Every check", 60],
        ["quiet", 1, 20],
        ["mark"],
      ]);
      const [key, doctor] = screens;
      expect(key).toContain("•".repeat(8));
      expect(key).toContain("Anthropic");
      expect(raw).not.toContain(API_KEY);
      expect(doctor).toContain("Everything works.");
      expect(asked).toContainEqual({
        host: "api.anthropic.com",
        at: "GET /v1/models",
        key: API_KEY,
      });
    }, 420_000);

    it("the logins of Codex and Claude Code are found, one is used, and /login changes to the other", async () => {
      const machine = newMachine();
      const save = (file: string, value: object): void => {
        mkdirSync(path.dirname(path.join(machine.home, file)), { recursive: true });
        writeFileSync(path.join(machine.home, file), JSON.stringify(value), { mode: 0o600 });
      };
      save(".codex/auth.json", {
        auth_mode: "chatgpt",
        tokens: { access_token: CODEX_TOKEN, refresh_token: "none", account_id: "account-1" },
        last_refresh: new Date().toISOString(),
      });
      save(".claude/.credentials.json", {
        claudeAiOauth: {
          accessToken: CLAUDE_TOKEN,
          refreshToken: "none",
          expiresAt: Date.now() + 3_600_000,
          scopes: ["user:inference"],
          subscriptionType: "max",
        },
      });
      asked.length = 0;
      const { screens, raw } = await play(machine, [
        ...FIRST_SCREEN,
        ["mark"],
        ["send", "\\r"],
        ["wait", "Ask anything", 60],
        ...settled,
        ...typedLine("hello"),
        ["wait", "PONG from chatgpt.com", 60],
        ["quiet", 1, 20],
        ...typedLine("/login"),
        ["wait", "Add an account or a key", 30],
        ...enter,
        ["wait", "found on this computer", 30],
        ...settled,
        ["send", "\\x1b[B"],
        ...enter,
        ["wait", "is connected", 60],
        ...enter,
        ["quiet", 1.5, 20],
        ["sleep", 1],
        ...typedLine("hello again"),
        ["wait", "PONG from api.anthropic.com", 60],
        ["quiet", 1, 20],
        ...typedLine("/status"),
        ["wait", "Continue later", 30],
        ["quiet", 1, 20],
        ["mark"],
        ...typedLine("/doctor"),
        ["wait", "Every check", 60],
        ["quiet", 1, 20],
        ["mark"],
      ]);
      const [first, status, doctor] = screens;
      expect(first).toMatch(/❯ Codex login .*your ChatGPT plan/u);
      expect(first).toMatch(/Claude Code login .*your Claude plan/u);
      expect(status).toContain("billed by your plan");
      expect(doctor).toContain("Everything works.");
      expect(asked.some(({ host, key }) => host === "chatgpt.com" && key === CODEX_TOKEN)).toBe(
        true,
      );
      expect(
        asked.some(
          ({ host, at, key }) =>
            host === "api.anthropic.com" && at === "POST /v1/messages" && key === CLAUDE_TOKEN,
        ),
      ).toBe(true);
      for (const secret of [CODEX_TOKEN, CLAUDE_TOKEN]) expect(raw).not.toContain(secret);
    }, 420_000);
  },
);
