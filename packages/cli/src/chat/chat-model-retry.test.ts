/**
 * What a chat sends again when a model call fails, counted in requests that would leave the machine: line mode, `--json`
 * and the full-screen controller, on Bedrock, OpenRouter and Anthropic, each over a stand-in for that provider's stream.
 * The process is hardened as `omega` hardens itself: errors read differently there, and a retry that works in a plain
 * process can stay away in the real command.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  encodeAwsEventStreamMessage,
  hardenIntrinsics,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  type ModelProvider,
  type ModelRequest,
  ModelStreamInterruptedError,
  OmegaRuntime,
  ProviderRegistry,
} from "@omega/core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveBackendProvider } from "../backend-provider.js";
import { chatCommand } from "../chat-command.js";
import { sendOnceAfterText, withLineModelRetry } from "./chat-model-retry.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./tui/types.js";

const PART = "Part of an answer";
const WHOLE = "All of it.";
const MORE = " and more of it";
type Point = "headers" | "start" | "thinking" | "text" | "more text";
/**
 * One reply: a status; a connection reset before any; the whole answer; or a stream that ends cleanly (`end`), by a dropped connection (`drop`) or by
 * going silent (`stall`) after the named point.
 */
type Reply =
  | Refusal
  | 429
  | 500
  | 502
  | 503
  | 504
  | "reset"
  | "whole"
  | `${"end" | "drop" | "stall"} after ${Point}`;
type Refusal = {
  readonly status: number;
  readonly message: string;
  readonly code?: string;
  readonly wait?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly resets_in_seconds?: number;
};
type Frames = Record<"start" | "stop", readonly Uint8Array[]> & {
  readonly thinking?: readonly Uint8Array[];
  text(text: string): Uint8Array;
};

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const aws = (type: string, payload: object): Uint8Array =>
  encodeAwsEventStreamMessage({
    headers: { ":message-type": "event", ":event-type": type },
    payload: JSON.stringify(payload),
  });
const sse = (payload: Record<string, unknown> & { type?: string }): Uint8Array =>
  utf8(
    `${payload.type === undefined ? "" : `event: ${payload.type}\n`}data: ${JSON.stringify(payload)}\n\n`,
  );
const chunk = (delta: object, finish: string | null = null): Uint8Array =>
  sse({
    id: "c",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finish }],
  });

interface Vendor {
  readonly args: readonly string[];
  readonly key: string;
  readonly host: string;
  readonly contentType: string;
  readonly frames: Frames;
}
const VENDORS: Record<"bedrock" | "openrouter" | "anthropic", Vendor> = {
  bedrock: {
    args: ["--backend", "bedrock", "--model", "us.anthropic.claude-sonnet-4-5-20250929-v1:0"],
    key: "AWS_BEARER_TOKEN_BEDROCK",
    host: "bedrock-runtime.us-east-1.amazonaws.com",
    contentType: "application/vnd.amazon.eventstream",
    frames: {
      start: [aws("messageStart", { role: "assistant" })],
      text: (text) => aws("contentBlockDelta", { contentBlockIndex: 0, delta: { text } }),
      stop: [
        aws("messageStop", { stopReason: "end_turn" }),
        aws("metadata", { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }),
      ],
    },
  },
  openrouter: {
    args: ["--backend", "openrouter", "--model", "openai/gpt-4o-mini"],
    key: "OPENROUTER_API_KEY",
    host: "openrouter.ai",
    contentType: "text/event-stream",
    frames: {
      start: [chunk({ role: "assistant", content: "" })],
      thinking: [chunk({ role: "assistant", content: "", reasoning: "Let me see." })],
      text: (content) => chunk({ content }),
      stop: [chunk({}, "stop"), utf8("data: [DONE]\n\n")],
    },
  },
  anthropic: {
    args: ["--backend", "anthropic", "--model", "claude-sonnet-4-5-20250929"],
    key: "ANTHROPIC_API_KEY",
    host: "api.anthropic.com",
    contentType: "text/event-stream",
    frames: {
      start: [
        sse({
          type: "message_start",
          message: {
            id: "m",
            type: "message",
            role: "assistant",
            model: "claude",
            content: [],
            usage: { input_tokens: 5, output_tokens: 1 },
          },
        }),
        sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ],
      thinking: [
        sse({
          type: "message_start",
          message: {
            id: "m",
            type: "message",
            role: "assistant",
            model: "claude",
            content: [],
            usage: { input_tokens: 5, output_tokens: 1 },
          },
        }),
        sse({
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        }),
        sse({
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Let me see." },
        }),
      ],
      text: (text) =>
        sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
      stop: [
        sse({ type: "content_block_stop", index: 0 }),
        sse({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 5 },
        }),
        sse({ type: "message_stop" }),
      ],
    },
  },
};
type VendorName = keyof typeof VENDORS;
const VENDOR_NAMES = Object.keys(VENDORS) as VendorName[];

function respond(vendor: Vendor, reply: Reply, signal: AbortSignal | null | undefined): Response {
  if (typeof reply === "number") {
    const body = { message: "refused", error: { type: "api_error", message: "refused" } };
    return Response.json(body, { status: reply });
  }
  if (typeof reply === "object") {
    const { status, message, code = "error", wait, headers: more, resets_in_seconds } = reply;
    const headers = { ...more, ...(wait === undefined ? {} : { "retry-after": wait }) };
    const error = { type: code, code, message, resets_in_seconds };
    return Response.json({ message, error }, { status, headers });
  }
  if (reply === "reset") {
    const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    throw new TypeError("fetch failed", { cause });
  }
  const { start, thinking, text, stop } = vendor.frames;
  const pending =
    reply === "whole"
      ? [...start, text(WHOLE), ...stop]
      : reply.endsWith("headers")
        ? []
        : reply.endsWith("start")
          ? [...start]
          : reply.endsWith("thinking")
            ? [...thinking!]
            : [...start, text(PART), ...(reply.endsWith("more text") ? [text(MORE)] : [])];
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = pending.shift();
      if (next !== undefined) return controller.enqueue(next);
      if (reply.startsWith("stall"))
        await new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true }),
        );
      if (!reply.startsWith("drop")) return controller.close();
      const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
      controller.error(new TypeError("terminated", { cause }));
    },
  });
  return new Response(body, { headers: { "content-type": vendor.contentType } });
}

