// How the live chat shows a stream's end state: a factory's own retry wrapper no longer retries
// silently under the HUD-wired one, and a provider decline (content_filter) gets a notice.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createRetryingModelProvider,
  InMemoryMemoryStore,
  withRefusedRetry,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const SKEPTIC_AGENT_IDS = new Set([
  "harness-skeptic",
  "omega-executed-spec-verifier",
  "chat-model-skeptic-verifier",
]);
const SKEPTIC_RESPONSE: ModelResponse = {
  content:
    'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
};

/** Fails the main turn's first `failures` sends with a replay-safe refused connection, then streams `reply`. */
class ScriptedProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  mainAttempts = 0;
  readonly mainRequests: ModelRequest[] = [];
  constructor(
    private readonly reply: ModelResponse,
    private readonly failures = 0,
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    return SKEPTIC_AGENT_IDS.has(request.agent.id) ? SKEPTIC_RESPONSE : this.reply;
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) {
      yield { kind: "model.stream.completed", response: SKEPTIC_RESPONSE };
      return;
    }
    this.mainAttempts += 1;
    this.mainRequests.push(request);
    if (this.mainAttempts <= this.failures) {
      throw Object.assign(new Error("connection refused"), {
        code: "ECONNREFUSED",
        replaySafe: true,
      });
    }
    if (this.reply.content.length > 0)
      yield { kind: "model.stream.delta", content: this.reply.content };
    yield { kind: "model.stream.completed", response: this.reply };
  }
}

function collector(): {
  handlers: TuiEventHandlers;
  messages: TuiMessage[];
  status: Partial<TuiStatus>[];
} {
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => status.push(next),
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  return { handlers, messages, status };
}

const settledTurns = (status: readonly Partial<TuiStatus>[]): number =>
  status.filter((next) => next.busy === false && next.settledTurn === true).length;
const settledTurn = (status: readonly Partial<TuiStatus>[]): boolean => settledTurns(status) > 0;

/** One Chat Completions SSE reply, as the gateway streams it. */
const sseReply = (content: string): Response =>
  new Response(
    `data: ${JSON.stringify({ id: "g1", model: "gw-model", choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

describe("live chat stream outcomes", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    if (controller !== undefined) {
      await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      controller = undefined;
    }
    if (ws !== undefined) {
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      ws = undefined;
    }
  });

  const start = async (provider: ModelProvider): Promise<ReturnType<typeof collector>> => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-stream-outcomes-"));
    const c = collector();
    controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: ws,
    });
    await controller.start(c.handlers);
    return c;
  };

  it("a provider that its factory already wrapped in a retry is retried once, and its short waits need no line", async () => {
    const physical = new ScriptedProvider({ content: "recovered after retries" }, 2);
    // As the gateway factory and createProviderFromModel build it: a budget of 6 with no onRetry.
    const c = await start(
      createRetryingModelProvider(
        physical,
        withRefusedRetry({ maxRetries: 6, baseDelayMs: 1, maxDelayMs: 1 }),
      ),
    );
    controller!.submit("retry me");
    await vi.waitFor(() => expect(settledTurn(c.status)).toBe(true), { timeout: 20_000 });
    expect(physical.mainAttempts).toBe(3);
    const labels = c.status
      .map((next) => next.statusLabel)
      .filter((label): label is string => typeof label === "string");
    // Waits inside the provider's own retry get a line only for a limit, an overload or a wait of a second or more
    // (transport-retry-hud.ts, pausesOf): these took 1 ms.
    expect(
      labels.filter((label) => label.startsWith("↻")),
      labels.join("\n"),
    ).toEqual([]);
  }, 45_000);

  it("a gateway provider built by its factory is retried by the chat's own layer, and the HUD names each retry", async () => {
    ws = await mkdtemp(path.join(tmpdir(), "omega-stream-outcomes-"));
    let mainSends = 0;
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      const serialized = JSON.stringify(
        (JSON.parse(String(init?.body)) as { messages?: unknown }).messages ?? [],
      );
      const verifier =
        serialized.includes("verification-contract extractor") ||
        serialized.includes("ADVERSARIAL VERIFIER");
      if (verifier) return sseReply(String(SKEPTIC_RESPONSE.content));
      mainSends += 1;
      if (mainSends <= 2) {
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return sseReply("gateway recovered");
    }) as typeof fetch;
    const c = collector();
    controller = createLiveTuiController({
      io: {
        provider: new ScriptedProvider({ content: "initial provider" }),
        env: {
          ...process.env,
          OMEGA_HOME: path.join(ws, ".omega-home"),
          OMEGA_BRAIN_DIR: path.join(ws, ".omega-brain"),
          OMEGA_MODEL_BASE_URL: "http://127.0.0.1:1/v1",
          OMEGA_MODEL_API_KEY: "test-gateway-key",
        } as NodeJS.ProcessEnv,
        fetch: fetchImpl,
        memory: new InMemoryMemoryStore(),
        workspace: ws,
      },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: ws,
    });
    await controller.start(c.handlers);
    expect(await controller.switchModel?.("gateway", "gw-model")).toMatchObject({ ok: true });
    controller.submit("retry me through the gateway");
    await vi.waitFor(() => expect(settledTurn(c.status)).toBe(true), { timeout: 20_000 });
    expect(mainSends).toBe(3);
    const labels = c.status
      .map((next) => next.statusLabel)
      .filter((label): label is string => typeof label === "string");
    // A 429 is the provider's limit: each wait for it has its line (turn-retry.ts, formatTransportRetryStatus).
    expect(
      labels.filter((label) => label.startsWith("↻ The provider asks for a pause")),
      labels.join("\n"),
    ).toHaveLength(2);
  }, 45_000);

  it("a reply the content filter cut short is shown with a notice", async () => {
    const c = await start(
      new ScriptedProvider({
        content: "Stub: partial poem",
        decline: { kind: "content_blocked", providerReason: "content_filter" },
      }),
    );
    controller!.submit("write a long poem");
    await vi.waitFor(() => expect(settledTurn(c.status)).toBe(true), { timeout: 20_000 });
    expect(
      c.messages.some((m) => m.role === "assistant" && m.text.includes("Stub: partial poem")),
    ).toBe(true);
    expect(c.messages.filter((m) => m.role === "system").map((m) => m.text)).toContain(
      "The provider's content filter cut this reply short. It may be incomplete.",
    );
  }, 45_000);

  it("a reply the content filter blocked outright says so, and the next turn still runs", async () => {
    const provider = new ScriptedProvider({
      content: "",
      decline: { kind: "content_blocked", providerReason: "content_filter" },
    });
    const c = await start(provider);
    controller!.submit("write a long poem");
    await vi.waitFor(() => expect(settledTurn(c.status)).toBe(true), { timeout: 20_000 });
    const systemTexts = c.messages.filter((m) => m.role === "system").map((m) => m.text);
    expect(systemTexts, JSON.stringify(c.messages)).toContain(
      "The provider's content filter blocked this reply.",
    );
    expect(systemTexts.some((text) => text.startsWith("Message failed"))).toBe(false);
    controller!.submit("try a short haiku instead");
    await vi.waitFor(() => expect(settledTurns(c.status)).toBeGreaterThanOrEqual(2), {
      timeout: 20_000,
    });
    const sent = JSON.stringify(provider.mainRequests.at(-1)?.messages ?? []);
    expect(sent).toContain("write a long poem");
    expect(sent).toContain("try a short haiku instead");
    expect(sent).not.toContain("content filter blocked");
  }, 45_000);
});
