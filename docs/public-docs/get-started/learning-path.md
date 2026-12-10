# Learning path
<!-- page: type=landing status=ready applies-to=sdk,cli -->

An ordered path from the quickstart to an agent you can ship, in about seven hours. Each step names a page, what it teaches, and a checkpoint command that CI runs with no API key.

## The path

| Step | Read | You will learn | Time | Checkpoint test |
| --- | --- | --- | --- | --- |
| 1 | [Installation](installation.md) | Build a checkout and check the `omega` CLI | 15 min | [setup.test.ts](../../../examples/docs/get-started/setup.test.ts) |
| 2 | [Quickstart](quickstart.md) | Run an agent with one tool, then read its trace | 15 min | [hello.test.ts](../../../examples/docs/get-started/hello.test.ts) |
| 3 | [Agents](../components/agents.md) | `agent()`, `runAgent`, `createOmega` and what a run returns | 20 min | [smallest-example.test.ts](../../../examples/docs/components/agents/smallest-example.test.ts) |
| 4 | [Tools](../components/tools.md) | Schemas, results and the checks on every call | 20 min | [smallest-example.test.ts](../../../examples/docs/components/tools/smallest-example.test.ts) |
| 5 | [Approvals](../components/approvals-and-hitl.md) | Ask a person, or a policy, before a tool runs | 20 min | [smallest-example.test.ts](../../../examples/docs/components/approvals-and-hitl/smallest-example.test.ts) |
| 6 | [Memory in agents](../memory/in-agents.md) | Store and recall turns, with scopes | 25 min | [trip-assistant-output.test.ts](../../../examples/docs/memory/in-agents/trip-assistant-output.test.ts) |
| 7 | [Workflows](../orchestration/workflows.md) | Steps, edges, approvals and checkpoints | 30 min | [smallest-example.test.ts](../../../examples/docs/orchestration/workflows/smallest-example.test.ts) |
| 8 | [Handoffs and teams](../orchestration/handoffs-and-teams.md) | Route a conversation between agents | 20 min | [smallest-example.test.ts](../../../examples/docs/orchestration/handoffs-and-teams/smallest-example.test.ts) |
| 9 | [Evals](../production/evals.md) | Score an agent against a suite | 20 min | [smallest-example.test.ts](../../../examples/docs/production/evals/smallest-example.test.ts) |
| 10 | [Observability](../production/observability.md) | Where traces go, and OTLP export | 15 min | [smallest-example.test.ts](../../../examples/docs/production/observability/smallest-example.test.ts) |
| 11 | [Build a support desk](../tutorials/support-desk.md) | Tools, approvals, handoffs and memory in one app | 60 min | [checkpoints.test.ts](../../../examples/docs/tutorials/support-desk/checkpoints.test.ts) |
| 12 | [Guard a support agent](../tutorials/guard-a-support-agent.md) | Guardrails, run middleware and call limits, and a reviewer who edits a call | 40 min | [checkpoints.test.ts](../../../examples/docs/tutorials/guard-a-support-agent/checkpoints.test.ts) |
| 13 | [Summarize a week of feedback](../tutorials/summarize-feedback.md) | Map-reduce over a batch with nested workflows, a person in the loop, and a resume | 45 min | [checkpoints.test.ts](../../../examples/docs/tutorials/summarize-feedback/checkpoints.test.ts) |
| 14 | [Build a web chat app](../tutorials/web-chat-app.md) | Stream an agent to a browser page, keep threads, and approve from the page | 40 min | [checkpoints.test.ts](../../../examples/docs/tutorials/web-chat-app/checkpoints.test.ts) |
| 15 | [Production checklist](../production/checklist.md) | What to check before real users arrive | 30 min | [deployment-check.test.ts](../../../examples/docs/production/checklist/deployment-check.test.ts) |

With Docker, [Operate a desktop app with an agent](../tutorials/computer-use.md) adds computer use after step 14: an agent that works a desktop app by screenshots, mouse and keyboard, with a person approving each action.