const roots: string[] = [];
const controllers: ChatTuiController[] = [];
beforeAll(() => void hardenIntrinsics());
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const controller of controllers.splice(0)) {
    if (controller.shutdown !== undefined) await controller.shutdown();
    else controller.stop();
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** A project and a home of its own, and a provider that gives `replies` in turn (the last one from then on). */
function world(name: VendorName, replies: readonly Reply[]) {
  const vendor = VENDORS[name];
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-chat-resend-"));
  roots.push(root);
  const workspace = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_MODEL_STREAM_IDLE_TIMEOUT_MS", "400");
  vi.stubEnv("OMEGA_MODEL_FIRST_BYTE_TIMEOUT_MS", "400");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    OMEGA_HOME: home,
    [vendor.key]: ["stand", "in", "key"].join("-"),
    AWS_REGION: "us-east-1",
    OMEGA_TELEMETRY: "0",
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
  } as NodeJS.ProcessEnv;
  let sent = 0;
  let lastBody = "";
  const waits: number[] = [];
  const sentAt: number[] = [];
  const fetchStub = (async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(target instanceof Request ? target.url : String(target));
    if (url.host === VENDORS.openrouter.host && env.OMEGA_BENCH_FAILOVER !== undefined)
      return respond(VENDORS.openrouter, "whole", init?.signal);
    if (url.host !== vendor.host || typeof init?.body !== "string")
      return Response.json({ data: [] });
    sent += 1;
    sentAt.push(performance.now());
    lastBody = init.body;
    return respond(vendor, replies[Math.min(sent, replies.length) - 1]!, init.signal);
  }) as typeof fetch;
  vi.stubGlobal("fetch", fetchStub);
  /**
   * Line mode: a one-shot run, or a session that reads `typed`. `isTty` is about its output. Only a `lean` chat prints
   * an answer as it comes; the others print it once it is whole.
   */
  const line = async (
    args: readonly string[],
    typed?: readonly string[],
    isTty = false,
    stdinIsTty?: boolean,
    lean = true,
  ) => {
    let out = "";
    let err = "";
    async function* stdin() {
      yield* typed ?? [];
    }
    const code = await chatCommand(
      [
        ...(typed === undefined ? ["hello"] : []),
        ...vendor.args,
        ...args,
        "--no-tui",
        "--no-onboarding",
        ...(lean ? ["--lean"] : []),
      ],
      {
        stdout: { isTTY: isTty, write: (text: string) => ((out += text), true) },
        stderr: { write: (text: string) => ((err += text), true) },
        ...(typed !== undefined ? { stdin: stdin() } : {}),
        isTty,
        ...(stdinIsTty !== undefined ? { stdinIsTty } : {}),
        workspace,
        fetch: fetchStub,
        sleep: async (ms) => void waits.push(ms),
        env,
      },
    );
    return { code, out, err };
  };
  const fullScreen = async (args: readonly string[]) => {
    const messages: string[] = [];
    let live = "";
    let busy = false;
    const handlers: TuiEventHandlers = {
      // As the screen does it (tui/state.ts): a message leaves the streamed text, settles it above itself or drops it.
      onMessage: (message) => {
        const effect = message.liveStream ?? (message.role === "assistant" ? "discard" : "keep");
        if (effect === "fold" && live.trim().length > 0) messages.push(live);
        if (effect !== "keep") live = "";
        messages.push(message.text);
      },
      onStreamDelta: (text) => void (live += text),
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (status) => {
        if (status.busy !== undefined) busy = status.busy;
      },
      onApproval: () => {},
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    const controller = createLiveTuiController({
      io: { memory: new InMemoryMemoryStore(), workspace, fetch: fetchStub, env },
      args: [...vendor.args, ...args, "--no-society-auto", "--lean"],
      workspaceRoot: workspace,
    });
    controllers.push(controller);
    await controller.start(handlers);
    controller.submit("hello");
    await vi.waitFor(() => expect(busy).toBe(true), { timeout: 10_000 });
    await vi.waitFor(() => expect(busy).toBe(false), { timeout: 40_000 });
    return { code: 0, out: messages.join("\n") };
  };
  /** One run of an agent on the provider `omega run` and the other commands with `--backend` resolve. */
  const command = async (args: readonly string[]) => {
    for (const [name, value] of Object.entries(env))
      if (value !== undefined) vi.stubEnv(name, value);
    const resolved = await resolveBackendProvider([...vendor.args, ...args], env);
    if (!resolved.ok) throw new Error(resolved.message);
    const { provider } = resolved;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      memory: new InMemoryMemoryStore(),
      trace: new InMemoryTraceSink(),
    });
    const agent = { id: "one-run", name: "One run", instructions: "Answer.", model: provider.id };
    return await runtime.run(agent, { input: "hello" });
  };
  return {
    env,
    line,
    fullScreen,
    command,
    waits,
    sentAt,
    sent: () => sent,
    lastBody: () => lastBody,
  };
}
const LINE_SURFACES = {
  "line mode": (chat: ReturnType<typeof world>, args: readonly string[]) => chat.line(args),
  "--json": (chat: ReturnType<typeof world>, args: readonly string[]) =>
    chat.line([...args, "--json"]),
};
const times = (text: string, part: string): number => text.split(part).length - 1;

const CUT_AFTER_TEXT = ["end after text", "drop after text", "stall after text"] as const;

