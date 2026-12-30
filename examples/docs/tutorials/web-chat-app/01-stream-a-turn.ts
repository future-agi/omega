// Tutorial "Build a web chat app", step 1: POST /chat runs the agent and streams what it does as
// server-sent events: each piece of text as the model writes it, each tool call, then the answer.
import {
  agent,
  createProviderFromModel,
  modelStreamEventToJson,
  runAgent,
  tool,
  type ModelProvider,
  type ModelStreamEvent,
  type ToolDefinition
} from "@future-agi/omega-core";
import { createAppServer, json, listen, openEventStream, readJson, type Handler, type Send } from "./server.ts";

/** The shop's orders. Replace them with your order database. */
export const ORDERS: Record<string, { item: string; status: string; totalUsd: number }> = {
  "A-1042": { item: "Desk lamp", status: "shipped", totalUsd: 42 },
  "A-1043": { item: "Office chair", status: "processing", totalUsd: 180 }
};

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look an order up by its id.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true, risk: "low" },
  execute: ({ orderId }: { orderId: string }) => {
    const order = ORDERS[orderId];
    return order === undefined ? { orderId, error: "No such order." } : { orderId, ...order };
  }
});

export function shopAssistant(model: string, tools: ToolDefinition[] = [lookupOrder]) {
  return agent({
    name: "Shop assistant",
    instructions:
      "You help the customers of an online shop. Look an order up before you answer about it, " +
      "and change an order only when the customer asks. Answer in one or two sentences.",
    model,
    tools
  });
}

/** Forward what the run streams to the page: the text as it is written, and each tool call. */
export function forward(send: Send) {
  return (event: ModelStreamEvent) => {
    if (event.kind === "model.stream.delta" && typeof event.content === "string") {
      send("delta", event.content); // (1)
    } else if (event.kind === "model.stream.tool_call") {
      send("tool", modelStreamEventToJson(event).toolCall); // (2)
    }
  };
}

/** What POST /chat does once the event stream is open. */
export type Turn = (turn: {
  message: string;
  body: Record<string, unknown>;
  send: Send;
  signal: AbortSignal;
}) => Promise<void>;

/** The page's message to the error event. The cause stays in the server's log. */
export const couldNotAnswer = (_error: unknown) => "The agent could not answer.";

export function chatRoute(turn: Turn, explain = couldNotAnswer): Handler {
  return async (req, res) => {
    const body = await readJson(req);
    const message = body?.message;
    if (body === undefined || typeof message !== "string" || message.trim() === "") {
      return json(res, 400, { error: 'Send {"message": "..."}.' }); // (1)
    }
    const send = openEventStream(res);
    const caller = new AbortController();
    res.on("close", () => caller.abort()); // (2)
    try {
      await turn({ message, body, send, signal: caller.signal });
    } catch (error) {
      if (!caller.signal.aborted) {
        console.error(error);
        send("error", { message: explain(error) }); // (3)
      }
    }
    res.end();
  };
}

export function answer(provider: ModelProvider): Turn {
  return async ({ message, send, signal }) => {
    const result = await runAgent(shopAssistant(provider.id), message, {
      providers: [provider],
      run: { signal, onModelStreamEvent: forward(send) } // (1)
    });
    send("done", { content: result.content }); // (2)
  };
}

export async function main(provider = createProviderFromModel("openai:gpt-6-luna"), port = 3000) {
  const server = createAppServer({ "POST /chat": chatRoute(answer(provider)) });
  console.log(`POST ${await listen(server, port)}/chat`);
  return server;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
