---
name: omega-migrate-from-mastra
description: Port a Mastra project (Agent, createTool, the Mastra instance, memory, workflows with suspend and resume) to Omega, one working path at a time, with a keyless test for each port. Use when a project imports from "@mastra/core" or "@mastra/memory" and the task is to move it to Omega, or to compare the two.
license: Apache-2.0
---

# Migrate from Mastra to Omega

Port one working path at a time: a path that runs today and has an input whose good output you know. Read the omega-core skill first ([`../omega-core/SKILL.md`](../omega-core/SKILL.md)); it covers building the checkout, importing Omega and testing with no API key.

The migration page this skill mirrors: [From Mastra](../../docs/public-docs/get-started/migrate/from-mastra.md).

## Find what to port

Search the project for these names and list every entry point that runs an agent or a workflow:

- `new Agent(`, `agent.generate(`, `agent.stream(`, `maxSteps`
- `createTool(`, and the Zod `inputSchema` / `outputSchema` of each tool
- `new Mastra(`, `getAgent(`, `getAgentById(`
- `new Memory(`, `memory:`, `threadId`, `resourceId`
- `createWorkflow(`, `createStep(`, `.then(`, `.commit(`, `suspend(`, `resume(`
- model strings in the `provider/model` form

## Concept map

| Mastra | Omega | Read |
| --- | --- | --- |
| `new Agent({ name, instructions, model, tools })` | an agent object `{ name, instructions, model, tools }` (or `agent({ ... })`) | [omega-core](../omega-core/SKILL.md#pick-one-way-to-run-an-agent) |
| a `provider/model` string | a `vendor:model` string: `openai/gpt-6-luna` becomes `openai:gpt-6-luna` | [providers](../omega-core/references/providers.md) |
| `createTool({ id, description, inputSchema, execute })` | `tool({ name, description, inputSchema, execute })`. `id` becomes `name`; Omega takes JSON Schema or its shorthand, not Zod | [Defining a tool](../../docs/public-docs/components/tools.md) |
| `agent.generate(prompt)` | `runAgent(agent, prompt)`; the text is `result.content` | [cookbook 01](../../examples/cookbook/01-first-agent/README.md) |
| `maxSteps` | `maxTurns` in the run options (the default is 8) | the example below |
| `agent.stream(prompt)` | `runAgent(agent, prompt, { run: { onModelStreamEvent } })` | [cookbook 06](../../examples/cookbook/06-streaming-agent/README.md) |
| `new Mastra({ agents })` | `createOmega({ providers, agents })` | [omega-core](../omega-core/SKILL.md#createomega) |
| `Memory` with a thread | an agent `memory` policy with the `session` scope, run in `app.session()` | [cookbook 23](../../examples/cookbook/23-session-memory-assistant/README.md) |
| `Memory` across a user's threads | the `user` scope and a `userId` on the run | [cookbook 24](../../examples/cookbook/24-cross-session-user-profile/README.md) |
| `createWorkflow` / `createStep` / `.then` | a workflow: `defineWorkflow` with step builders, or nodes and edges in JSON | [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| `suspend()` / `resume()` | a `wait` node, resumed from the SDK; or an `approval` node | [cookbook 38](../../examples/cookbook/38-wait-for-customer-reply/README.md), [cookbook 35](../../examples/cookbook/35-human-approved-release-workflow/README.md) |

Mastra names were checked on 2026-09-24 against <https://mastra.ai/docs/agents/overview>.

## Port a working agent

1. Port the tools first: `id` becomes `name`, the description stays, and the Zod schema becomes JSON Schema.
2. Port the agent and change the model string from `provider/model` to `vendor:model`.
3. Run it with `runAgent`; `maxSteps` becomes `maxTurns`:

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

4. Test it with a scripted model before you spend a key: assert the same tool calls, and what the model was shown.
5. Run it once on the real model, compare with the Mastra path's output, switch the callers, then the next path.

## What has no equivalent

Each was checked in the Omega code on 2026-10-05:

- **Processors, and guardrails on tool calls, tool results or streamed text.** A guardrail check reads only the run's new input and its final answer, and a guardrail with no `check` or `builtin` enforces nothing (a run reports it `unenforced`, and refuses one of severity `block` unless `strictGuardrails: false`). Use approvals, the sandbox, a run middleware (`beforeModel`, `afterModel`, `beforeTool`, `afterTool`) or a provider wrapper.
- **A client SDK and UI components.** There is no frontend package.
- **A playground for your workflows and tools.** `omega web` chats with one agent at a time: its built-in one, or a spec you pass with `--spec` ([Local web GUI](../../docs/public-docs/deploy/web-gui.md)). Run the rest with `omega run --spec`, `omega workflow run` or the SDK.
- **Native structured output on other providers.** `runJson` sends the schema in the vendor's own JSON-schema format, by default, on the Responses, Chat Completions and Anthropic routes `createProviderFromModel` builds, for models that take it; `azure:`, `bedrock:`, `cohere:`, `ollama:`, `sap-ai-core:`, `vertex:`, `watsonx:`, a model the one-key gateway routes and a provider you build yourself get it in the instructions. Either way the reply is validated, and one that fails the schema gets one repair turn by default (`maxRepairs`) ([details](../../docs/public-docs/help/known-issues.md#native-structured-output-only-on-the-openai-and-anthropic-prefixes)).

## Checklist

- [ ] Every agent, tool and workflow is listed, with the code that calls it.
- [ ] Every model string is in `vendor:model` form, and its key variable is set where it runs.
- [ ] Each ported path has a keyless test that asserts its tool calls.
- [ ] Each memory setup has a matching scope (`session` or `user`) and passes the ids it needs.
- [ ] No `@mastra/*` import is left in a ported path.