describe("a script asks again for an answer that broke off part-way", { timeout: 60_000 }, () => {
  // Bedrock is asked once: chat/bedrock-chat.test.ts.
  for (const vendor of VENDOR_NAMES.filter((name) => name !== "bedrock"))
    for (const [surface, ask] of Object.entries(LINE_SURFACES))
      for (const cut of CUT_AFTER_TEXT) {
        it(`${vendor}, ${surface}: ${cut} is sent again up to --max-retries times`, async () => {
          for (const retries of [0, 1, 2]) {
            const chat = world(vendor, [cut]);
            const { code } = await ask(chat, ["--max-retries", String(retries)]);
            expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
            expect(code).toBe(1);
          }
          const chat = world(vendor, [cut, cut, cut, "whole"]);
          const { code, out, err } = await ask(chat, []);
          // Without a number, an answer that goes silent twice in a row ends the message.
          if (cut === "stall after text") {
            expect([chat.sent(), code, out.includes(WHOLE)]).toEqual([2, 1, false]);
            expect(chat.waits.map(Math.round)).toEqual([500]);
            return;
          }
          expect(chat.sent()).toBe(4);
          expect(code).toBe(0);
          expect(out).toContain(WHOLE);
          expect(times(out, PART)).toBe(surface === "--json" ? 0 : 3);
          expect(times(err, "the answer was cut off")).toBe(surface === "--json" ? 0 : 3);
          expect(chat.waits.map(Math.round)).toEqual([500, 1_000, 2_000]);
        });

        it(`${vendor}, ${surface}: ${cut} shares one count and its waits with refused requests`, async () => {
          for (const replies of [
            [503, cut, 500],
            [cut, 503],
            ["end after headers", ...(cut === "stall after text" ? [cut] : [cut, cut]), 500],
          ] as const) {
            const chat = world(vendor, replies);
            expect((await ask(chat, [])).code).toBe(1);
            // An answer that went silent comes on top of the default count.
            // So does an empty answer, as in 1.9.0.
            const free =
              Number(cut === "stall after text") + Number(replies[0] === "end after headers");
            expect(chat.sent(), replies.join(", then ")).toBe(4 + free);
            expect(chat.waits.slice(0, 3).map(Math.round)).toEqual([500, 1_000, 2_000]);
          }
        });
      }

  for (const vendor of VENDOR_NAMES.filter((name) => name !== "bedrock"))
    for (const [surface, ask] of Object.entries(LINE_SURFACES)) {
      const cut = "drop after thinking";
      it(`${vendor}, ${surface}: ${cut}, before any text, is sent again up to --max-retries times`, async () => {
        for (const retries of [0, 1, 2, 3]) {
          const chat = world(vendor, [cut]);
          const { code } = await ask(chat, ["--max-retries", String(retries)]);
          expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
          expect(code).toBe(1);
        }
        for (const replies of [
          [cut, "whole"],
          [cut, cut, "whole"],
          [cut, cut, cut, "whole"],
          [cut, 503, cut, "whole"],
          [503, cut, 429, "whole"],
          [cut, "drop after text", cut, "whole"],
        ] as const) {
          const chat = world(vendor, replies);
          const { code, out } = await ask(chat, []);
          expect(chat.sent(), replies.join(", then ")).toBe(replies.length);
          expect(code).toBe(0);
          expect(out).toContain(WHOLE);
        }
      });
    }

  for (const vendor of VENDOR_NAMES.filter((name) => name !== "bedrock"))
    it(`${vendor}, a line chat at a terminal: an answer cut before any text is sent again up to --max-retries times`, async () => {
      const cut = "drop after thinking";
      const typed = ["one\n"];
      for (const retries of [0, 1, 2, 3]) {
        const chat = world(vendor, [cut]);
        await chat.line(["--max-retries", String(retries)], typed, true, true);
        expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
      }
      for (const replies of [
        [cut, cut, cut, "whole"],
        [cut, 503, cut, "whole"],
      ] as const) {
        const chat = world(vendor, replies);
        const { out } = await chat.line([], typed, true, true);
        expect(chat.sent(), replies.join(", then ")).toBe(4);
        expect(out).toContain(WHOLE);
      }
      // Text that was printed cannot be taken back.
      const chat = world(vendor, [cut, "drop after text", "whole"]);
      await chat.line([], typed, true, true);
      expect(chat.sent()).toBe(2);
    });

  it("a request that went silent does not use up one of the default tries, only one of a number", async () => {
    const replies = ["stall after headers", 503, 503, 503, "whole"] as const;
    for (const isTty of [false, true]) {
      const chat = world("openrouter", replies);
      const { out } = await chat.line([], ["one\n"], isTty, isTty);
      expect(chat.sent()).toBe(5);
      expect(out).toContain(WHOLE);
      const counted = world("openrouter", replies);
      await counted.line(["--max-retries", "3"], ["one\n"], isTty, isTty);
      expect(counted.sent()).toBe(4);
    }
  });

  it("a script: an answer that went silent after some text does not use up one of the default tries", async () => {
    const stall = "stall after text";
    for (const vendor of ["openrouter", "anthropic"] as const) {
      for (const replies of [
        [503, 503, stall, 503, "whole"],
        [stall, 503, 503, 503, "whole"],
        [503, 503, 503, stall, "whole"],
        ["drop after thinking", 503, 503, stall, "whole"],
      ] as const) {
        const chat = world(vendor, replies);
        const { out } = await chat.line([]);
        expect(chat.sent(), `${vendor}: ${replies.join(", then ")}`).toBe(5);
        expect(out).toContain(WHOLE);
        const counted = world(vendor, replies);
        await counted.line(["--max-retries", "3"]);
        expect(counted.sent()).toBe(4);
      }
    }
  });
  it("an answer that goes silent twice in a row ends the message, as a silence of minutes each time", async () => {
    const stall = "stall after text";
    for (const vendor of ["openrouter", "anthropic"] as const) {
      const silent = world(vendor, [stall]);
      const { err } = await silent.line([]);
      expect(silent.sent(), vendor).toBe(2);
      expect(err).toContain("The provider stopped answering twice");
      const counted = world(vendor, [stall]);
      await counted.line(["--max-retries", "3"]);
      expect(counted.sent(), `${vendor}, a number`).toBe(4);
      for (const between of [503, 429, "drop after text"] as const) {
        const chat = world(vendor, [stall, between, stall, "whole"]);
        expect((await chat.line([])).out, `${vendor}: ${between} in between`).toContain(WHOLE);
        expect(chat.sent()).toBe(4);
      }
    }
  });

  // Anthropic runs its own web search in these chats, and the retry wrapper sends no such request again.
  for (const vendor of ["anthropic", "openrouter"] as const)
    for (const isTty of [false, true])
      it(`${vendor}, ${isTty ? "a line chat at a terminal" : "piped input"}: a request that brought nothing is sent again`, async () => {
        const silent = "stall after headers";
        const ask = async (replies: readonly Reply[], args: readonly string[] = []) => {
          const chat = world(vendor, replies);
          const { out } = await chat.line(args, ["one\n"], isTty, isTty);
          return [chat.sent(), out.includes(WHOLE)];
        };
        expect(await ask([silent, "whole"])).toEqual([2, true]);
        expect(await ask([silent, 503, 503, 503, "whole"])).toEqual([5, true]);
        expect(await ask([503, silent, 503, silent, "whole"])).toEqual([5, true]);
        expect(await ask(["drop after thinking", silent, "whole"])).toEqual([3, true]);
        // Two in a row end the message, as in 1.9.0.
        expect(await ask([silent, silent, "whole"])).toEqual([2, false]);
        for (const retries of [0, 1, 2, 3])
          for (const replies of [[silent], [silent, 503], [503, silent, 503, silent]] as const) {
            const [sent] = await ask(replies, ["--max-retries", String(retries)]);
            expect(sent, `${retries}: ${replies.join(", ")}`).toBeLessThanOrEqual(retries + 1);
          }
        expect(await ask([silent, "whole"], ["--max-retries", "0"])).toEqual([1, false]);
        expect(await ask([silent, "whole"], ["--max-retries", "1"])).toEqual([2, true]);
      });

  it("openrouter, full screen: an answer cut while thinking, then a request that brought nothing: both are asked again", async () => {
    const replies = ["drop after thinking", "stall after headers", "whole"] as const;
    const chat = world("openrouter", replies);
    expect((await chat.fullScreen([])).out).toContain(WHOLE);
    expect(chat.sent()).toBe(3);
    for (const retries of [0, 1]) {
      const counted = world("openrouter", replies);
      await counted.fullScreen(["--max-retries", String(retries)]);
      expect(counted.sent(), `--max-retries ${retries}`).toBeLessThanOrEqual(retries + 1);
    }
  });

  it("a rate limit after a cut answer is waited out as long as the vendor asks, up to a minute", async () => {
    const limited = (wait: string) => ({ status: 429, message: "slow down", wait });
    for (const vendor of ["anthropic", "openrouter"] as const) {
      const chat = world(vendor, ["drop after thinking", limited("4"), "whole"]);
      expect((await chat.line([])).code).toBe(0);
      expect(chat.sent()).toBe(3);
      expect(chat.waits.at(-1)).toBeGreaterThanOrEqual(4_000);
      const tooLong = world(vendor, ["drop after thinking", limited("3600"), "whole"]);
      expect((await tooLong.line([])).code).toBe(1);
      expect(tooLong.sent()).toBe(2);
    }
  });

  it("piped input: each question is asked again on its own", async () => {
    const cut = "drop after text";
    const chat = world("openrouter", [cut, "whole", cut, "whole"]);
    const { code, out } = await chat.line([], ["one\n", "two\n"]);
    expect(code).toBe(0);
    expect(chat.sent()).toBe(4);
    expect(times(out, WHOLE)).toBe(2);
    expect(chat.lastBody()).not.toContain(PART);
  });

  describe("a cut answer from a provider that", () => {
    /** How often a script asks a provider whose every answer breaks off part-way with `error`. */
    async function asked(id: string, error: object = {}, metadata?: ModelRequest["metadata"]) {
      let sends = 0;
      const provider: ModelProvider = {
        id,
        supports: ["text"],
        route: { providerId: id, endpointId: "chat", modelId: "m" },
        generate: async () => ({ content: WHOLE }),
        async *stream() {
          sends += 1;
          yield { kind: "model.stream.delta", content: PART };
          const cut = new ModelStreamInterruptedError(id, "chat.completions", "finish_reason");
          throw Object.assign(cut, error);
        },
      };
      sendOnceAfterText(provider);
      const asking = withLineModelRetry(provider, 3, { script: true, sleep: async () => {} });
      const request = { messages: [], ...(metadata && { metadata }) } as unknown as ModelRequest;
      const read = async () => {
        for await (const _ of asking.stream!(request));
      };
      await expect(read()).rejects.toThrow("the answer is incomplete");
      return sends;
    }
    it("says nothing against it is asked again, up to --max-retries times", async () => {
      expect(await asked("openrouter")).toBe(4);
    });
    it("is the gateway is not asked again: it may have charged for the part", async () => {
      expect(await asked("gateway")).toBe(1);
    });
    it("says the request must not be repeated is not asked again", async () => {
      expect(await asked("openrouter", { replaySafe: false })).toBe(1);
    });
    it("was asked for something that may be done only once is not asked again", async () => {
      expect(await asked("openrouter", {}, { idempotent: false })).toBe(1);
      expect(await asked("openrouter", {}, { idempotent: true })).toBe(4);
    });
  });
  it("a line chat at a terminal keeps the part and does not ask again", async () => {
    const chat = world("openrouter", ["drop after text", "whole"]);
    const { out } = await chat.line([], ["one\n"], true);
    expect(chat.sent()).toBe(1);
    expect(out).toContain(PART);
    expect(out).toContain("The connection dropped before the answer was complete.");
  });

  for (const vendor of ["openrouter", "anthropic"] as const)
    it(`${vendor}, a line chat at a terminal: a cut answer of which nothing was printed is asked for again`, async () => {
      const cut = "drop after more text";
      const ask = async (args: readonly string[], replies: readonly Reply[], sent: number) => {
        const chat = world(vendor, replies);
        const { out } = await chat.line(args, ["one\n"], true, true, false);
        const what = [...args, ...replies].join(" ");
        expect(chat.sent(), what).toBe(sent);
        expect(times(out, WHOLE), what).toBe(replies[sent - 1] === "whole" ? 1 : 0);
        expect(out, what).not.toContain(PART);
      };
      await ask([], [cut, "whole"], 2);
      await ask([], [cut, 503, cut, "whole"], 4);
      await ask([], [cut], 4);
      await ask(["--max-retries", "0"], [cut, "whole"], 1);
      await ask(["--max-retries", "1"], [cut, "whole"], 2);
      await ask(["--max-retries", "1"], [cut, cut, "whole"], 2);
    });

  for (const [ends, stdoutIsTty, stdinIsTty, sent] of [
    ["typed at a terminal, its output in a pipe or a file", false, true, 2],
    ["piped input, shown at a terminal", true, false, 2],
    ["typed and shown at a terminal", true, true, 1],
  ] as const)
    it(`a line chat ${ends}: a cut answer is ${sent === 2 ? "asked for again" : "kept as it is"}`, async () => {
      for (const vendor of ["openrouter", "anthropic"] as const) {
        const chat = world(vendor, ["drop after text", "whole"]);
        const typed = ["one\n"];
        const { out } = await chat.line(["--max-retries", "1"], typed, stdoutIsTty, stdinIsTty);
        expect(chat.sent(), vendor).toBe(sent);
        expect(out.includes(WHOLE), vendor).toBe(sent === 2);
      }
    });

  it("the --json record holds only the whole answer, and --events withdraws the part", async () => {
    const replies = ["drop after more text", "whole"] as const;
    const { out: record } = await world("anthropic", replies).line(["--json"]);
    expect(JSON.parse(record)).toMatchObject({ content: WHOLE });
    expect(record).not.toContain(PART);

    const { out } = await world("anthropic", replies).line(["--json", "--events"]);
    const rows = out
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row) as { type: string });
    const types = rows.map((row) => row.type);
    expect(types.filter((type) => type === "model.retracted")).toHaveLength(1);
    expect(types.filter((type) => type === "run.retry")).toHaveLength(1);
    // Both requests are paid, so both are counted.
    expect(rows.at(-2)).toMatchObject({ type: "turn.completed", usage: { inputTokens: 10 } });
    expect(rows.at(-1)).toMatchObject({ type: "run.finished", output: WHOLE });
  });

  it("when every answer breaks off, the longest part is kept", async () => {
    const chat = world("openrouter", ["drop after more text", "drop after text", "whole"]);
    const { code } = await chat.line(["--max-retries", "1"], ["hello\n", "continue\n"]);
    expect(code).toBe(0); // "continue" was answered
    expect(chat.sent()).toBe(3);
    expect(chat.lastBody()).toContain(PART + MORE);
  });
});

