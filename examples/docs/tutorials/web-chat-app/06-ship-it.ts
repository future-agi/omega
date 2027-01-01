// Tutorial "Build a web chat app", step 6: the finished server. A health check that reads the
// database, the bind address and port from the environment, and a clean stop on SIGTERM that
// refuses the approvals no answer can reach any more.
import { createProviderFromModel, type ModelProvider } from "@future-agi/omega-core";
import { chatRoute } from "./01-stream-a-turn.ts";
import { pageRoutes } from "./02-show-the-page.ts";
import { openThreads, threadRoute, type Threads } from "./03-keep-threads.ts";
import { createApprovals } from "./04-ask-before-acting.ts";
import { answerWithinLimits, explain } from "./05-stop-and-limits.ts";
import { createAppServer, json, listen } from "./server.ts";

export function createChatServer(provider: ModelProvider, threads: Threads, approvals = createApprovals()) {
  return createAppServer({
    "GET /healthz": (_req, res) => {
      threads.load("healthz"); // (1)
      json(res, 200, { ok: true });
    },
    ...pageRoutes(),
    "GET /threads/:id": threadRoute(threads),
    "POST /approvals/:id": approvals.route,
    "POST /chat": chatRoute(answerWithinLimits(provider, threads, approvals), explain)
  });
}

export async function main(
  env: NodeJS.ProcessEnv = process.env,
  provider = createProviderFromModel("openai:gpt-6-luna")
) {
  const threads = openThreads(env.THREADS_DB ?? "threads.db");
  const approvals = createApprovals();
  const server = createChatServer(provider, threads, approvals);
  const host = env.HOST ?? "127.0.0.1"; // (2)
  console.log(`listening on ${await listen(server, Number(env.PORT ?? 3000), host)}`);
  const stop = () => {
    server.close(); // (3)
    approvals.close(); // (4)
  };
  process.once("SIGTERM", stop);
  server.on("close", () => {
    process.off("SIGTERM", stop);
    threads.close();
  });
  return server;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(process.env, providerFromCommandLine());
}
