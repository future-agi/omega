---
name: omega-migrate-from-openai-agents
description: Port an OpenAI Agents SDK for JavaScript project (Agent, run and Runner, tool with needsApproval, handoffs, guardrails, sessions) to Omega, one working path at a time, with a keyless test for each port. Use when a project imports from "@openai/agents" and the task is to move it to Omega, or to compare the two.
license: Apache-2.0
---

# Migrate from the OpenAI Agents SDK to Omega

Port one working path at a time: a path that runs today and has an input whose good output you know. Read the omega-core skill first ([`../omega-core/SKILL.md`](../omega-core/SKILL.md)); it covers building the checkout, importing Omega and testing with no API key.

The migration page this skill mirrors: [From the OpenAI Agents SDK](../../docs/public-docs/get-started/migrate/from-openai-agents-sdk.md).

## Find what to port

Search the project for these names and list every entry point that runs an agent:

- `new Agent(`, `run(`, `Runner`, `result.finalOutput`
- `tool(` with `parameters:` (Zod) and `needsApproval`, `result.interruptions`, `state.approve`, `state.reject`
- `handoffs:`, `handoff(`
- `inputGuardrails`, `outputGuardrails`, `outputType`
- `Session`, `session:` and anything that stores conversation history
- `RealtimeAgent`, `RealtimeSession`

## Concept map