const BEFORE_TEXT = [
  503,
  "reset",
  "end after headers",
  "end after start",
  "drop after start",
] as const;
describe("--max-retries is the most one request is sent again", { timeout: 60_000 }, () => {
  for (const vendor of VENDOR_NAMES)
    for (const [surface, ask] of Object.entries(LINE_SURFACES))
      for (const reply of [500, ...BEFORE_TEXT] as const)
        it(`${vendor}, ${surface}: ${reply}`, async () => {
          for (const retries of [0, 1, 2]) {
            const chat = world(vendor, [reply]);
            const { code } = await ask(chat, ["--max-retries", String(retries)]);
            expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
            expect(code).toBe(1);
          }
          const unset = world(vendor, [reply, reply, reply, "whole"]);
          expect((await ask(unset, [])).out).toContain(WHOLE);
          expect(unset.sent()).toBe(4);
        });
  for (const vendor of VENDOR_NAMES)
    for (const reply of [500, ...BEFORE_TEXT] as const)
      it(`${vendor}, full screen: ${reply}`, async () => {
        for (const retries of [0, 1, 2]) {
          const chat = world(vendor, [reply]);
          await chat.fullScreen(["--max-retries", String(retries)]);
          expect(chat.sent(), `--max-retries ${retries}`).toBe(retries + 1);
        }
        const recovering = world(vendor, [reply, "whole"]);
        expect((await recovering.fullScreen([])).out).toContain(WHOLE);
        expect(recovering.sent()).toBe(2);
      });
  for (const vendor of VENDOR_NAMES)
    for (const reply of [500, ...BEFORE_TEXT] as const)
      it(`${vendor}, a command with --backend: ${reply} is sent once with 0`, async () => {
        const chat = world(vendor, [reply, "whole"]);
        await expect(chat.command(["--max-retries", "0"])).rejects.toThrow();
        expect(chat.sent()).toBe(1);
      });
  for (const vendor of VENDOR_NAMES)
    for (const [surface, ask] of Object.entries(LINE_SURFACES))
      it(`${vendor}, ${surface}: waits the whole 0.5, 1 and 2 seconds, so that a short outage passes`, async () => {
        for (const status of [500, 503, "reset"] as const) {
          const chat = world(vendor, [status]);
          await ask(chat, []);
          expect(chat.waits.map(Math.round), String(status)).toEqual([500, 1_000, 2_000]);
        }
      });
  for (const vendor of VENDOR_NAMES)
    it(`${vendor}, full screen: the tries after a closed connection are spread, so that a restart passes`, async () => {
      const chat = world(vendor, ["reset", "reset", "whole"]);
      expect((await chat.fullScreen([])).out).toContain(WHOLE);
      expect(chat.sent()).toBe(3);
      const [first, second, third] = chat.sentAt as [number, number, number];
      expect(second - first).toBeLessThan(1_500);
      // At least 2 s; a timer may fire a moment early.
      expect(third - second).toBeGreaterThan(1_950);
    });
  for (const reply of ["drop after headers", "drop after start"] as const)
    it(`openrouter, full screen: also after a ${reply}`, async () => {
      const chat = world("openrouter", [reply, "whole"]);
      expect((await chat.fullScreen([])).out).toContain(WHOLE);
      expect(chat.sentAt[1]! - chat.sentAt[0]!).toBeGreaterThan(950);
    });
  it("anthropic, full screen: with its own web tools on, a drop after the headers is sent again too", async () => {
    const chat = world("anthropic", ["drop after headers"]);
    await chat.fullScreen(["--max-retries", "2"]);
    expect(chat.sent()).toBe(3);
  });
  // 1.9.0 sent such a request 16 times, over 22 to 44 s.
  for (const vendor of ["openrouter", "anthropic"] as const)
    for (const [surface, ask] of Object.entries(LINE_SURFACES))
      for (const reply of ["end after headers", "end after start"] as const)
        it(`${vendor}, ${surface}: without a number, ${reply} is sent again for 44 seconds`, async () => {
          const chat = world(vendor, [reply]);
          const { out } = await ask(chat, []);
          expect(chat.sent()).toBe(16);
          expect(chat.waits.slice(0, 3).map(Math.round)).toEqual([500, 1000, 2000]);
          expect(chat.waits).toHaveLength(15);
          expect(Math.round(chat.waits.reduce((sum, ms) => sum + ms, 0))).toBe(44_000);
          if (surface === "line mode") expect(out).toContain("retrying 4/15…");
          const late = world(vendor, [...Array<Reply>(14).fill(reply), 503, "whole"]);
          expect((await ask(late, [])).out).toContain(WHOLE);
          expect(late.sent()).toBe(16);
        });
  for (const vendor of VENDOR_NAMES)
    it(`${vendor}: OMEGA_MODEL_RETRY=off sends a request once, whatever went wrong and whatever number was given`, async () => {
      const surfaces = {
        ...LINE_SURFACES,
        "full screen": (chat: ReturnType<typeof world>, args: readonly string[]) =>
          chat.fullScreen(args),
      };
      for (const [surface, ask] of Object.entries(surfaces))
        for (const [reply, args] of [
          [429, []],
          [503, ["--max-retries", "3", "--retry-window", "30"]],
          ["reset", []],
          ["end after headers", []],
          ["drop after headers", []],
        ] as const) {
          const chat = world(vendor, [reply]);
          chat.env.OMEGA_MODEL_RETRY = "off";
          const { out } = await ask(chat, args);
          expect(chat.sent(), `${surface}, ${reply}`).toBe(1);
          if (surface === "full screen" && reply === 429)
            expect(out).toContain("Fix: wait a minute, then /retry, or switch models with /model.");
        }
    });
  // The numbers in brackets are what 1.9.0 sent, measured with its built CLI.
  for (const vendor of ["openrouter", "anthropic"] as const)
    it(`${vendor}: without a number, an empty answer uses up none of the tries for other failures`, async () => {
      const [no, half] = ["end after headers", "end after text"] as const;
      for (const [sent, replies] of [
        [5, [no, 503]], // (5)
        [5, [no, "drop after headers"]], // (5)
        [16, [503, no]], // (13)
        [16, [503, 503, 503, no]], // (7)
        [8, [no, no, no, no, half]], // (7)
        [9, [no, no, no, no, no, 503]], // (8)
        [12, [...Array<Reply>(8).fill(no), 500]], // (10)
        [5, [503, 429, 500]], // (4): a rate limit is none of the tries
      ] as const) {
        const chat = world(vendor, replies);
        expect((await LINE_SURFACES["--json"](chat, [])).code).toBe(1);
        expect(chat.sent(), replies.join(", then ")).toBe(sent);
        const named = world(vendor, replies);
        await LINE_SURFACES["--json"](named, ["--max-retries", "2"]);
        expect(named.sent(), replies.join(", then ")).toBe(3);
      }
    });
  it("line mode shows each wait and says how often the request was sent", async () => {
    const recovering = await world("openrouter", [500, 503, "whole"]).line([]);
    expect(recovering.out).toMatch(/↻ transient error \(.*500.*\); retrying 1\/3…/u);
    expect(recovering.out).toMatch(/↻ transient error \(.*503.*\); retrying 2\/3…/u);
    expect(recovering.out).toContain("recovered after 2 retries");
    const failing = await world("openrouter", [500]).line(["--max-retries", "1"], ["hello"]);
    expect(failing.out).toContain("retry budget exhausted after 2/2 attempts");
  });
  it("--json --events writes one run.retry record for each resend", async () => {
    const { out } = await world("openrouter", [500, 503, "whole"]).line(["--json", "--events"]);
    const records = out
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row) as { type: string; attempt?: number });
    expect(records.filter((row) => row.type === "run.retry").map((row) => row.attempt)).toEqual([
      2, 3,
    ]);
    expect(records.filter((row) => row.type === "run.started")).toHaveLength(1);
    expect(records.at(-1)).toMatchObject({ type: "run.finished", status: "completed" });
  });
});

