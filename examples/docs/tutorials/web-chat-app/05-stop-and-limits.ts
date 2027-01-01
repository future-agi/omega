// Tutorial "Build a web chat app", step 5: the page's Stop button aborts its request, and the server
// aborts the run through its AbortSignal: the model request in flight stops, a waiting approval is
// withdrawn, and the turn is not stored. maxModelCalls ends a turn that keeps calling the model.
import {
  createProviderFromModel,
  OmegaRunLimitExceededError,
  runAgent,
  type ModelProvider
} from "@future-agi/omega-core";
import { chatRoute, couldNotAnswer, forward, lookupOrder, shopAssistant, type Turn } from "./01-stream-a-turn.ts";
import { pageRoutes } from "./02-show-the-page.ts";
import { openThreads, threadOf, threadRoute, type Threads } from "./03-keep-threads.ts";
import { cancelOrder, createApprovals, type Approvals } from "./04-ask-before-acting.ts";
import { createAppServer, listen } from "./server.ts";

export function answerWithinLimits(provider: ModelProvider, threads: Threads, approvals: Approvals): Turn {
  return async ({ message, body, send, signal }) => {
    const threadId = threadOf(body, send);
    const result = await runAgent(shopAssistant(provider.id, [lookupOrder, cancelOrder]), message, {
      providers: [provider],
      approveTool: approvals.ask(send, signal),
      maxModelCalls: 6, // (1)
      run: { signal, history: threads.load(threadId), onModelStreamEvent: forward(send) } // (2)
    });
    threads.save(threadId, result.messages.filter((m) => m.role !== "system")); // (3)
    send("done", { threadId, content: result.content });
  };
}

export function explain(error: unknown) {
  if (error instanceof OmegaRunLimitExceededError) {
    return "That took too many steps, so I stopped. Please ask again, more simply."; // (4)
  }
  return couldNotAnswer(error);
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
    "POST /approvals/:id": approvals.route,
    "POST /chat": chatRoute(answerWithinLimits(provider, threads, approvals), explain) // (1)
  });
  server.on("close", () => threads.close());
  console.log(`open ${await listen(server, port)}`);
  return server;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
