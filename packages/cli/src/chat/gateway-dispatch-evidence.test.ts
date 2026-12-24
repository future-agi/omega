/**
 * The chat's Future AGI gateway provider, on both of its wire forms, against a server on this machine: what a failed
 * call says about its send, when the caller asked for it, and that an ordinary call is as it was.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  generateViaStream,
  isOneKeyFailoverForbidden,
  withGatewayDispatchEvidence,
  type ModelRequest,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGatewayChatProvider,
  gatewayTurnCost,
  withGatewayRunBilling,
} from "./gateway-billed-cost.js";

type Answer = number | "whole" | "cut" | "silent" | "reset";
const KEY = ["sk", "agentcc", "stand", "in"].join("-");
const FORMS = ["chat completions", "Anthropic messages"] as const;
type Form = (typeof FORMS)[number];

let server: Server | undefined;
let sends = 0;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) =>
    server === undefined ? resolve() : server.close(() => resolve()),
  );
  server = undefined;
  sends = 0;
});

const sse = (event: Record<string, unknown>): string =>
  `${typeof event.type === "string" ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`;

function answerEvents(form: Form): string[] {
  if (form === "chat completions") {
    const chunk = (delta: object, finish: string | null, more: object = {}): string =>
      sse({
        id: "c",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...more,
      });
    return [
      chunk({ role: "assistant", content: "All of it." }, null),
      `${chunk({}, "stop", { usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }, agentcc_metadata: { cost: 0.25 } })}data: [DONE]\n\n`,
    ];
  }
  const message = {
    id: "m",
    type: "message",
    role: "assistant",
    model: "m",
    content: [],
    usage: { input_tokens: 5, output_tokens: 1 },
  };
  return [
    sse({ type: "message_start", message }) +
      sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    [
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "All of it." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ]
      .map(sse)
      .join(""),
  ];
}

/** Starts the stand-in gateway, which gives every request the same answer, and returns its address. */
async function gateway(form: Form, answer: Answer, dispatched?: string): Promise<string> {
  const evidence = dispatched === undefined ? {} : { "x-agentcc-dispatched": dispatched };
  server = createServer((request, response) => {
    sends += 1;
    request.resume().on("end", () => {
      if (answer === "reset") return void request.socket.destroy();
      if (typeof answer === "number") {
        response.writeHead(answer, {
          "content-type": "application/json",
          "retry-after-ms": "1",
          ...evidence,
        });
        return void response.end(JSON.stringify({ error: { message: "upstream failed" } }));
      }
      response.writeHead(200, { "content-type": "text/event-stream", ...evidence });
      const [first, rest] = answerEvents(form);
      if (answer === "whole") return void response.end(`${first}${rest}`);
      response.write(first!, () => {
        if (answer === "cut") setTimeout(() => request.socket.destroy(), 20);
      });
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

/** An address on which nothing listens. */
async function closedPort(): Promise<string> {
  const base = await gateway("chat completions", 500);
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
  return base;
}

const REQUEST: ModelRequest = {
  agent: { id: "a", name: "A", instructions: "Answer.", model: "gateway", tools: [] },
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  modalities: ["text"],
};

interface CallOptions {
  readonly maxRetries?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly ownServer?: boolean;
}

/** One call: its text, or the error it ended with. */
async function call(
  form: Form,
  baseUrl: string,
  { ownServer, ...options }: CallOptions = {},
): Promise<{ text: string; error?: unknown }> {
  const env = {
    OMEGA_MODEL_BASE_URL: baseUrl,
    OMEGA_MODEL_API_KEY: ownServer === true ? "own-key" : KEY,
    ...(form === "Anthropic messages" ? { OMEGA_ANTHROPIC_NATIVE: "1" } : {}),
  } as NodeJS.ProcessEnv;
  const provider = createGatewayChatProvider(env, "openai/gpt-4o-mini", {
    maxRetries: 1,
    ...options,
  });
  try {
    return { text: String((await generateViaStream(provider, REQUEST, { stream: true })).content) };
  } catch (error) {
    return { text: "", error };
  }
}

/** The same call, asked for its evidence. */
async function evidenced(
  ...args: Parameters<typeof call>
): Promise<{ text: string; error?: unknown }> {
  try {
    return await withGatewayDispatchEvidence(async () => {
      const result = await call(...args);
      if (result.error !== undefined) throw result.error;
      return result;
    });
  } catch (error) {
    return { text: "", error };
  }
}

describe.each(FORMS)("the gateway provider, %s", (form) => {
  describe("a call that asks for the evidence", () => {
    it.each([
      [500, "true"],
      [500, undefined],
      [500, "false, false"],
      [503, "true"],
      [429, undefined],
      ["cut", "true"],
      ["cut", undefined],
      ["reset", undefined],
    ] as const)(
      "%s, dispatched %s: sent once, and no other request may follow",
      async (answer, dispatched) => {
        const { error } = await evidenced(form, await gateway(form, answer, dispatched));
        expect(error).toBeDefined();
        expect(isOneKeyFailoverForbidden(error)).toBe(true);
        expect(sends).toBe(1);
      },
    );

    it.each([500, 503, "cut"] as const)(
      "%s, dispatched false: another request may follow",
      async (answer) => {
        const { error } = await evidenced(form, await gateway(form, answer, "false"));
        expect(error).toBeDefined();
        expect(isOneKeyFailoverForbidden(error)).toBe(false);
      },
    );

    it("a refused connection: nothing was sent, so another request may follow, and the error says what it was", async () => {
      const { error } = await evidenced(form, await closedPort());
      expect(isOneKeyFailoverForbidden(error)).toBe(false);
      expect((error as { cause?: { code?: unknown } }).cause?.code).toBe("ECONNREFUSED");
    });

    it("an answer that goes silent, also without retries: no other request may follow", async () => {
      const { error } = await evidenced(form, await gateway(form, "silent", "true"), {
        maxRetries: 0,
        streamIdleTimeoutMs: 150,
      });
      expect(error).toBeDefined();
      expect(isOneKeyFailoverForbidden(error)).toBe(true);
      expect(sends).toBe(1);
    });

    it("a whole answer is passed on", async () => {
      const base = await gateway(form, "whole", "true");
      expect((await evidenced(form, base)).text).toBe("All of it.");
      expect(sends).toBe(1);
    });

    it("a server of your own is not the gateway: its header says nothing", async () => {
      const { error } = await evidenced(form, await gateway(form, 500, "true"), {
        ownServer: true,
        maxRetries: 0,
      });
      expect(error).toBeDefined();
      expect(isOneKeyFailoverForbidden(error)).toBe(false);
    });
  });

  describe("an ordinary call is as it was", () => {
    it.each([
      [429, "true"],
      [503, "true"],
      [503, undefined],
      ["reset", undefined],
    ] as const)("%s, dispatched %s: sent again", async (answer, dispatched) => {
      const { error } = await call(form, await gateway(form, answer, dispatched));
      expect(sends).toBe(2);
      expect(isOneKeyFailoverForbidden(error)).toBe(false);
    });
  });
});

it("a streamed answer that was asked for its evidence still counts what the gateway billed", async () => {
  const base = await gateway("chat completions", "whole", "true");
  const usage = {};
  await withGatewayRunBilling(async () => {
    await evidenced("chat completions", base);
    return { usage };
  });
  expect(gatewayTurnCost(usage as never)).toEqual({ usd: 0.25 });
});