const NO_CREDIT: Readonly<Record<string, Refusal>> = {
  "no quota": {
    status: 429,
    code: "insufficient_quota",
    message: "You exceeded your current quota, please check your plan and billing details.",
  },
  "a billing limit": {
    status: 429,
    code: "billing_hard_limit_reached",
    message: "Billing hard limit has been reached",
  },
  "a low balance": { status: 429, message: "Your credit balance is too low to access the API." },
  "used credits": {
    status: 429,
    message:
      "Your team has either used all available credits or reached its monthly spending limit.",
  },
  "no credits": {
    status: 402,
    message: "This request requires more credits, or fewer max_tokens. You can only afford 12.",
  },
};
describe("an account without credit is asked once, and the chat says so at once", {
  timeout: 60_000,
}, () => {
  for (const vendor of VENDOR_NAMES)
    for (const [name, refusal] of Object.entries(NO_CREDIT)) {
      for (const [surface, ask] of Object.entries(LINE_SURFACES))
        it(`${vendor}, ${surface}: ${name}`, async () => {
          const chat = world(vendor, [refusal, "whole"]);
          const { code } = await ask(chat, []);
          expect(chat.sent()).toBe(1);
          expect(chat.waits).toEqual([]);
          expect(code).toBe(1);
        });
      it(`${vendor}, full screen: ${name}`, async () => {
        const chat = world(vendor, [refusal, "whole"]);
        const { out } = await chat.fullScreen([]);
        expect(chat.sent()).toBe(1);
        expect(out).toContain("your provider account is out of credit");
      });
      it(`${vendor}, a command with --backend: ${name}`, async () => {
        const chat = world(vendor, [refusal, "whole"]);
        await expect(chat.command([])).rejects.toThrow();
        expect(chat.sent()).toBe(1);
      });
    }
  for (const surface of ["line mode", "full screen"] as const)
    it(`${surface}: --retry-window waits for a rate limit, not for credit`, async () => {
      const args = ["--max-retries", "1", "--retry-window", "60"];
      const ask = (chat: ReturnType<typeof world>) =>
        surface === "line mode" ? chat.line(args) : chat.fullScreen(args);
      const spent = world("openrouter", [NO_CREDIT["no quota"]!, "whole"]);
      await ask(spent);
      expect(spent.sent()).toBe(1);
      const limited = world("openrouter", [429, 429, 429, "whole"]);
      expect((await ask(limited)).out).toContain(WHOLE);
      expect(limited.sent()).toBe(4);
    });
  it("the fallback model is asked at once", async () => {
    const chat = world("anthropic", [NO_CREDIT["a low balance"]!]);
    chat.env.OPENROUTER_API_KEY = ["stand", "in", "key"].join("-");
    chat.env.OMEGA_BENCH_FAILOVER = "openrouter:openai/gpt-5.5";
    const { out } = await chat.fullScreen([]);
    expect(chat.sent()).toBe(1);
    expect(out).toContain("switched to openrouter (openai/gpt-5.5)");
    expect(out).toContain(WHOLE);
  });
  it("a plain rate limit is still sent again", async () => {
    const chat = world("openrouter", [
      { status: 429, code: "rate_limit_exceeded", message: "Rate limit reached for requests" },
      "whole",
    ]);
    expect((await chat.fullScreen([])).out).toContain(WHOLE);
    expect(chat.sent()).toBe(2);
  });
});

