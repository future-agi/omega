import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { refuseEnvKey } from "./unnamed-model.js";

/**
 * Line mode at a real terminal, with no saved provider: the question about a key in the environment, and the first
 * message that leads into setup and is sent afterwards. Both only exist where stdin and stdout are a terminal.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "../../dist/index.js");
const DRIVER = path.resolve(here, "../../scripts/tui-e2e/line_mode_pty.py");
const scratch = mkdtempSync(path.join(tmpdir(), "omega-unnamed-pty-"));

let server: Server;
let baseUrl = "";
let asked: string[] = [];
let keys: string[] = [];
beforeAll(async () => {
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.method !== "POST")
        return void response
          .writeHead(200, { "content-type": "application/json" })
          .end('{"object":"list","data":[]}');
      asked.push(body);
      const key = String(request.headers.authorization ?? request.headers["x-api-key"]);
      keys.push(key.replace("Bearer ", ""));
      if (key.endsWith("503")) return void response.writeHead(503).end("{}");
      if ((JSON.parse(body) as { stream?: boolean }).stream !== true) {
        return void response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "a real answer" },
                finish_reason: "stop",
              },
            ],
          }),
        );
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "a real answer" }, finish_reason: null }] })}\n\n`,
      );
      response.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
      );
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(scratch, { recursive: true, force: true });
});

interface Home {
  readonly home: string;
  readonly ws: string;
}
function newHome(): Home {
  const root = mkdtempSync(path.join(scratch, "case-"));
  const at = { home: path.join(root, "home"), ws: path.join(root, "ws") };
  mkdirSync(at.home);
  mkdirSync(at.ws);
  recordDirectoryTrustDecision({
    workspaceRoot: at.ws,
    decision: "trusted",
    sessionId: "fixture-trusted",
    env: { OMEGA_HOME: path.join(at.home, ".omega") },
  });
  return at;
}

async function drive(
  at: Home,
  steps: unknown[],
  env: Record<string, string> = {},
  args: readonly string[] = ["--no-tui"],
) {
  asked = [];
  keys = [];
  const child = spawn(
    "python3",
    ["-I", DRIVER, CLI, at.ws, at.home, JSON.stringify(steps), JSON.stringify(args)],
    {
      env: {
        PATH: process.env.PATH ?? "",
        LINE_PTY_ENV: JSON.stringify({
          OPENAI_BASE_URL: baseUrl,
          OMEGA_TELEMETRY: "0",
          DO_NOT_TRACK: "1",
          OMEGA_NO_UPDATE_CHECK: "1",
          ...env,
        }),
      },
    },
  );
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  await new Promise((done) => child.on("close", done));
  return {
    ...(JSON.parse(out) as { ok: boolean; failedWait: string | null; transcript: string }),
    asked: [...asked],
    keys: [...keys],
  };
}

const QUESTION = "❯ Use it";
const KEY = { OPENAI_API_KEY: "fake-env-key" };
const EXIT = [
  ["send", "/exit\\r"],
  ["wait", "ended", 20],
];
const memoryFile = (at: Home): string => path.join(at.home, ".omega", "chat-model-choice.json");

describe("line mode at a terminal with nothing saved (real PTY)", () => {
  it("asks once about a key in the environment; Enter uses it, and the next chat does not ask", async () => {
    const at = newHome();
    const first = await drive(
      at,
      [
        ["wait", QUESTION, 60],
        ["sleep", 0.6],
        ["send", "\\r"],
        ["wait", "Omega asks before it", 60],
        ["sleep", 1.5],
        ["send", "hello\\r"],
        ["wait", "a real answer", 30],
        ...EXIT,
      ],
      KEY,
    );
    expect(first.failedWait, first.transcript).toBeNull();
    expect(first.transcript).toContain("Found a key for OpenAI at 127.0.0.1");
    expect(first.transcript).toMatch(/Using OpenAI \(\S+\) with the key in OPENAI_API_KEY\./u);
    expect(first.transcript).not.toContain("fake-env-key");
    expect(readFileSync(memoryFile(at), "utf8")).not.toContain("fake-env-key");
    const second = await drive(
      at,
      [
        ["wait", "Omega asks before it", 60],
        ["sleep", 1.5],
        ["send", "hello\\r"],
        ["wait", "a real answer", 30],
        ...EXIT,
      ],
      KEY,
    );
    expect(second.failedWait, second.transcript).toBeNull();
    expect(second.transcript).not.toContain(QUESTION);
  }, 240_000);

  it("Esc uses nothing and leads to setup; an Enter typed while the chat starts does not answer the question", async () => {
    const at = newHome();
    const run = await drive(
      at,
      [
        ["send", "\\r"],
        ["sleep", 0.3],
        ["send", "\\r"],
        ["wait", QUESTION, 60],
        ["sleep", 1.5],
        ["send", "\\x1b"],
        ["wait", "Connect a model", 60],
      ],
      KEY,
    );
    expect(run.failedWait, run.transcript).toBeNull();
    expect(run.asked).toEqual([]);
    expect(run.transcript).not.toContain("Credentials ready");
    expect(JSON.parse(readFileSync(memoryFile(at), "utf8"))).toMatchObject({
      envKeys: [],
      refusedEnvKeys: ["OPENAI_API_KEY"],
    });
  }, 150_000);

  it("the full screen opens after the question: Enter goes on to the chat, Esc to setup", async () => {
    const yes = await drive(
      newHome(),
      [
        ["wait", QUESTION, 60],
        ["sleep", 0.6],
        ["send", "\\r"],
        ["wait", "asks first", 60], // the chat is ready
        ["sleep", 2],
        ["send", "hello"],
        ["send", "\\r"],
        ["wait", "a real answer", 30],
      ],
      KEY,
      [],
    );
    expect(yes.failedWait, yes.transcript).toBeNull();
    expect(new Set(yes.keys)).toEqual(new Set(["fake-env-key"]));
    const no = await drive(
      newHome(),
      [
        ["wait", QUESTION, 60],
        ["sleep", 0.6],
        ["send", "\\x1b"],
        ["wait", "Connect a model", 60],
      ],
      KEY,
      [],
    );
    expect(no.failedWait, no.transcript).toBeNull();
    expect(no.asked).toEqual([]);
  }, 240_000);

  it("a message sent before the question about the key is sent once the key is used, and only once", async () => {
    const run = await drive(
      newHome(),
      [
        ["send", "explain the project\\r"],
        ["wait", QUESTION, 60],
        ["sleep", 1.5],
        ["send", "\\r"],
        ["wait", "a real answer", 60],
        ["sleep", 2],
        ...EXIT,
      ],
      KEY,
    );
    expect(run.failedWait, run.transcript).toBeNull();
    expect(run.asked).toHaveLength(1);
    expect(JSON.stringify(run.asked)).toContain("explain the project");
  }, 150_000);

  it("a message typed over the question does not say yes with its Enter", async () => {
    const at = newHome();
    const letters = [..."what is in here now please do tell"].flatMap((letter) => [
      ["send", letter],
    ]);
    const run = await drive(
      at,
      [
        ["sleep", 1],
        ...letters,
        ["wait", "Found a key", 30],
        ["send", "a"],
        ["send", "b"],
        ["send", "\\r"],
        ["sleep", 3],
      ],
      KEY,
    );
    expect(run.transcript).toContain(QUESTION);
    expect(existsSync(memoryFile(at))).toBe(false);
    expect(run.asked).toEqual([]);
  }, 150_000);

  it("with no key at all the first message leads into setup and is answered afterwards, never echoed", async () => {
    const at = newHome();
    const run = await drive(at, [
      ["wait", "Omega asks before it", 60],
      ["sleep", 1.5],
      ["send", "what is in this folder\\r"],
      ["wait", "you pay for what you use", 60],
      ["sleep", 0.5],
      ["send", "\\x1b[B"],
      ["sleep", 0.3],
      ["send", "\\x1b[B"],
      ["sleep", 0.3],
      ["send", "\\x1b[B"],
      ["sleep", 0.3],
      ["send", "\\r"],
      ["wait", "Paste your API key", 20],
      ["sleep", 0.5],
      ["send", "fake-typed-key"],
      ["send", "\\r"],
      ["wait", "Whose key is it?", 20],
      ["sleep", 0.5],
      ["send", "openai"],
      ["send", "\\r"],
      ["wait", "a real answer", 90],
      ...EXIT,
    ]);
    expect(run.failedWait, run.transcript).toBeNull();
    expect(run.transcript).not.toContain("Echo:");
    expect(run.asked.some((body) => body.includes("what is in this folder"))).toBe(true);
  }, 240_000);

  it("the offline demo a person asks for says after each answer that it is one", async () => {
    const run = await drive(
      newHome(),
      [
        ["wait", "Omega asks before it", 60],
        ["sleep", 1.5],
        ["send", "hello\\r"],
        ["wait", "Offline demo:", 30],
        ...EXIT,
      ],
      KEY,
      ["--no-tui", "--backend", "echo"],
    );
    expect(run.failedWait, run.transcript).toBeNull();
    expect(run.transcript).toContain("Echo: hello");
    expect(run.transcript).not.toContain(QUESTION);
    expect(run.asked).toEqual([]);
  }, 150_000);
});

describe("--model auto after a no to a key in the environment (real PTY)", () => {
  /** A person who said no to ANTHROPIC_API_KEY, the first one Omega looks for, and saved an OpenAI key when `saved` is given. */
  async function refused(saved?: string): Promise<Home & { env: Record<string, string> }> {
    const at = newHome();
    const OMEGA_HOME = path.join(at.home, ".omega");
    refuseEnvKey({ OMEGA_HOME, ANTHROPIC_API_KEY: "fake-refused" }, "ANTHROPIC_API_KEY");
    if (saved !== undefined)
      await new OmegaConnectStore({ dir: OMEGA_HOME }).setCredential({
        vendor: "openai",
        authMode: "apiKey",
        secret: new RedactedSecret(saved, "unnamed-pty"),
        source: "manual",
      });
    const env = {
      ANTHROPIC_API_KEY: "fake-refused",
      ANTHROPIC_BASE_URL: baseUrl.slice(0, -"/v1".length),
    };
    return { ...at, env };
  }
  const say = (text: string) => [
    ["send", text],
    ["sleep", 0.5],
    ["send", "\\r"],
  ];
  const HARD =
    "refactor the architecture of this distributed system and prove the concurrency design";

  it.each([
    "saved",
    "in a variable they did not refuse",
  ])("both interfaces use the key that is %s, for a short and for a hard question", async (where) => {
    for (const args of [["--no-tui"], []]) {
      const at = await refused(where === "saved" ? "fake-own" : undefined);
      if (where !== "saved") at.env.OPENAI_API_KEY = "fake-own";
      const run = await drive(
        at,
        [
          ["wait", args.length > 0 ? "Omega asks before it" : "Ask anything", 60],
          ["sleep", 3],
          // Without a saved key the full screen opens on setup: closed, as a person does who wants to chat.
          ...(args.length === 0 && where !== "saved" ? [["send", "\\x1b"], ["sleep", 3]] : []),
          ...say("hello"),
          ["wait", "a real answer", 30],
          ["sleep", 2],
          ...say(HARD),
          ["wait", "frontier tier", 30],
          ["sleep", 3], // the stub does not speak the interface this model uses: the request and its key are enough
        ],
        at.env,
        [...args, "--model", "auto"],
      );
      expect([...new Set(run.keys)], run.transcript).toEqual(["fake-own"]);
      expect(run.failedWait, run.transcript).toBeNull();
      expect(run.asked.some((body) => body.includes(HARD))).toBe(true);
    }
  }, 240_000);

  it("with nothing saved no message is sent before a model is connected, and the chat leads there", async () => {
    const line = await refused();
    const run = await drive(
      line,
      [
        ["wait", "Omega asks before it", 60],
        ["sleep", 1.5],
        ...say("what is in this folder"),
        ["wait", "you pay for what you use", 60],
        ["sleep", 0.5],
        ["send", "\\x1b[B"],
        ["sleep", 0.3],
        ["send", "\\x1b[B"],
        ["sleep", 0.3],
        ["send", "\\x1b[B"],
        ["sleep", 0.3],
        ["send", "\\r"],
        ["wait", "Paste your API key", 20],
        ["sleep", 0.5],
        ["send", "fake-typed-key"],
        ["send", "\\r"],
        ["wait", "Whose key is it?", 20],
        ["sleep", 0.5],
        ["send", "openai"],
        ["send", "\\r"],
        ["wait", "a real answer", 90],
      ],
      line.env,
      ["--no-tui", "--model", "auto"],
    );
    expect([...new Set(run.keys)], run.transcript).toEqual(["fake-typed-key"]);
    expect(run.failedWait, run.transcript).toBeNull();
    const screen = await refused();
    const full = await drive(
      screen,
      [
        ["wait", "Connect a model", 60],
        ["sleep", 1],
      ],
      screen.env,
      ["--model", "auto"],
    );
    expect(full.failedWait, full.transcript).toBeNull();
    expect(full.keys).toEqual([]);
  }, 240_000);

  it("no other provider takes over on the refused key when the saved one is down", async () => {
    for (const args of [[], ["--model", "auto"], ["--model", "openai/gpt-4o-mini"]]) {
      const at = await refused("fake-own-503");
      const run = await drive(
        at,
        [["wait", "Ask anything", 60], ["sleep", 3], ...say("hello"), ["sleep", 30]],
        at.env,
        args,
      );
      expect(run.keys.length, run.transcript).toBeGreaterThan(3);
      expect([...new Set(run.keys)]).toEqual(["fake-own-503"]);
    }
  }, 240_000);
});
