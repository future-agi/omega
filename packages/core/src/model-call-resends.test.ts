/**
 * The runtime's own retry and the retry wrapper under it, in a process hardened as the `omega` command hardens itself:
 * an error that names itself nowhere is sent again there too, and the two layers share one count.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  createRetryingModelProvider,
  hardenIntrinsics,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  type ModelProvider,
  OmegaRuntime,
  ProviderRegistry,
} from "./index.js";
import type { RuntimeModelRetryOptions } from "./model-transient-retry.js";

beforeAll(() => void hardenIntrinsics());

type Step = 500 | "cut" | "ok";
const frame = (content: string, finish_reason: string | null = null): Uint8Array =>
  new TextEncoder().encode(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason }] })}\n\n`,
  );
function reply(step: Step): Response {
  if (step === 500) return Response.json({ error: { message: "internal error" } }, { status: 500 });
  const frames = step === "cut" ? [frame("half ")] : [frame("whole"), frame("", "stop")];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = frames.shift();
      if (next !== undefined) controller.enqueue(next);
      else if (step === "ok") controller.close();
      else controller.error(new TypeError("terminated"));
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
/** A provider whose server takes one of `steps` for each request, the last one from then on; `cut` drops after some text. */
function standIn(steps: readonly Step[]): { readonly provider: ModelProvider; sent: number } {
  const server = {
    sent: 0,
    provider: new ChatCompletionsCompatibleProvider({
      id: "stand-in",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      apiKey: "k",
      fetch: (async () =>
        reply(steps[Math.min(server.sent++, steps.length - 1)]!)) as unknown as typeof fetch,
    }),
  };
  return server;
}
async function run(provider: ModelProvider, modelRetry: RuntimeModelRetryOptions) {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    memory: new InMemoryMemoryStore(),
    trace: new InMemoryTraceSink(),
    modelRetry: { ...modelRetry, sleep: async () => {} },
  });
  const agent = { id: "a", name: "A", instructions: "Answer.", model: provider.id };
  return await runtime.run(agent, { input: "hi" }, { onModelStreamEvent: () => {} });
}
const wrapped = (inner: ModelProvider, maxRetries: number): ModelProvider =>
  createRetryingModelProvider(inner, {
    maxRetries,
    sleep: async () => {},
    isAdditionalReplaySafe: () => true,
  });

describe("retry of a model call in a hardened process", () => {
  it("the runtime sends an HTTP 500 again, and stops at its count", async () => {
    const recovering = standIn([500, 500, "ok"]);
    expect((await run(recovering.provider, { maxRetries: 2 })).content).toBe("whole");
    expect(recovering.sent).toBe(3);
    const failing = standIn([500]);
    await expect(run(failing.provider, { maxRetries: 2 })).rejects.toThrow(/500/);
    expect(failing.sent).toBe(3);
  });
  it("the runtime sends an answer cut after some text again once, when asked to", async () => {
    const server = standIn(["cut", "ok"]);
    const output = await run(server.provider, { maxRetries: 1, resendStreamCutAfterOutput: true });
    expect(output.content).toBe("whole");
    expect(server.sent).toBe(2);
  });
  it("an accessor of the error's own still keeps it from being sent again", async () => {
    let sent = 0;
    const provider: ModelProvider = {
      id: "stand-in",
      supports: ["text"],
      generate: async () => {
        sent += 1;
        const error = Object.assign(new Error("failed: 500"), { status: 500 });
        throw Object.defineProperty(error, "name", { get: () => "Error" });
      },
    };
    await expect(run(provider, { maxRetries: 2 })).rejects.toThrow(/500/);
    expect(sent).toBe(1);
  });
});

describe("two retry layers over one model call", () => {
  it.each([
    [["cut", 500, "ok"], 1, 2],
    [["cut", 500, 500, "ok"], 2, 3],
    [["cut", 500], 3, 4],
    [[500], 3, 4],
  ] as const)(
    "%j with a wrapper of %i retries is sent %i times",
    async (steps, maxRetries, sent) => {
      const server = standIn(steps);
      const retry = { maxRetries: 1, resendStreamCutAfterOutput: true };
      await expect(run(wrapped(server.provider, maxRetries), retry)).rejects.toThrow(/500/);
      expect(server.sent).toBe(sent);
    },
  );
  it("the count is the call's own: a later call of the run has all its retries", async () => {
    const server = standIn(["cut", "ok", 500, 500, "ok"]);
    const retrying = wrapped(server.provider, 2);
    const retry = { maxRetries: 1, resendStreamCutAfterOutput: true };
    await run(retrying, retry);
    expect((await run(retrying, retry)).content).toBe("whole");
    expect(server.sent).toBe(5);
  });
});