const PLAN_USED_UP: Refusal = {
  status: 429,
  code: "usage_limit_reached",
  message: "The usage limit has been reached",
};
describe("an account whose plan is used up until it resets is asked once", {
  timeout: 60_000,
}, () => {
  for (const vendor of ["openrouter", "anthropic"] as const) {
    for (const [surface, ask] of Object.entries(LINE_SURFACES))
      it(`${vendor}, ${surface}`, async () => {
        const chat = world(vendor, [PLAN_USED_UP, "whole"]);
        const { code, out } = await ask(chat, []);
        expect(chat.sent()).toBe(1);
        expect(chat.waits).toEqual([]);
        expect(out).not.toContain("transient error");
        expect(code).toBe(1);
      });
    it(`${vendor}, full screen`, async () => {
      const chat = world(vendor, [PLAN_USED_UP, "whole"]);
      const { out } = await chat.fullScreen([]);
      expect(chat.sent()).toBe(1);
      expect(out).toMatch(/usage limit has been reached/iu);
    });
    it(`${vendor}, a command with --backend`, async () => {
      const chat = world(vendor, [PLAN_USED_UP, "whole"]);
      await expect(chat.command([])).rejects.toThrow();
      expect(chat.sent()).toBe(1);
    });
  }
  it("the fallback model is asked at once", async () => {
    const chat = world("anthropic", [PLAN_USED_UP]);
    chat.env.OPENROUTER_API_KEY = ["stand", "in", "key"].join("-");
    chat.env.OMEGA_BENCH_FAILOVER = "openrouter:openai/gpt-5.5";
    const { out } = await chat.fullScreen([]);
    expect(chat.sent()).toBe(1);
    expect(out).toContain("switched to openrouter (openai/gpt-5.5)");
    expect(out).toContain(WHOLE);
  });
  for (const surface of ["line mode", "full screen"] as const)
    it(`${surface}: --retry-window waits for the reset`, async () => {
      const args = ["--max-retries", "1", "--retry-window", "60"];
      const chat = world("openrouter", [PLAN_USED_UP, PLAN_USED_UP, PLAN_USED_UP, "whole"]);
      const { out } = await (surface === "line mode" ? chat.line(args) : chat.fullScreen(args));
      expect(out).toContain(WHOLE);
      expect(chat.sent()).toBe(4);
    });
  for (const [name, limit] of Object.entries({
    "a limit per minute": { ...PLAN_USED_UP, message: "Usage limit reached: 10 requests per minute" },
    "a limit whose provider asks for a wait of a second": { ...PLAN_USED_UP, wait: "1" },
    "a limit that resets in a second": { ...PLAN_USED_UP, resets_in_seconds: 1 },
  }))
    it(`${name} is still waited out`, async () => {
      for (const ask of [LINE_SURFACES["line mode"], (chat: ReturnType<typeof world>, args: readonly string[]) => chat.fullScreen(args)]) {
        const chat = world("openrouter", [limit, "whole"]);
        expect((await ask(chat, [])).out).toContain(WHOLE);
        expect(chat.sent()).toBe(2);
      }
    });
});

const QUOTA = "You exceeded your current quota, please check your plan and billing details.";
describe("a spent quota with a wait in the header", { timeout: 60_000 }, () => {
  const surfaces = {
    ...LINE_SURFACES,
    "full screen": (chat: ReturnType<typeof world>, args: readonly string[]) =>
      chat.fullScreen(args),
    "a command with --backend": async (
      chat: ReturnType<typeof world>,
      args: readonly string[],
    ) => ({ code: 0, out: JSON.stringify(await chat.command(args)) }),
  };
  for (const vendor of ["openrouter", "anthropic"] as const)
    for (const [surface, ask] of Object.entries(surfaces)) {
      it(`${vendor}, ${surface}: a wait of seconds is waited out`, async () => {
        const passes = { status: 429, message: QUOTA, wait: "1" };
        const chat = world(vendor, [passes, passes, "whole"]);
        expect((await ask(chat, [])).out).toContain(WHOLE);
        expect(chat.sent()).toBe(3);
      });
      it.each([
        ["the code of an empty account", { code: "insufficient_quota", wait: "1" }],
        ["a quota per day", { code: "GenerateRequestsPerDayPerProject", wait: "1" }],
        ["an hour", { wait: "3600" }],
        ["no wait", {}],
      ])(`${vendor}, ${surface}: %s is asked once`, async (_name, more) => {
        const chat = world(vendor, [{ status: 429, message: QUOTA, ...more }, "whole"]);
        await ask(chat, []).catch(() => undefined);
        expect(chat.sent()).toBe(1);
      });
    }
});