| OpenAI Agents SDK | Omega | Read |
| --- | --- | --- |
| `new Agent({ name, instructions, model, tools })` | `agent({ name, instructions, model, tools })`; the model is a `vendor:model` string such as `openai:gpt-6-luna` | [omega-core](../omega-core/SKILL.md#pick-one-way-to-run-an-agent), [providers](../omega-core/references/providers.md) |
| `run(agent, input)` | `runAgent(agent, input)`; the answer is `result.content` | [cookbook 01](../../examples/cookbook/01-first-agent/README.md) |
| `tool({ name, description, parameters, execute })` with Zod | `tool({ name, description, inputSchema, execute })`. Omega takes JSON Schema or its shorthand, not Zod: convert each schema | [Defining a tool](../../docs/public-docs/components/tools.md) |
| `needsApproval`, then `state.approve()` / `state.reject()` | tool `annotations.approval` plus an `approveTool` handler that returns approve (optionally with edited arguments) or deny | [The approval handler](../../docs/public-docs/components/approvals-and-hitl.md) |
| `inputGuardrails`, `outputGuardrails` | the agent's `guardrails`, each with a `check` and `stages`; a tripwire is a `block`, and `result.guardrails` says which guardrail tripped | [Security: guardrails](../../docs/public-docs/production/security.md#guardrails) |
| `handoffs: [billingAgent]` | `handoffs: ["billing"]` on the agent (ids), and `maxHandoffs` on `app.run` so the app routes the hop | [cookbook 45](../../examples/cookbook/45-triage-handoff-desk/README.md) |
| `outputType` | an `output` schema on the agent and `app.runJson(input)` | [cookbook 07](../../examples/cookbook/07-structured-extraction/README.md) |
| sessions | `app.session()` with a `session`-scoped memory policy, or the earlier messages as `history` in the run options | [cookbook 23](../../examples/cookbook/23-session-memory-assistant/README.md) |
| tracing | trace sinks and trace files | [Observability and tracing](../../docs/public-docs/production/observability.md) |

OpenAI Agents SDK names were checked on 2026-09-24 against <https://openai.github.io/openai-agents-js/guides/agents/>.

## Port a working agent

1. Port the tools first: same names, same descriptions, the Zod schema rewritten as JSON Schema.
2. Port each agent; give each one an `id`, because handoffs name agents by id.
3. Run a single agent with `runAgent`, or register several with `createOmega`. The ported quickstart agent:

<!-- include: examples/docs/skills/migrate/weather-agent.ts#L4-L26 -->
```ts
import { runAgent, tool } from "@future-agi/omega-sdk";

export async function main() {
  const getWeather = tool({
    name: "get_weather",
    description: "Get today's weather for a city.",
    inputSchema: { city: "string" },
    execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
  });

  const result = await runAgent(
    {
      name: "Weather assistant",
      instructions: "Call get_weather before you answer, then reply in one sentence.",
      model: "openai:gpt-6-luna",
      tools: [getWeather]
    },
    "What is the weather in Lisbon?",
    { maxTurns: 5 } // at most 5 model calls in the tool loop (the default is 8)
  );
  console.log(result.content);
  return result;
}
```

4. Test it with a scripted model before you spend a key: assert the same tool calls and handoffs, and what each model call was shown.
5. Run it once on the real model, compare with the old path's output, switch the callers, then the next path.

## Handoffs

Only an agent that declares `handoffs` is offered the handoff tool, and only with those targets. `app.run` routes at most `maxHandoffs` hops (default 0: a requested handoff is only reported on `result.handoff`):

<!-- include: examples/cookbook/45-triage-handoff-desk/index.mjs#L32-L45 -->
```js
export function createDeskAgents(model) {
  return {
    triage: agent({
      id: "triage",
      name: "Triage desk",
      instructions: TRIAGE_INSTRUCTIONS,
      model: model.id,
      handoffs: ["billing", "security"],
      handoffPolicies: [{ toAgentId: "security", requireApproval: true, purpose: "account takeover" }]
    }),
    billing: agent({ id: "billing", name: "Billing", instructions: BILLING_INSTRUCTIONS, model: model.id }),
    security: agent({ id: "security", name: "Security", instructions: SECURITY_INSTRUCTIONS, model: model.id })
  };
}
```

<!-- include: examples/cookbook/45-triage-handoff-desk/index.mjs#L75-L78 -->
```js
export async function runDesk({ question, model = createModel(), maxHandoffs = 1, approveEscalation, signal } = {}) {
  const agents = createDeskAgents(model);
  const app = createOmega({ providers: [model], agents: [agents.triage, agents.billing, agents.security] });
  const first = await app.run("triage", question, { maxHandoffs, ...(signal !== undefined ? { signal } : {}) });
```

`app.run` routes a `requireApproval` route only when its `approveHandoff` run option approves it ([Routes that need approval](../../docs/public-docs/orchestration/handoffs-and-teams.md#routes-that-need-approval)). Without that option the route is refused, and your code owns the approval (the recipe shows how).

## What has no equivalent

Each was checked in the Omega code on 2026-10-05:

- **Tool guardrails and a tripwire exception.** A guardrail check reads the run's new input and its final answer, not tool calls or tool results, and a block returns a refusal on `result.guardrails` instead of throwing (only `app.runJson` throws). Check tool calls with approvals, a pre-action authorizer, or a `beforeTool` or `afterTool` middleware.
- **Answering in a tool's place at approval.** A decision approves the call, approves it with [edited arguments](../../docs/public-docs/components/approvals-and-hitl.md#edit-a-call-before-it-runs), or refuses it; it cannot return a result instead of running the tool. See [Known issues](../../docs/public-docs/help/known-issues.md#an-approval-cannot-answer-in-the-tools-place).
- **`RealtimeAgent`.** There is no one-to-one port. Omega's realtime rooms and voice turns are separate APIs: [cookbook 66](../../examples/cookbook/66-voice-turn/README.md) and [cookbook 67](../../examples/cookbook/67-realtime-room-agent/README.md).
- **Native structured output on other providers.** `runJson` sends the schema in the vendor's own JSON-schema format, by default, on the Responses, Chat Completions and Anthropic routes `createProviderFromModel` builds, for models that take it; `azure:`, `bedrock:`, `cohere:`, `ollama:`, `sap-ai-core:`, `vertex:`, `watsonx:`, a model the one-key gateway routes and a provider you build yourself get it in the instructions. Either way the reply is validated, and one that fails the schema gets one repair turn by default (`maxRepairs`) ([details](../../docs/public-docs/help/known-issues.md#native-structured-output-only-on-the-openai-and-anthropic-prefixes)).

## Checklist

- [ ] Every entry point is listed, with its agents, tools, handoffs and guardrails.
- [ ] Each guardrail has a written decision: a guardrail `check`, an approval, a sandbox policy, a check in the tool, or dropped.
- [ ] Each ported path has a keyless test that asserts its tool calls and handoffs.
- [ ] Each agent has an `id`, and every handoff names one.
- [ ] No `@openai/agents` import is left in a ported path.
