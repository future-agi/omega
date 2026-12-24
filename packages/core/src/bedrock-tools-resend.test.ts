/**
 * A Bedrock call that offers tools is sent again after a 502, a 504 or a dropped connection, like one without tools. On a Claude model
 * the tool list ends with a `cachePoint`, which is no tool. An entry that names a tool Bedrock runs itself still keeps
 * the call from being sent again: that tool may have run.
 */
import { describe, expect, it } from "vitest";
import {
  createProviderFromModel,
  defineTool,
  encodeAwsEventStreamMessage,
  type ModelProvider,
  ModelStreamInterruptedError,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
} from "./index.js";
import { trackModelFetch } from "./model-no-send.js";

const event = (type: string, payload: object): Uint8Array =>
  encodeAwsEventStreamMessage({
    headers: { ":message-type": "event", ":event-type": type },
    payload: JSON.stringify(payload),
  });
const dropped = (): Error =>
  new TypeError("terminated", {
    cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
  });
/** The first request fails as `first` says, before any text; every later one is answered. */
function bedrock(first: 502 | 504 | "drop") {
  const bodies: string[] = [];
  const fetchStub = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(String(init?.body));
    const cut = bodies.length === 1;
    if (cut && first !== "drop") return Response.json({ message: "no" }, { status: first });
    const frames: Uint8Array[] = [];
    if (!cut)
      frames.push(
        event("messageStart", { role: "assistant" }),
        event("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "whole" } }),
        event("messageStop", { stopReason: "end_turn" }),
        event("metadata", { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }),
      );
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = frames.shift();
        if (next !== undefined) controller.enqueue(next);
        else if (cut) controller.error(dropped());
        else controller.close();
      },
    });
    return new Response(body, {
      headers: { "content-type": "application/vnd.amazon.eventstream" },
    });
  }) as unknown as typeof fetch;
  return { bodies, fetchStub };
}
const lookup = defineTool({
  name: "lookup",
  description: "Looks a thing up.",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ content: "found" }),
});
async function run(provider: ModelProvider): Promise<unknown> {
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(lookup),
    modelRetry: { maxRetries: 2, sleep: async () => {} },
  });
  const agent = {
    id: "a",
    name: "A",
    instructions: "Answer.",
    model: provider.id,
    tools: ["lookup"],
  };
  return (await runtime.run(agent, { input: "hi" }, { onModelStreamEvent: () => {} })).content;
}

const CLAUDE = "us.anthropic.claude-sonnet-4-5-20250929-v1:0";

describe("a Bedrock call with tools that fails before any text", () => {
  it.each([
    [502, CLAUDE],
    [504, CLAUDE],
    ["drop", CLAUDE],
    [502, "amazon.nova-lite-v1:0"],
    ["drop", "amazon.nova-lite-v1:0"],
  ] as const)("(%s) is sent again on %s, as `omega run` asks", async (first, model) => {
    const { bodies, fetchStub } = bedrock(first);
    const provider = createProviderFromModel(`bedrock:${model}`, {
      env: { AWS_BEARER_TOKEN_BEDROCK: "stand-in", AWS_REGION: "us-east-1" },
      fetch: fetchStub,
      retry: {
        maxRetries: 2,
        resendStreamCutBeforeOutput: true,
        resendGatewayErrorStatus: true,
        sleep: async () => {},
      },
    });
    expect(await run(provider)).toBe("whole");
    expect(bodies).toHaveLength(2);
    const { tools } = (JSON.parse(bodies[1]!) as { toolConfig: { tools: object[] } }).toolConfig;
    expect(tools[0]).toHaveProperty("toolSpec");
    if (model === CLAUDE) expect(tools.at(-1)).toEqual({ cachePoint: { type: "default" } });
  });
  it.each([
    [{ systemTool: { name: "web" } }, 1],
    [{ cachePoint: { type: "default" }, systemTool: { name: "web" } }, 1],
    [{ cachePoint: { type: "default" } }, 3],
  ])("with %j in the tool list is sent %i time(s)", async (entry, times) => {
    let sent = 0;
    const send = trackModelFetch((async () => new Response("")) as unknown as typeof fetch);
    const provider: ModelProvider = {
      id: "stand-in",
      supports: ["text"],
      generate: async () => {
        sent += 1;
        const toolConfig = { tools: [{ toolSpec: { name: "lookup" } }, entry] };
        await send("http://127.0.0.1:9/converse", {
          method: "POST",
          body: JSON.stringify({ toolConfig }),
        });
        const details = { transportCut: true, cause: new TypeError("terminated") };
        throw new ModelStreamInterruptedError("stand-in", "x", "messageStop", undefined, details);
      },
    };
    await expect(run(provider)).rejects.toThrow();
    expect(sent).toBe(times);
  });
});