describe("a number named with --max-retries holds for 502, 503 and 504 too", {
  timeout: 60_000,
}, () => {
  const SURFACES = {
    ...LINE_SURFACES,
    "full screen": (chat: ReturnType<typeof world>, args: readonly string[]) =>
      chat.fullScreen(args),
  };
  for (const vendor of VENDOR_NAMES)
    for (const status of [502, 503, 504] as const) {
      for (const [surface, ask] of Object.entries(SURFACES)) {
        if (surface === "full screen" && status !== 503) continue; // it really waits, up to 15 s for five tries
        it(`${vendor}, ${surface}: ${status}`, async () => {
          for (const [named, requests] of [
            [undefined, 4],
            [0, 1],
            [1, 2],
            [5, 6],
          ] as const) {
            const chat = world(vendor, [status]);
            await ask(chat, named === undefined ? [] : ["--max-retries", String(named)]);
            expect(chat.sent(), `--max-retries ${named}`).toBe(requests);
          }
        });
      }
      it(`${vendor}, a command with --backend: ${status}`, async () => {
        for (const named of [0, 1, 5]) {
          const chat = world(vendor, [status]);
          await expect(chat.command(["--max-retries", String(named)])).rejects.toThrow();
          expect(chat.sent(), `--max-retries ${named}`).toBe(named + 1);
        }
      });
    }

  it("a number above the budget of a whole run holds too", async () => {
    const chat = world("openrouter", [503]);
    await chat.line(["--max-retries", "12"]);
    expect(chat.sent()).toBe(13);
  });
});

