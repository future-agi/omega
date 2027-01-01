/** --retry-window in the line chat: the provider goes away in the middle of a turn, and the run goes on by itself. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { chatCommand } from "./chat-command.js";

type Answer = (response: ServerResponse) => void;
interface Sent {
  readonly messages: readonly {
    readonly role: string;
    readonly content?: unknown;
    readonly tool_calls?: unknown;
  }[];
  readonly tools?: readonly unknown[];
}

let home: string;
let server: Server;
let sent: Sent[];
let elsewhere: string[];
let sessionStore: InMemoryDurableRunStore;
/** What the model does with each request, in order; the last one again when there are more. */
let script: Answer[];

const piece = (delta: object, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const says =
  (text: string): Answer =>
  (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`${piece({ content: text })}${piece({}, "stop")}data: [DONE]\n\n`);
  };
const runs =
  (command: string, before = ""): Answer =>
  (response) => {
    const call = {
      index: 0,
      id: "call_0",
      type: "function",
      function: { name: "shell", arguments: JSON.stringify({ command }) },
    };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `${before === "" ? "" : piece({ content: before })}${piece({ tool_calls: [call] })}${piece({}, "tool_calls")}data: [DONE]\n\n`,
    );
  };
const fails =
  (status = 503): Answer =>
  (response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        error: { message: status === 401 ? "invalid api key" : "Service Unavailable" },
      }),
    );
  };
/** Begins its answer, and the connection breaks. */
const breaksOff =
  (text: string): Answer =>
  (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(piece({ content: text }), () => setTimeout(() => response.destroy(), 30));
  };

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-outage-line-"));
  mkdirSync(path.join(home, "work"));
  [sent, elsewhere, script] = [[], [], []];
  sessionStore = new InMemoryDurableRunStore();
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (part: Buffer) => (body += part.toString()));
    request.on("end", () => {
      sent.push(JSON.parse(body) as Sent);
      (script.length > 1 ? script.shift()! : script[0]!)(response);
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.hostname === "127.0.0.1") return await real(input, init);
    if (init?.method === "POST") elsewhere.push(url.host);
    return new Response("{}", { status: 503 });
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(home, { recursive: true, force: true });
});

/** One question, with waits that take no time. */
async function ask(flags: readonly string[], more: Record<string, string> = {}) {
  const said = { out: "", err: "" },
    waits: number[] = [];
  const code = await chatCommand(
    [
      "--backend",
      "gateway",
      "--full-access",
      "--trust-directory",
      "trusted",
      "--max-retries",
      "1",
      ...flags,
      "-p",
      "publish it",
    ],
    {
      stdout: { write: (text: string) => ((said.out += text), true) } as never,
      stderr: { write: (text: string) => ((said.err += text), true) } as never,
      isTty: false,
      color: false,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
        OMEGA_TELEMETRY: "0",
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        OMEGA_MODEL: "made-up",
        OMEGA_MODEL_API_KEY: "made-up",
        ...more,
      },
      workspace: path.join(home, "work"),
      memory: new InMemoryMemoryStore(),
      sessionStore,
      sleep: async (ms) => {
        waits.push(ms);
      },
    },
  );
  return { code, ...said, waits };
}
const effects = (): string[] => {
  const file = path.join(home, "work", "effects.txt");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
};
const lastSent = (): Sent => sent.at(-1)!;

