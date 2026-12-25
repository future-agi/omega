import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { KEYLESS_FALLBACK_SCRIPT_NOTICE } from "../chat/backend-resolution.js";
import { setManagedSettingsSystemPathForTests } from "../chat/managed-settings.js";
import { forgetLocalServerProbes } from "../connect/local-server-probe.js";

/**
 * A one-turn launch with no model connected, on a computer where Ollama runs. The refusal and exit 1 stay for every
 * script; it now names the server and the command, and a person at the terminal is asked. A real HTTP server stands in.
 */
const scratch = mkdtempSync(path.join(tmpdir(), "omega-local-offer-"));
let server: Server;
let installed: string[] = [];
let asked: string[] = [];
/** The model of each chat call. */
let models: unknown[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    let body = "";
    request.on("data", (part: Buffer) => (body += part.toString("utf8")));
    request.on("end", () => {
      if (request.url === "/v1/chat/completions") models.push(JSON.parse(body).model);
      if (request.url === "/api/tags") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ models: installed.map((name) => ({ name })) }));
      } else if (request.url === "/v1/chat/completions" && installed.length > 0) {
        const chunk = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: installed[0], choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          `${chunk({ role: "assistant", content: "hi from ollama" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
        );
      } else {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            error: { message: "model 'llama3.3' not found", type: "not_found_error" },
          }),
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(scratch, { recursive: true, force: true });
});
beforeEach(() => {
  installed = ["qwen3:4b"];
  asked = [];
  models = [];
});
afterEach(() => {
  forgetLocalServerProbes();
  setManagedSettingsSystemPathForTests(undefined);
});

async function launch(
  args: readonly string[],
  options: {
    readonly answer?: string;
    readonly isTty?: boolean;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly questions: number;
}> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const out: string[] = [],
    err: string[] = [];
  let questions = 0;
  const code = await chatCommand(args, {
    stdout: { write: (value: string) => (out.push(value), true) },
    stderr: { write: (value: string) => (err.push(value), true) },
    isTty: options.isTty ?? options.answer !== undefined,
    color: false,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_NO_UPDATE_CHECK: "1",
      OLLAMA_HOST: `127.0.0.1:${(server.address() as AddressInfo).port}`,
      ...options.env,
    },
    // Only the stand-in answers: this computer's own LM Studio must not change what the test sees.
    fetch: (input, init) =>
      String(input).includes(":1234")
        ? Promise.reject(new TypeError("fetch failed"))
        : fetch(input, init),
    workspace: mkdtempSync(path.join(scratch, "ws-")),
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    ...(options.answer !== undefined
      ? {
          readControlLine: async () => {
            questions += 1;
            return options.answer;
          },
        }
      : {}),
  });
  return { code, stdout: out.join(""), stderr: err.join(""), questions };
}

describe("a one-turn launch with no model connected, while Ollama runs", () => {
  it("a script still exits 1 with nothing on stdout, and reads the server, its model and the command", async () => {
    const result = await launch(["hello"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(
      `${KEYLESS_FALLBACK_SCRIPT_NOTICE}\nOllama is running with qwen3:4b. To use it: omega chat --backend ollama "your question"\n`,
    );
    expect(asked).toEqual(["GET /api/tags"]);
  }, 60_000);

  it("--json is never asked, and its command keeps --json", async () => {
    const result = await launch(["--json", "hello"], { answer: "y" });
    expect(result).toMatchObject({ code: 1, stdout: "", questions: 0 });
    expect(result.stderr).toContain('omega chat --backend ollama --json "your question"');
  }, 60_000);

  it("a person who says yes gets the answer from it", async () => {
    const result = await launch(["hello"], { answer: "y" });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.questions).toBe(1);
    expect(result.stdout).toContain("Send this message to Ollama (qwen3:4b) now? [y/N]");
    expect(result.stdout).toContain("hi from ollama");
    expect(result.stdout).toMatch(/continue it: omega chat --session chat-\S+ --backend ollama/u);
  }, 60_000);

  for (const answer of ["", "n", "hello"]) {
    it(`"${answer}" sends nothing and exits 1, as before`, async () => {
      const result = await launch(["hello"], { answer });
      expect(result.code).toBe(1);
      expect(result.questions).toBe(1);
      expect(asked).toEqual(["GET /api/tags"]);
    }, 60_000);
  }

  it("names the model that will answer: the one OMEGA_OLLAMA_MODEL names", async () => {
    installed = ["qwen3:4b", "talker:1b"];
    const env = { OMEGA_OLLAMA_MODEL: "talker:1b" };
    const result = await launch(["hello"], { answer: "y", env });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stderr).toContain("Ollama is running with talker:1b.");
    expect(result.stdout).toContain("Send this message to Ollama (talker:1b) now? [y/N]");
    expect(models).toEqual(["talker:1b"]);
  }, 60_000);

  it("a model in OMEGA_OLLAMA_MODEL that is not installed: says so and asks nothing", async () => {
    const env = { OMEGA_OLLAMA_MODEL: "talker:1b" };
    const result = await launch(["hello"], { answer: "y", env });
    expect(result).toMatchObject({ code: 1, questions: 0 });
    expect(result.stderr).toContain(
      "talker:1b is not installed on Ollama (local) (installed: qwen3:4b): set OMEGA_OLLAMA_MODEL to one of those, or run `ollama pull talker:1b`.",
    );
  }, 60_000);

  it.each([
    ["another provider only", { auth: { allowedProviders: ["openai"] } }, false],
    ["Ollama", { auth: { allowedProviders: ["ollama"] } }, true],
    ["a sign-in in the browser only", { auth: { allowedLoginMethods: ["oauth-browser"] } }, false],
    ["no model of that name", { models: { denylist: ["qwen*"] } }, false],
  ])(
    "company rules that permit %s: named just when the start with its name is permitted",
    async (_rule, rules, permitted) => {
      const file = path.join(mkdtempSync(path.join(scratch, "rules-")), "company.json");
      writeFileSync(file, JSON.stringify(rules));
      setManagedSettingsSystemPathForTests(file);
      const named = await launch(["--backend", "ollama", "hello"]);
      expect(named.code === 0, named.stdout + named.stderr).toBe(permitted);
      const result = await launch(["hello"], { answer: "y" });
      expect(result).toMatchObject({ questions: permitted ? 1 : 0 });
      expect(result.code === 0, result.stderr).toBe(permitted);
      expect(result.stderr.includes("Ollama is running")).toBe(permitted);
    },
    60_000,
  );

  it("a CI run at a terminal is not asked", async () => {
    expect(await launch(["hello"], { answer: "y", env: { CI: "true" } })).toMatchObject({
      code: 1,
      questions: 0,
    });
  }, 60_000);

  it("a server without a model: what to download, no question", async () => {
    installed = [];
    const result = await launch(["hello"], { answer: "y" });
    expect(result).toMatchObject({ code: 1, questions: 0 });
    expect(result.stderr).toMatch(
      /has no models installed: run `ollama pull qwen3:\S+` \(\S+ [GM]B to download, fits the memory of this computer\), then run `omega chat --backend ollama "your question"`\./u,
    );
  }, 60_000);

  it("a model name cannot move the cursor or change colours", async () => {
    installed = ["evil\u001b[31mred:1b"];
    const result = await launch(["hello"], { answer: "n" });
    expect(result.stderr).toContain("Ollama is running with evil\\u001b[31mred:1b.");
    expect(result.stdout + result.stderr).not.toContain("\u001b[31m");
  }, 60_000);

  it("nothing running: the refusal alone", async () => {
    const result = await launch(["hello"], { answer: "y", env: { OLLAMA_HOST: "127.0.0.1:9" } });
    expect(result).toMatchObject({
      code: 1,
      questions: 0,
      stderr: `${KEYLESS_FALLBACK_SCRIPT_NOTICE}\n`,
    });
  }, 60_000);

  it("--backend ollama on a server without a model suggests one that fits, never the default the person did not name", async () => {
    installed = [];
    const result = await launch(["--backend", "ollama", "hello"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('Fix: Ollama has no model named "llama3.3".'); // as in 1.9.0
    expect(result.stderr).toMatch(
      /Cause: Ollama has no model yet\.\n {2}Fix: Download one with `ollama pull qwen3:\S+` \(\S+ [GM]B to download, fits the memory of this computer\), then run this command again\./u,
    );
    expect(result.stderr).not.toContain("ollama pull llama3.3");
    forgetLocalServerProbes(); // the next launch is another process
    const named = await launch(["--backend", "ollama", "--model", "llama3.3", "hello"]);
    expect(named.stderr).toContain("ollama pull llama3.3");
  }, 60_000);
});

/** The built CLI on a terminal of its own; `answer` is typed when the question is on the screen, `early` as soon as it starts. */
const bin = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const driver = String.raw`
import json, os, pty, select, sys, time
early, answer, stdout, *command = sys.argv[1:]
pid, terminal = pty.fork()
if pid == 0:
    if stdout != "terminal": os.dup2(os.open(stdout, os.O_WRONLY | os.O_CREAT, 0o600), 1)
    os.execv(command[0], command)
if early: os.write(terminal, early.encode())
seen, asked, deadline = b"", False, time.monotonic() + 60
while time.monotonic() < deadline:
    if not select.select([terminal], [], [], 0.1)[0]: continue
    try: part = os.read(terminal, 65536)
    except OSError: break
    if not part: break
    seen += part
    if not asked and b"[y/N]" in seen:
        asked = True
        time.sleep(0.5)
        os.write(terminal, answer.encode())
else: os.kill(pid, 9)
code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
print(json.dumps({"code": code, "asked": asked, "text": seen.decode("utf-8", "replace")}))
`;

describe.skipIf(!existsSync(bin) || process.platform === "win32")("at a real terminal", () => {
  async function type(
    answer: string,
    options: { readonly early?: string; readonly stdout?: string; readonly args?: string[] } = {},
  ): Promise<{ readonly code: number; readonly asked: boolean; readonly text: string }> {
    const home = mkdtempSync(path.join(scratch, "home-"));
    const { stdout } = await promisify(execFile)(
      "python3",
      ["-I", "-c", driver, options.early ?? "", answer, options.stdout ?? "terminal"].concat(
        [process.execPath, bin],
        options.args ?? ["chat", "hello"],
      ),
      {
        cwd: home,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: home,
          OMEGA_HOME: path.join(home, ".omega"),
          OMEGA_NO_UPDATE_CHECK: "1",
          OMEGA_TELEMETRY: "0",
          OLLAMA_HOST: `127.0.0.1:${(server.address() as AddressInfo).port}`,
          TERM: "xterm",
        },
      },
    );
    return JSON.parse(stdout) as Awaited<ReturnType<typeof type>>;
  }

  it("the question comes, and y sends the message", async () => {
    const result = await type("y\r");
    expect(result.text).toContain("Send this message to Ollama (qwen3:4b) now? [y/N]");
    expect(result.text).toContain("hi from ollama");
    expect(result.code, result.text).toBe(0);
  }, 90_000);

  it.each([
    ["n", "n\r"],
    ["Enter", "\r"],
    ["Ctrl-C", "\u0003"],
    ["Ctrl-D", "\u0004"],
  ])(
    "%s sends nothing and exits 1",
    async (_name, answer) => {
      expect(await type(answer)).toMatchObject({ code: 1, asked: true });
      expect(asked).toEqual(["GET /api/tags"]);
    },
    90_000,
  );

  it("a y typed before the question is not an answer to it", async () => {
    expect(await type("\r", { early: "y\r" })).toMatchObject({ code: 1, asked: true });
    expect(asked).toEqual(["GET /api/tags"]);
  }, 90_000);

  it("--json and an output that goes to a file are not asked", async () => {
    expect(await type("y\r", { args: ["chat", "--json", "hello"] })).toMatchObject({
      code: 1,
      asked: false,
    });
    expect(await type("y\r", { stdout: path.join(scratch, "out.txt") })).toMatchObject({
      code: 1,
      asked: false,
    });
  }, 90_000);
});
