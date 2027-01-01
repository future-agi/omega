// Tutorial "Build a web chat app", step 4: a cancel_order tool that never runs until the customer
// says so. The stream carries each approval to the page, and POST /approvals/:id carries the answer
// back: approve, approve with edited arguments, or reject. The run waits, then goes on.
import {
  createProviderFromModel,
  runAgent,
  tool,
  type JsonObject,
  type ModelProvider,
  type ToolApprovalDecision,
  type ToolApprovalHandler
} from "@future-agi/omega-core";
import { chatRoute, forward, lookupOrder, ORDERS, shopAssistant, type Turn } from "./01-stream-a-turn.ts";
import { pageRoutes } from "./02-show-the-page.ts";
import { openThreads, threadOf, threadRoute, type Threads } from "./03-keep-threads.ts";
import { createAppServer, json, listen, readJson, type Handler, type Send } from "./server.ts";

/** Orders cancelled so far, as "<order> <refundTo>". Replace it with your order system. */
export const cancelled: string[] = [];

export const cancelOrder = tool({
  name: "cancel_order",
  description: "Cancel an order, and refund it to the card or as store credit.",
  inputSchema: { orderId: "string", refundTo: { type: "string", enum: ["card", "store_credit"] } },
  annotations: { risk: "high", approval: { mode: "always", reason: "Cancelling cannot be undone." } }, // (1)
  execute: ({ orderId, refundTo }: { orderId: string; refundTo: string }) => {
    const order = ORDERS[orderId];
    if (order === undefined) return { orderId, error: "No such order." };
    cancelled.push(`${orderId} ${refundTo}`);
    return { orderId, cancelled: true, refundUsd: order.totalUsd, refundTo };
  }
});

export function createApprovals(timeoutMs = 300_000) {
  const waiting = new Map<string, (decision: ToolApprovalDecision) => void>(); // (1)
  const stopping = { approved: false, reason: "The server is stopping." };
  let closed = false;

  function ask(send: Send, signal: AbortSignal): ToolApprovalHandler {
    return (request) =>
      new Promise((resolve) => {
        if (closed) return resolve(stopping); // (4)
        const settle = (decision: ToolApprovalDecision) => {
          clearTimeout(timer);
          waiting.delete(request.id);
          resolve(decision);
        };
        const noAnswer = { approved: false, reason: "Nobody answered in time." };
        const timer = setTimeout(() => settle({ ...noAnswer, metadata: { declineCause: "timed_out" } }), timeoutMs);
        signal.addEventListener("abort", () => settle(noAnswer), { once: true }); // (2)
        waiting.set(request.id, settle);
        const { id, toolName, arguments: args, reason } = request;
        send("approval", { id, tool: toolName, arguments: args, reason }); // (3)
      });
  }

  const route: Handler = async (req, res, [id]) => {
    const body = await readJson(req);
    const settle = waiting.get(id!);
    if (settle === undefined) return json(res, 404, { error: "No approval waits with that id." });
    const edited = body?.arguments;
    const editIsObject = typeof edited === "object" && edited !== null && !Array.isArray(edited);
    if (typeof body?.approved !== "boolean" || (edited !== undefined && !editIsObject)) {
      return json(res, 400, { error: 'Send {"approved": true, "arguments"?: {...}} or {"approved": false}.' });
    }
    const reviewerId = "customer"; // (1)
    if (!body.approved) {
      const reason = typeof body.reason === "string" ? body.reason : "The customer said no.";
      settle({ approved: false, reason, reviewerId, metadata: { declineCause: "denied" } });
    } else if (edited === undefined) settle({ approved: true, reviewerId });
    else settle({ approved: true, arguments: edited as JsonObject, reason: "The customer changed it.", reviewerId }); // (2)
    json(res, 200, { ok: true });
  };

  /** For a server that stops: refuse every approval that waits, and every one asked from now on. */
  function close() {
    closed = true;
    for (const settle of waiting.values()) settle(stopping); // (3)
  }

  return { ask, route, close, waiting: () => waiting.size };
}

export type Approvals = ReturnType<typeof createApprovals>;

export function answerAndAsk(provider: ModelProvider, threads: Threads, approvals: Approvals): Turn {
  return async ({ message, body, send, signal }) => {
    const threadId = threadOf(body, send);
    const result = await runAgent(shopAssistant(provider.id, [lookupOrder, cancelOrder]), message, {
      providers: [provider],
      approveTool: approvals.ask(send, signal), // (1)
      run: { signal, history: threads.load(threadId), onModelStreamEvent: forward(send) }
    });
    threads.save(threadId, result.messages.filter((m) => m.role !== "system"));
    send("done", { threadId, content: result.content });
  };
}

export async function main(
  provider = createProviderFromModel("openai:gpt-6-luna"),
  port = 3000,
  file = "threads.db"
) {
  const threads = openThreads(file);
  const approvals = createApprovals();
  const server = createAppServer({
    ...pageRoutes(),
    "GET /threads/:id": threadRoute(threads),
    "POST /approvals/:id": approvals.route, // (1)
    "POST /chat": chatRoute(answerAndAsk(provider, threads, approvals))
  });
  server.on("close", () => threads.close());
  console.log(`open ${await listen(server, port)}`);
  return server;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