describe("a run whose provider goes away behind a finished step", () => {
  it("goes on from that step with its tools, and does nothing twice", async () => {
    script = [
      runs("echo published >> effects.txt"),
      fails(),
      fails(),
      fails(),
      fails(),
      runs("echo checked >> effects.txt"),
      says("It is published."),
    ];
    const { code, out, err } = await ask(["--retry-window", "3600"]);
    expect(code, err).toBe(0);
    expect(effects()).toEqual(["published", "checked"]);
    expect(out).toContain("It is published.");
    expect(err).toMatch(
      /the run is parked at its last finished step and goes on by itself: next try in/u,
    );
    const goesOn = sent.find(({ messages }) =>
      JSON.stringify(messages.at(-1)).includes("Do not run a finished command"),
    )!;
    expect(goesOn.tools?.length).toBeGreaterThan(0);
    // The chat is saved with what was asked, done and answered, and with nothing of the outage.
    const saved = JSON.stringify(await sessionStore.list());
    expect(saved).toContain("It is published.");
    expect(saved).not.toContain("The model provider was away");
    expect(JSON.stringify(goesOn.messages)).toMatch(
      /"tool_calls".*effects\.txt.*"role":"tool".*exitCode=0.*Do not run a finished command/u,
    ); // the call, its result, and the word to go on
  }, 60_000);

  it("ends as ever without the option", async () => {
    script = [
      runs("echo published >> effects.txt"),
      fails(),
      fails(),
      fails(),
      fails(),
      says("Never asked."),
    ];
    const { code, err } = await ask([]);
    expect(code).not.toBe(0);
    expect(err).not.toContain("is parked");
    expect(effects()).toEqual(["published"]);
  }, 60_000);

  it("does not run the finished command again when the model asks for it a second time", async () => {
    script = [
      runs("echo published >> effects.txt"),
      fails(),
      fails(),
      fails(),
      runs("echo published >> effects.txt"),
      says("It was published already."),
    ];
    const { code, out, err } = await ask(["--retry-window", "3600"]);
    expect(code, err).toBe(0);
    expect(effects()).toEqual(["published"]);
    expect(JSON.stringify(lastSent().messages)).toContain("It was not run again");
    expect(out).toContain("It was published already.");
  }, 60_000);

  it("does not wait for a key that is refused", async () => {
    script = [runs("echo published >> effects.txt"), fails(401)];
    const { code, err } = await ask(["--retry-window", "3600"]);
    expect(code).not.toBe(0);
    expect(err).not.toContain("is parked");
  }, 60_000);

  it("asks nobody elsewhere while it waits in local-only mode, although a key for another provider is there", async () => {
    script = [
      runs("echo published >> effects.txt"),
      fails(),
      fails(),
      fails(),
      fails(),
      says("It is published."),
    ];
    const { code, err } = await ask(["--retry-window", "3600"], {
      OMEGA_LOCAL_ONLY: "1",
      ANTHROPIC_API_KEY: "not-a-real-key",
      OPENAI_API_KEY: "not-a-real-key",
    });
    expect(code, err).toBe(0);
    expect(elsewhere).toEqual([]);
  }, 60_000);
});

describe("a run whose provider is away from the start", () => {
  it("waits and is answered once the provider is back", async () => {
    script = [fails(), fails(), fails(), fails(), fails(), says("Here I am.")];
    const { code, out, err } = await ask(["--retry-window", "3600"]);
    expect(code, err).toBe(0);
    expect(out).toContain("Here I am.");
    expect(sent).toHaveLength(6);
  }, 60_000);
});

describe("a run whose provider goes away in the middle of its answer", () => {
  it("goes on behind the text that was printed, however often it has to ask", async () => {
    script = [
      breaksOff("The first half, "),
      fails(),
      fails(),
      fails(),
      says("and the second half."),
    ];
    const { code, out, err } = await ask(["--retry-window", "3600"]);
    expect(code, err).toBe(0);
    expect(out.split("The first half,"), out).toHaveLength(2);
    expect(out.split("and the second half."), out).toHaveLength(2);
    expect(out.indexOf("and the second half.")).toBeGreaterThan(out.indexOf("The first half,"));
    expect(JSON.stringify(lastSent().messages.at(-1))).toContain("The first half,");
  }, 60_000);

  it("writes the whole answer again for a program, which has read nothing yet", async () => {
    script = [breaksOff("The first half, "), fails(), fails(), fails(), says("The whole answer.")];
    const { code, out, err } = await ask(["--retry-window", "3600", "--json"]);
    expect(code, err).toBe(0);
    expect(out).toContain("The whole answer.");
    expect(out).not.toContain("The first half");
    expect(JSON.stringify(lastSent().messages)).not.toContain("The first half");
  }, 60_000);
});
