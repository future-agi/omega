/** A Bedrock stream whose connection drops inside the answer is reported like every other provider's. */
import { describe, expect, it } from "vitest";
import {
  createProviderFromModel,
  encodeAwsEventStreamMessage,
  isModelStreamInterruptedError,
  type ModelStreamEvent,
  OmegaRuntime,
  ProviderRegistry,
} from "./index.js";

const event = (type: string, payload: object): Uint8Array =>
  encodeAwsEventStreamMessage({
    headers: { ":message-type": "event", ":event-type": type },
    payload: JSON.stringify(payload),
  });
const text = (value: string): Uint8Array =>
  event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: value } });
const stop = event("messageStop", { stopReason: "end_turn" });
/** The first answer drops after "half", or after its end mark when `stopped`; the next one is whole. */
function setup(
  modelRetry: ConstructorParameters<typeof OmegaRuntime>[0]["modelRetry"],
  stopped = false,
) {
  let sent = 0;
  const provider = createProviderFromModel("bedrock:amazon.nova-lite-v1:0", {
    env: { AWS_BEARER_TOKEN_BEDROCK: "stand-in", AWS_REGION: "us-east-1" },
    retry: false,
    fetch: (async () => {
      sent += 1;
      const cut = sent === 1;
      const frames = cut
        ? [event("messageStart", { role: "assistant" }), text("half"), ...(stopped ? [stop] : [])]
        : [event("messageStart", { role: "assistant" }), text("whole"), stop];
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = frames.shift();
          if (next !== undefined) controller.enqueue(next);
          else if (cut) controller.error(new TypeError("terminated"));
          else controller.close();
        },
      });
      return new Response(body, {
        headers: { "content-type": "application/vnd.amazon.eventstream" },
      });
    }) as unknown as typeof fetch,
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    modelRetry,
  });
  const events: ModelStreamEvent[] = [];
  const agent = { id: "a", name: "A", instructions: "Answer.", model: provider.id };
  const run = () =>
    runtime.run(agent, { input: "hi" }, { onModelStreamEvent: (next) => void events.push(next) });
  return { run, events, sent: () => sent };
}

describe("a Bedrock answer whose connection drops after some text", () => {
  it("fails with a typed cut and is sent once by default", async () => {
    const { run, sent } = setup({ sleep: async () => {} });
    const error: unknown = await run().catch((caught: unknown) => caught);
    expect(isModelStreamInterruptedError(error)).toBe(true);
    expect(error).toMatchObject({ transportCut: true, eventsReceived: 2, api: "bedrock.converse" });
    expect(sent()).toBe(1);
  });
  it("is replaced once by a caller that asks for it", async () => {
    const { run, sent, events } = setup({
      maxRetries: 2,
      resendStreamCutAfterOutput: true,
      sleep: async () => {},
    });
    expect((await run()).content).toBe("whole");
    expect(sent()).toBe(2);
    const reasons = events
      .filter((next) => next.kind === "model.stream.retracted")
      .map((next) => next.metadata?.reason);
    expect(reasons).toEqual(["stream_cut_after_output"]);
  });
  it("is sent once when only the usage after the whole text is missing", async () => {
    const retry = { maxRetries: 2, resendStreamCutAfterOutput: true, sleep: async () => {} };
    const { run, sent } = setup(retry, true);
    await expect(run()).rejects.toThrow("terminated");
    expect(sent()).toBe(1);
  });
});
