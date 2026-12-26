/**
 * What a chat sends again when a model call fails, counted in requests that would leave the machine: line mode, `--json`
 * and the full-screen controller, on Bedrock, OpenRouter and Anthropic, each over a stand-in for that provider's stream.
 * The process is hardened as `omega` hardens itself: errors read differently there, and a retry that works in a plain
 * process can stay away in the real command.
 *
 * The tests are in the `chat-model-retry*.test.ts` files, several so that none runs long: a full-screen chat and a command
 * with `--backend` really wait before each resend. Whoever imports this gets the hardened process and the cleanup, too.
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
  OmegaRuntime,
  ProviderRegistry,
} from "@omega/core";
import { afterEach, beforeAll, expect, vi } from "vitest";
import { resolveBackendProvider } from "../backend-provider.js";
import { chatCommand } from "../chat-command.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./tui/types.js";

export const PART = "Part of an answer";
export const WHOLE = "All of it.";
export const MORE = " and more of it";
type Point = "headers" | "start" | "thinking" | "text" | "more text";
/**
 * One reply: a status; a connection reset before any; the whole answer; or a stream that ends cleanly (`end`), by a dropped connection (`drop`) or by
 * going silent (`stall`) after the named point.
 */
export type Reply =
  | Refusal
  | 429
  | 500
  | 502
  | 503
  | 504
  | "reset"
  | "whole"
  | `${"end" | "drop" | "stall"} after ${Point}`;
export type Refusal = {
  readonly status: number;
  readonly message: string;
  readonly code?: string;
  readonly wait?: string;
  readonly headers?: Readonly<Record<string, string>>;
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
export type VendorName = keyof typeof VENDORS;
export const VENDOR_NAMES = Object.keys(VENDORS) as VendorName[];

function respond(vendor: Vendor, reply: Reply, signal: AbortSignal | null | undefined): Response {
  if (typeof reply === "number") {
    const body = { message: "refused", error: { type: "api_error", message: "refused" } };
    return Response.json(body, { status: reply });
  }
  if (typeof reply === "object") {
    const { status, message, code = "error", wait, headers: more } = reply;
    const headers = { ...more, ...(wait === undefined ? {} : { "retry-after": wait }) };
    return Response.json({ message, error: { type: code, code, message } }, { status, headers });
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
export function world(name: VendorName, replies: readonly Reply[], more: NodeJS.ProcessEnv = {}) {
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
    ...more,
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
    const labels: string[] = [];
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
        if (status.statusLabel !== undefined) labels.push(status.statusLabel);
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
    return { code: 0, out: messages.join("\n"), labels };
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
export const LINE_SURFACES = {
  "line mode": (chat: ReturnType<typeof world>, args: readonly string[]) => chat.line(args),
  "--json": (chat: ReturnType<typeof world>, args: readonly string[]) =>
    chat.line([...args, "--json"]),
};
export const times = (text: string, part: string): number => text.split(part).length - 1;
