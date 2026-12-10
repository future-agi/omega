/**
 * The process `futureagi-tracing-sigterm.test.ts` sends SIGTERM to: it traces to Future AGI from the
 * environment (FI_* and OMEGA_DEPLOY_* set by the test), runs one agent run to the end, then starts a
 * second whose tool never returns, and prints IN_TOOL when that tool starts.
 *
 * SIGTERM_MODE picks what the process does on SIGTERM:
 *   - `default`: nothing; Node's default action ends the process at once.
 *   - `exit`: `process.exit(0)`, as a host that leaves without flushing does.
 *   - `flush`: `await closeFutureAgiTracing()`, then exit: the drain a host can do.
 */

import { agent, runAgent, tool } from "./framework.js";
import { closeFutureAgiTracing } from "./futureagi-tracing.js";
import { functionModel } from "./testing/scripted-model.js";

const mode = process.env.SIGTERM_MODE ?? "default";
if (mode === "exit") process.on("SIGTERM", () => process.exit(0));
if (mode === "flush") {
  process.on("SIGTERM", () => {
    void closeFutureAgiTracing().finally(() => process.exit(0));
  });
}

const model = functionModel({
  id: "acme:desk-1",
  respond: (request) => {
    if (request.messages.some((message) => message.role === "tool")) return "Order A-1042 has shipped.";
    const asked = JSON.stringify(request.messages);
    return { content: "", toolCalls: [{ id: "call_1", name: asked.includes("hold") ? "hold" : "lookup_order", arguments: { orderId: "A-1042" } }] };
  }
});

const lookupOrder = tool({
  name: "lookup_order", description: "Look up an order.", inputSchema: { orderId: "string" }, annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

const hold = tool({
  name: "hold", description: "Never returns.", inputSchema: { orderId: "string" }, annotations: { readOnly: true },
  execute: () => {
    process.stdout.write("IN_TOOL\n");
    // Keeps the process alive: the run is in flight until the signal.
    setInterval(() => undefined, 1_000);
    return new Promise<never>(() => undefined);
  }
});

const desk = agent({ id: "desk", name: "Desk", instructions: "Answer.", model: model.id, tools: [lookupOrder, hold], memory: false });

await runAgent(desk, "Where is order A-1042?", { providers: [model], run: { sessionId: "thread-7" } });
process.stdout.write("FIRST_DONE\n");
await runAgent(desk, "Please hold order A-1042.", { providers: [model], run: { sessionId: "thread-7" } });