Then pick one how-to per area from [How-to guides](../how-to/index.md), and read [Why Omega](why-omega.md) for what Omega does not provide.

## Checkpoints

Run each step's checkpoint from the repository root when you finish the step:

<!-- verified-by: examples/docs/get-started/migrate/mg2/learn/checkpoints.test.ts -->
```bash
# 1. Installation
node packages/cli/dist/index.js --version
# 2. Quickstart
node --import tsx examples/docs/get-started/hello-no-key.ts
# 3. Agents
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/agents/smallest-example-output.ts
# 4. Tools
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tools/smallest-example-output.ts
# 5. Approvals
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/approvals-and-hitl/smallest-example-output.ts
# 6. Memory in agents
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/memory/in-agents/trip-assistant-output.ts
# 7. Workflows
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/workflows/smallest-example-output.ts
# 8. Handoffs and teams
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/handoffs-and-teams/smallest-example-output.ts
# 9. Evals
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/evals/smallest-example-output.ts
# 10. Observability
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/observability/smallest-example-no-key.ts
# 11. Support desk
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/support-desk/checkpoint.ts 4
# 12. Guard a support agent
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/guard-a-support-agent/checkpoint.ts 5
# 13. Summarize a week of feedback
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/summarize-feedback/checkpoint.ts 4
# 14. Web chat app
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/web-chat-app/checkpoint.ts 4
# 15. Production checklist
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/production/checklist/deployment-check.ts
```

## Cheatsheet

The calls you will use most, each run keyless in CI:

<!-- tabs -->
<!-- tab: Run an agent -->
<!-- include: examples/docs/get-started/migrate/mg2/cheatsheet/cheatsheet.ts#L3-L38 -->
```ts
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
```
<!-- tab: App and handoff -->
<!-- include: examples/docs/get-started/migrate/mg2/cheatsheet/cheatsheet.ts#L41-L64 -->
```ts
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
```
<!-- tab: Ask first -->
<!-- include: examples/docs/get-started/migrate/mg2/cheatsheet/cheatsheet.ts#L67-L79 -->
```ts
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
```
<!-- tab: Typed JSON -->
<!-- include: examples/docs/get-started/migrate/mg2/cheatsheet/cheatsheet.ts#L82-L96 -->
```ts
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
```
<!-- tab: Workflow -->
<!-- include: examples/docs/get-started/migrate/mg2/cheatsheet/cheatsheet.ts#L99-L110 -->
```ts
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
```
<!-- tab: Memory -->
<!-- include: examples/docs/get-started/migrate/mg2/cheatsheet/cheatsheet.ts#L113-L124 -->
```ts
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
```
<!-- tab: Trace -->
<!-- include: examples/docs/get-started/migrate/mg2/cheatsheet/cheatsheet.ts#L127-L131 -->
```ts
export async function traced() {
  const trace = new InMemoryTraceSink();
  await runAgent({ name: "Helper", instructions: "Say hi.", model }, "Hi", { trace });
  return trace.events.map((event) => event.kind);
}
```
<!-- /tabs -->

The CLI, offline on the built-in `echo` model (`omega` from [Installation](installation.md#check-your-setup)):

<!-- verified-by: examples/docs/get-started/migrate/mg2/cheatsheet/cli.test.ts -->
```bash
omega init greeter --sandbox local        # scaffold an agent kept as files
cd greeter
omega validate --spec omega.agent.json    # check the spec
omega run --spec omega.agent.json --input hello
omega eval --spec omega.agent.json --suite omega.eval.json
omega memory put --content "Invoices above 50,000 USD need two signatures" --importance 0.8 --workspace-id acme
omega memory search --query "invoices signatures" --workspace-id acme
echo "hello" | omega chat --backend echo --json
omega doctor
```

Every command family is in the [CLI reference](../reference/cli.md).

## Next steps

<!-- cards -->
- [Quickstart](quickstart.md): step 2, and the fastest start.
- [Why Omega](why-omega.md): what Omega adds, and where it is behind.
- [Migrate from another framework](migrate/from-openai-agents-sdk.md): concept maps and tested ports.
<!-- /cards -->
