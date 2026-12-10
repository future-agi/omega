// The Learning path page's cheatsheet: the most used calls, one short block each. Each exported
// function is one block on the page, and cheatsheet.test.ts runs every one of them with no key.
import {
  agent,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  InMemoryMemoryStore,
  InMemoryTraceSink,
  inputStep,
  jsonObjectOutput,
  outputStep,
  runAgent,
  tool,
  type Message
} from "@omega/core";

const model = "openai:gpt-4o-mini";

// A tool, and one agent run once.
export const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its id.",
  inputSchema: { orderId: "string" },
  execute: ({ orderId }: { orderId: string }) => ({ orderId, status: "shipped" })
});

export async function runOnce() {
  const support = agent({
    name: "Support",
    instructions: "Answer order questions.",
    model,
    tools: [lookupOrder]
  });
  const result = await runAgent(support, "Where is order A-1042?", { maxTurns: 4 });
  return { answer: result.content, calls: result.toolResults, usage: result.usage };
}

// An app with two agents, a handoff between them, and a session.
export async function appWithHandoff() {
  const triage = agent({
    id: "triage",
    name: "Triage",
    instructions: "Hand billing questions to billing.",
    model,
    tools: [],
    handoffs: ["billing"]
  });
  const billing = agent({
    id: "billing",
    name: "Billing",
    instructions: "Answer billing questions.",
    model,
    tools: []
  });
  const providers = [createProviderFromModel(model)];
  const app = createOmega({ providers, agents: [triage, billing] });
  const chat = app.session({ id: "chat-1", userId: "ada" });
  let history: Message[] = [];
  const result = await chat.run("I was charged twice.", { history, maxHandoffs: 1 });
  history = result.messages.filter((message) => message.role !== "system");
  return { answeredBy: result.agentId, history };
}

// Ask before a tool runs.
export async function askFirst() {
  const refund = tool({
    name: "refund",
    description: "Refund an order.",
    inputSchema: { orderId: "string" },
    annotations: { approval: { mode: "always", reason: "Refunds move money." } },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, refunded: true })
  });
  const desk = { name: "Desk", instructions: "Refund when asked.", model, tools: [refund] };
  return runAgent(desk, "Refund A-1.", {
    approveTool: (request) => ({ approved: request.arguments.orderId === "A-1" })
  });
}

// Typed JSON from an agent.
export async function typedJson() {
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    agents: [
      agent({
        name: "Triage",
        instructions: "Classify the ticket.",
        model,
        output: jsonObjectOutput({ category: { type: "string", enum: ["billing", "bug"] } })
      })
    ]
  });
  const { value } = await app.runJson("I was charged twice.");
  return value;
}

// A workflow: steps that run in order.
export async function workflow() {
  const summary = defineWorkflow({
    name: "Summary",
    steps: [
      inputStep(),
      agentStep("sum", { id: "w", name: "Writer", instructions: "Summarise.", model, tools: [] }),
      outputStep("final", { inputFrom: "nodes.sum.content" })
    ]
  });
  const app = createOmega({ providers: [createProviderFromModel(model)] });
  return app.runWorkflow(summary, "Release 2.4 fixes uploads.");
}

// Memory that recalls earlier turns of a session.
export async function withMemory() {
  const memory = new InMemoryMemoryStore();
  const helper = agent({
    name: "Helper",
    instructions: "Answer from memory.",
    model,
    memory: { enabled: true, scopes: ["session"], writeUserMessages: true }
  });
  const run = { sessionId: "s-1" };
  await runAgent(helper, "My gate is B12.", { memory, run });
  return runAgent(helper, "Which gate?", { memory, run });
}

// Every event of a run, in memory. OMEGA_TRACE_FILE=trace.json writes them to a file instead.
export async function traced() {
  const trace = new InMemoryTraceSink();
  await runAgent({ name: "Helper", instructions: "Say hi.", model }, "Hi", { trace });
  return trace.events.map((event) => event.kind);
}

export async function main() {
  return {
    runOnce: await runOnce(),
    appWithHandoff: await appWithHandoff(),
    askFirst: await askFirst(),
    typedJson: await typedJson(),
    workflow: await workflow(),
    withMemory: await withMemory(),
    traced: await traced()
  };
}

if (process.argv[1] === import.meta.filename) await main();
