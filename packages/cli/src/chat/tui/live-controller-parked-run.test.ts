/** --retry-window in the full screen: the provider goes away behind a finished step, and the run goes on by itself, with its tools. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiMessage, TuiStatus } from "./types.js";

type Answer = (response: ServerResponse) => void;
interface Sent {
  readonly messages: readonly { readonly role: string; readonly content?: unknown }[];
  readonly tools?: readonly unknown[];
}

let home: string;
let server: Server;
let sent: Sent[];
let elsewhere: string[];
let script: Answer[];

const piece = (delta: object, finish: string | null = null): string =>
  `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const stream =
  (...pieces: readonly string[]): Answer =>
  (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`${pieces.join("")}data: [DONE]\n\n`);
  };
const says = (text: string): Answer => stream(piece({ content: text }), piece({}, "stop"));
const runs = (command: string): Answer =>
  stream(
    piece({
      tool_calls: [
        {
          index: 0,
          id: "call_0",
          type: "function",
          function: { name: "shell", arguments: JSON.stringify({ command }) },
        },
      ],
    }),
    piece({}, "tool_calls"),
  );
/** Begins its answer, and the connection breaks. */
const breaksOff =
  (text: string): Answer =>
  (response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(piece({ content: text }), () => setTimeout(() => response.destroy(), 30));
  };