describe("an answer cut after some text", { timeout: 60_000 }, () => {
  const NOTICE =
    "Connection dropped mid-reply; the partial reply was withdrawn and is being sent again.";
  const CARD = [
    "Message failed: the connection dropped before the answer was complete.",
    'The part shown above is kept. Type "continue" to go on from there, or /retry to ask again.',
  ].join("\n");
  /** Anthropic runs its web tools inside the answer, so a cut one is asked for again only while they are off. */
  const cut = (vendor: VendorName, replies: readonly Reply[]) => {
    vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", "off");
    return world(vendor, replies);
  };
  it("anthropic, full screen: with its own web tools on it is sent once and the part stays", async () => {
    const chat = world("anthropic", ["drop after text", "whole"]);
    const { out } = await chat.fullScreen([]);
    expect(chat.sent()).toBe(1);
    expect(out).toContain(`${PART}\n${CARD}`);
  });
  for (const vendor of VENDOR_NAMES) {
    it(`${vendor}, full screen: one new answer takes its place`, async () => {
      const chat = cut(vendor, ["drop after text", "whole"]);
      const { out } = await chat.fullScreen([]);
      expect(chat.sent()).toBe(2);
      expect(out).toContain(NOTICE);
      expect(times(out, WHOLE)).toBe(1);
      expect(out).not.toContain(PART);
    });
    it(`${vendor}, full screen: with --max-retries 0 it is sent once and the part stays`, async () => {
      const chat = cut(vendor, ["drop after text", "whole"]);
      const { out } = await chat.fullScreen(["--max-retries", "0"]);
      expect(chat.sent()).toBe(1);
      expect(out).toContain(`${PART}\n${CARD}`);
    });
    it(`${vendor}, full screen: an answer that went silent is replaced, not followed`, async () => {
      const chat = cut(vendor, ["stall after text", "whole"]);
      const { out } = await chat.fullScreen([]);
      expect(chat.sent()).toBe(2);
      expect(times(out, WHOLE)).toBe(1);
      expect(out).not.toContain(PART);
    });
    for (const replies of [
      ["drop after more text", "drop after text"],
      ["drop after text", "drop after more text"],
    ] as const)
      it(`${vendor}, full screen: ${replies.join(", then ")} is sent twice and the longer part stays`, async () => {
        const chat = cut(vendor, [...replies, "whole"]);
        const { out } = await chat.fullScreen([]);
        expect(chat.sent()).toBe(2);
        expect(out).toContain(`${PART}${MORE}\n${CARD}`);
        expect(times(out, PART)).toBe(1);
      });
    it(`${vendor}, full screen: the part comes back when the new request is refused`, async () => {
      const chat = cut(vendor, ["drop after text", 500]);
      const { out } = await chat.fullScreen(["--max-retries", "1"]);
      expect(chat.sent()).toBe(2);
      expect(times(out, PART)).toBe(1);
      expect(out).toContain("Message failed");
    });
    it(`${vendor}, line mode: says that the connection dropped and how to go on`, async () => {
      const oneShot = await world(vendor, ["drop after text"]).line([]);
      expect(oneShot.code).toBe(1);
      // Stdout ends as 1.9.0 ended it: a script may look for this text.
      expect(oneShot.out).toMatch(
        /\n {2}✗ The message failed: .+\n {2}Fix: .+, then run this command again\.\n {2}The message is saved in session (\S+)\. After the fix, `omega chat --session \1 .+` reopens it\.(?: Keep .+ set as now\.)?\n/u,
      );
      expect(oneShot.out).not.toContain("The connection dropped");
      expect(oneShot.err).toContain("The connection dropped before the answer was complete.");
      expect(oneShot.err).toMatch(
        /Next: To go on from the part that arrived, run `omega chat --session \S+ .*"continue"`/u,
      );
      const session = await world(vendor, ["drop after text"]).line([], ["hello\n", "/exit\n"]);
      expect(session.out).toContain("Use /retry --json to preview the last request.");
      expect(session.out).not.toContain("The connection dropped");
      const said = session.err.replace(/\s+/gu, " ");
      expect(said).toContain("The connection dropped before the answer was complete.");
      expect(said).toContain('Type "continue" to go on from there, or /retry to ask again.');
      const { out } = await world(vendor, ["drop after text"]).line(["--json"]);
      expect(out).toContain('"kind":"connection-dropped"');
    });
  }
  it("full screen: a cut before any text says so too, and how to ask again", async () => {
    const chat = world("openrouter", ["end after start"]);
    const { out } = await chat.fullScreen(["--max-retries", "0"]);
    expect(chat.sent()).toBe(1);
    expect(out).toContain(`${CARD.split("\n")[0]}\nUse /retry to ask again.`);
  });
  it("the next message of a session goes out with the part that was kept", async () => {
    const chat = world("openrouter", ["drop after text", "whole"]);
    await chat.line([], ["hello\n", "continue\n", "/exit\n"], true);
    expect(chat.sent()).toBe(2);
    expect(chat.lastBody()).toContain(PART);
  });
});
describe("the wait a provider asks for", { timeout: 60_000 }, () => {
  const refused = (wait?: string) => ({
    status: 429,
    message: "Too many requests",
    ...(wait === undefined ? {} : { wait }),
  });
  const FIX = "account is used up for 1 hour. Wait that long, or use another provider with --backend, then run this command again.";
  const OLD = "Wait a minute, then run this command again.";
  it("a script: stdout keeps its text, and stderr names the time", async () => {
    const { code, out, err } = await world("openrouter", [refused("3600")]).line([]);
    expect(code).toBe(1);
    expect(out).toContain(OLD);
    expect(out).not.toContain("1 hour");
    expect(err).toContain(FIX);
    const plain = await world("openrouter", [refused()]).line(["--max-retries", "0"]);
    const noId = (text: string) => text.replace(/chat-[0-9a-f-]{36}/gu, "chat");
    // The command that opens the chat again repeats the option of the start.
    expect(plain.out).toContain(" --max-retries 0");
    expect(noId(out)).toBe(noId(plain.out).replaceAll(" --max-retries 0", ""));
    expect(plain.err).not.toContain("asks to wait");
  });

  it("--json: only the fix names it", async () => {
    const recovery = async (wait?: string) => {
      const { out } = await world("openrouter", [refused(wait)]).line(["--json", "--max-retries", "0"]);
      const row = out.split("\n").find((text) => text.includes('"recovery"')) ?? "{}";
      return (JSON.parse(row) as { recovery: Record<string, unknown> }).recovery;
    };
    const [named, none] = [await recovery("3600"), await recovery()];
    expect(named.fix).toContain("The provider asks to wait 1 hour. Wait that long, then run this command again.");
    expect(none.fix).toContain(OLD);
    expect(Object.keys(named)).toEqual(Object.keys(none));
  });

  it("a wait of the next try is told: in the line at a terminal, on stderr for a script", async () => {
    const replies = [refused("20"), "whole"] as const;
    const script = await world("openrouter", replies).line([]);
    expect(script.out).toMatch(/retrying 1\/\d+…\n/u);
    expect(script.out).not.toContain("waiting");
    expect(script.err).toContain("omega chat: The provider asks for a pause; trying again in 20 s.\n");
    const terminal = await world("openrouter", replies).line([], ["one\n"], true, true);
    expect(terminal.out).toContain("The provider asks for a pause; trying again in 20 s.");
    const unnamed = await world("openrouter", [refused(), "whole"]).line([]);
    expect(unnamed.err).toContain("omega chat: The provider asks for a pause; trying again in 1 s.\n");
    // The own step is longer than what the provider asked for.
    const short = await world("openrouter", [refused("0.1"), "whole"]).line([]);
    expect(short.err).toContain("omega chat: The provider asks for a pause; trying again in 1 s.\n");
  });

  it("a time from the reset of a limit is a guess: it is waited for and not told", async () => {
    const limits = { "x-ratelimit-reset-requests": "120ms", "x-ratelimit-reset-tokens": "6m0s" };
    const reply = { status: 429, message: "Rate limit reached on tokens per min", headers: limits };
    for (const args of [["--max-retries", "0"], [], ["--json", "--max-retries", "0"]]) {
      const { out, err } = await world("openrouter", [reply]).line(args);
      expect(`${out}${err}`).toContain(OLD);
      expect(`${out}${err}`).not.toMatch(/asks to wait|waiting|provider asked/u);
    }
  });
});
describe("full screen: a vendor that answered 429 or a server error and then breaks off", { timeout: 60_000 }, () => {
  // Anthropic runs its web tools inside the answer; such a request is not sent again.
  const own = (replies: readonly Reply[]) => {
    vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", "off");
    return world("anthropic", replies);
  };
  const two = (replies: readonly Reply[]) => {
    const chat = own(replies);
    chat.env.OPENROUTER_API_KEY = ["stand", "in", "key"].join("-");
    chat.env.OMEGA_BENCH_FAILOVER = "openrouter:openai/gpt-5.5";
    return chat;
  };
  const stall = "stall after text";
  it.each([
    [[stall, 429, stall], []],
    [[429, stall], []],
    [[429, "stall after headers"], []],
    [[503, "drop after text"], []],
    [[stall, 429, stall], ["--max-retries", "3"]],
  ] as const)("%j, then the other vendor answers (%j)", async (replies, args) => {
    const chat = two([...replies, "whole"]);
    const { out } = await chat.fullScreen([...args]);
    expect(chat.sent()).toBe(replies.length);
    expect(out).toContain("switched to openrouter (openai/gpt-5.5)");
    expect(times(out, WHOLE)).toBe(1);
    expect(out).not.toContain(PART);
  });
  it("stays when there is no other vendor, or none may be asked any more", async () => {
    const alone = own([429, stall, "whole"]);
    expect((await alone.fullScreen([])).out).toContain(WHOLE);
    expect(alone.sent()).toBe(3);
    const spent = two([429, stall, "whole"]);
    const { out } = await spent.fullScreen(["--max-retries", "0"]);
    expect(spent.sent()).toBe(1);
    expect(out).not.toContain("switched to");
    // The last request that a number allows goes to the other vendor already after the 429.
    const last = two([stall, 429, "whole"]);
    expect((await last.fullScreen(["--max-retries", "2"])).out).toContain(WHOLE);
    expect(last.sent()).toBe(2);
  });
  it("stays when the vendor only went silent, or did once after a 502 or 503", async () => {
    for (const replies of [[stall], [503, stall], [502, "stall after headers"]] as const) {
      const chat = two([...replies, "whole"]);
      const { out } = await chat.fullScreen([]);
      expect(chat.sent()).toBe(replies.length + 1);
      expect(out).not.toContain("switched to");
      expect(times(out, WHOLE)).toBe(1);
    }
  });
});
// A second answer is paid for again, so there is one at most once text was shown. A refused request costs nothing.
describe("full screen: one new answer in all for one that was cut or went silent", {
  timeout: 60_000,
}, () => {
  for (const [replies, sent, answered] of [
    [["stall after text", "drop after text", "whole"], 2, false],
    [["drop after text", "stall after text", "whole"], 2, false],
    [["drop after text", "stall after headers", "whole"], 3, true],
    [["stall after text", 503, "whole"], 3, true],
    [["drop after text", 503, "whole"], 3, true],
    [["stall after headers", "drop after text", "whole"], 3, true],
  ] as const)
    for (const vendor of VENDOR_NAMES)
      it(`${vendor}: ${replies.join(", then ")} is sent ${sent} times`, async () => {
        vi.stubEnv("OMEGA_ANTHROPIC_SERVER_TOOLS", "off");
        const chat = world(vendor, replies);
        const { out } = await chat.fullScreen([]);
        expect(chat.sent()).toBe(sent);
        expect(out.includes(WHOLE)).toBe(answered);
      });
});