const fails: Answer = (response) => {
  response.writeHead(503, { "content-type": "application/json" });
  response.end(JSON.stringify({ error: { message: "Service Unavailable" } }));
};

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-outage-tui-"));
  [sent, elsewhere, script] = [[], [], []];
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (part: Buffer) => (body += part.toString()));
    request.on("end", () => {
      if (request.method !== "POST") return response.end("{}");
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
    if (["127.0.0.1", "localhost"].includes(url.hostname)) return await real(input, init);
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

/** A number of retries that was typed is spent on the first provider, so a chain to another one is tried only without it. */
async function open(
  flags: readonly string[],
  more: Record<string, string> = {},
  retries: readonly string[] = ["--max-retries", "1"],
) {
  const messages: TuiMessage[] = [],
    statuses: Partial<TuiStatus>[] = [],
    waits: number[] = [];
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    OMEGA_TELEMETRY: "0",
    OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    OMEGA_MODEL: "made-up",
    OMEGA_MODEL_API_KEY: "made-up",
    ...more,
  };
  const controller = createLiveTuiController({
    args: [
      "--backend",
      "gateway",
      "--no-society-auto",
      "--trust-directory",
      "trusted",
      "--full-access",
      ...retries,
      ...flags,
    ],
    workspaceRoot: home,
    io: {
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      env,
      sleep: async (ms) => {
        waits.push(ms);
        await new Promise((done) => setTimeout(done, 5));
      },
    },
  });
  await controller.start({
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => statuses.push(status),
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  });
  await vi.waitFor(
    () => expect(statuses.some(({ sessionReady }) => sessionReady === true)).toBe(true),
    20_000,
  );
  const settled = (ms = 30_000) =>
    vi.waitFor(
      () => expect(statuses.some(({ settledTurn }) => settledTurn === true)).toBe(true),
      ms,
    );
  return { controller, messages, statuses, waits, settled };
}
const effects = (): string[] =>
  existsSync(path.join(home, "effects.txt"))
    ? readFileSync(path.join(home, "effects.txt"), "utf8").trim().split("\n")
    : [];
const text = (messages: readonly TuiMessage[]): string =>
  messages.map((message) => message.text).join("\n");

describe("the full screen, when the provider goes away behind a finished step", () => {
  it("parks the run, says so, and goes on with its tools once the provider is back", async () => {
    script = [
      runs("echo published >> effects.txt"),
      fails,
      fails,
      fails,
      fails,
      fails,
      runs("echo checked >> effects.txt"),
      says("It is published."),
    ];
    const { controller, messages, settled } = await open(["--retry-window", "3600"]);
    controller.submit("publish it");
    await settled();
    expect(effects(), text(messages)).toEqual(["published", "checked"]);
    expect(text(messages)).toMatch(
      /the run is parked at its last finished step and goes on by itself/u,
    );
    expect(text(messages)).toContain("It is published.");
    const goesOn = sent.find((one) =>
      JSON.stringify(one.messages.at(-1)).includes("Do not run a finished command"),
    )!;
    expect(goesOn.tools?.length).toBeGreaterThan(0);
    await controller.shutdown?.();
  }, 60_000);

  it("does not run the finished command again when the model asks for it a second time", async () => {
    script = [
      runs("echo published >> effects.txt"),
      fails,
      fails,
      fails,
      fails,
      runs("echo published >> effects.txt"),
      says("It was published already."),
    ];
    const { controller, messages, settled } = await open(["--retry-window", "3600"]);
    controller.submit("publish it");
    await settled();
    expect(effects(), text(messages)).toEqual(["published"]);
    expect(text(messages)).toContain("It was published already.");
    await controller.shutdown?.();
  }, 60_000);

  it("ends with how long it waited when the provider stays away", async () => {
    script = [runs("echo published >> effects.txt"), fails];
    const { controller, messages, settled } = await open(["--retry-window", "0.2"]);
    controller.submit("publish it");
    await settled();
    expect(text(messages)).toContain("the provider stayed unavailable");
    expect(effects()).toEqual(["published"]);
    await controller.shutdown?.();
  }, 60_000);

  it("does not park without the option", async () => {
    script = [runs("echo published >> effects.txt"), fails];
    const { controller, messages, settled } = await open([]);
    controller.submit("publish it");
    await settled();
    expect(text(messages)).not.toContain("is parked");
    await controller.shutdown?.();
  }, 60_000);
});

const CHAIN = {
  ANTHROPIC_API_KEY: "not-a-real-key",
  OMEGA_BENCH_FAILOVER: "anthropic:claude-opus-4-8",
};
describe("the full screen, when the provider is away at another moment", () => {
  it("waits from the start, and is answered once the provider is back", async () => {
    script = [fails, fails, fails, fails, fails, fails, says("Here I am.")];
    const { controller, messages, settled } = await open(["--retry-window", "3600"]);
    controller.submit("hello");
    await settled();
    expect(text(messages)).toContain("Here I am.");
    expect(sent.length).toBeGreaterThan(5);
    await controller.shutdown?.();
  }, 60_000);

  it("shows each part of an answer once that was cut in the middle", async () => {
    script = [
      breaksOff("The first ha"),
      breaksOff("The first half, "),
      fails,
      fails,
      fails,
      fails,
      says("and the second half."),
    ];
    const { controller, messages, settled } = await open(["--retry-window", "3600"]);
    controller.submit("tell me");
    await settled();
    const answer = messages
      .filter(({ role }) => role === "assistant")
      .map((message) => message.text)
      .join("");
    expect(answer.split("and the second half."), answer).toHaveLength(2);
    expect(answer.split("The first half,").length, answer).toBeLessThanOrEqual(2);
    // Either the text stood and the model was told so, or it was taken back and the whole answer was asked for.
    const wasTold = JSON.stringify(sent.at(-1)!.messages.at(-1)).includes("The first half,");
    expect(answer.includes("The first half,")).toBe(wasTold);
    await controller.shutdown?.();
  }, 60_000);

  it("asks nobody elsewhere in local-only mode while it is parked, although a failover chain names one", async () => {
    script = [
      runs("echo published >> effects.txt"),
      fails,
      fails,
      fails,
      fails,
      fails,
      says("It is published."),
    ];
    const { controller, messages, settled } = await open(["--retry-window", "3600"], {
      ...CHAIN,
      OMEGA_LOCAL_ONLY: "1",
    });
    controller.submit("publish it");
    await settled();
    expect(text(messages)).toContain("is parked");
    expect(text(messages)).toContain("It is published.");
    expect([elsewhere, effects()]).toEqual([[], ["published"]]);
    await controller.shutdown?.();
  }, 60_000);

  it.each([
    ["1", []],
    ["0", ["api.anthropic.com"]],
  ])(
    "with OMEGA_LOCAL_ONLY=%s and such a chain, a provider that stays away is replaced by: %j",
    async (setting, by) => {
      script = [fails];
      const { controller, messages, settled } = await open(
        ["--retry-window", "1"],
        { ...CHAIN, OMEGA_LOCAL_ONLY: setting },
        [],
      );
      controller.submit("hello");
      if (by.length > 0) await vi.waitFor(() => expect(elsewhere).toContain(by[0]), 90_000);
      else await settled(90_000);
      expect([...new Set(elsewhere)], text(messages)).toEqual(by);
      await controller.shutdown?.();
    },
    120_000,
  );
});
