---
name: omega-migrate-from-vercel-ai-sdk
description: Port server-side AI SDK code (generateText and streamText with tools, stopWhen and stepCountIs, generateObject, ToolLoopAgent, needsApproval) to Omega, one working path at a time, with a keyless test for each port. Use when a project imports from "ai" or "@ai-sdk/*" and the task is to move its agent logic to Omega, or to compare the two.
license: Apache-2.0
---

# Migrate from the AI SDK to Omega

Port one working path at a time: a path that runs today and has an input whose good output you know. Read the omega-core skill first ([`../omega-core/SKILL.md`](../omega-core/SKILL.md)); it covers building the checkout, importing Omega and testing with no API key. This skill covers server code. Omega has no UI hooks, so the front end keeps its own code (see "What has no equivalent").

The migration page this skill mirrors: [From the Vercel AI SDK](../../docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md).

## Find what to port

Search the project for these names and list every server route or job that calls a model:

- `generateText(`, `streamText(`, `generateObject(`, `streamObject(`, `Output.object`
- `tool(` with `inputSchema` (Zod), `execute`, `needsApproval`
- `stopWhen`, `stepCountIs`, `maxSteps`
- `ToolLoopAgent`, `Experimental_Agent`
- `wrapLanguageModel`, provider imports such as `@ai-sdk/openai` and `@ai-sdk/anthropic`
- `useChat`, `useCompletion` in the front end: these stay, and the route they call is what you port

## Concept map

| AI SDK | Omega | Read |
| --- | --- | --- |
| `generateText({ model, system, prompt, tools })` | `runAgent({ name, instructions, model, tools }, prompt)`; `system` becomes `instructions`, the text is `result.content` | [omega-core](../omega-core/SKILL.md#runagent) |
| `openai("gpt-6-luna")` from `@ai-sdk/openai` | the string `openai:gpt-6-luna` | [providers](../omega-core/references/providers.md) |
| `tool({ description, inputSchema, execute })` with Zod | `tool({ name, description, inputSchema, execute })`. The tool's key in `tools` becomes its `name`; Omega takes JSON Schema or its shorthand, not Zod | [Defining a tool](../../docs/public-docs/components/tools.md) |
| `stopWhen: stepCountIs(5)` | `maxTurns: 5` in the run options (the default is 8) | the example below |
| `streamText` | `runAgent(agent, prompt, { run: { onModelStreamEvent } })` | [cookbook 06](../../examples/cookbook/06-streaming-agent/README.md) |
| `generateObject` / `Output.object` | an `output` schema on the agent and `app.runJson(input)` | [cookbook 07](../../examples/cookbook/07-structured-extraction/README.md) |
| `needsApproval` | tool `annotations.approval` plus an `approveTool` handler | [The approval handler](../../docs/public-docs/components/approvals-and-hitl.md) |
| `ToolLoopAgent` | an agent object, run with `runAgent` or registered with `createOmega` | [omega-core](../omega-core/SKILL.md#pick-one-way-to-run-an-agent) |
| `wrapLanguageModel` middleware | a provider wrapper, such as `createRetryingModelProvider` or `createSpendBudgetedModelProvider` | [cookbook 08](../../examples/cookbook/08-router-and-retry/README.md), [cookbook 09](../../examples/cookbook/09-budget-capped-agent/README.md) |

AI SDK names were checked on 2026-09-24 against <https://ai-sdk.dev/docs/agents/overview>.

## Port a working route

1. Port the tools first: each key of the `tools` object becomes the tool's `name`, and each Zod schema becomes JSON Schema.
2. Port the call: `system` becomes `instructions`, the model object becomes a `vendor:model` string, and `stopWhen: stepCountIs(n)` becomes `maxTurns: n`:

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

3. Test it with a scripted model before you spend a key: assert the same tool calls, and what the model was shown.
4. Keep the route's response shape, so the front end does not change. Run it once on the real model and compare.
5. Switch the route over, then the next one.

## What has no equivalent

Each was checked in the Omega code on 2026-10-05:

- **UI hooks and generative UI.** There is no frontend package: keep `useChat` and point it at a route that runs the Omega agent, in the wire format the hook expects.
- **Native structured output on other providers.** `runJson` sends the schema in the vendor's own JSON-schema format, by default, on the Responses, Chat Completions and Anthropic routes `createProviderFromModel` builds, for models that take it; `azure:`, `bedrock:`, `cohere:`, `ollama:`, `sap-ai-core:`, `vertex:`, `watsonx:`, a model the one-key gateway routes and a provider you build yourself get it in the instructions. Either way the reply is validated, and one that fails the schema gets one repair turn by default (`maxRepairs`) ([details](../../docs/public-docs/help/known-issues.md#native-structured-output-only-on-the-openai-and-anthropic-prefixes)).
- **Answering in a tool's place at approval.** A decision approves the call, approves it with [edited arguments](../../docs/public-docs/components/approvals-and-hitl.md#edit-a-call-before-it-runs), or refuses it; it cannot return a result instead of running the tool. See [Known issues](../../docs/public-docs/help/known-issues.md#an-approval-cannot-answer-in-the-tools-place).
- **A cache of model responses.** There is none. The Anthropic provider has an opt-in `promptCaching` flag for the vendor's prompt cache.

## Checklist

- [ ] Every server route that calls a model is listed, with its tools and its stop condition.
- [ ] Each ported route has a keyless test that asserts its tool calls.
- [ ] Each route keeps its response shape, and the front end still works against it.
- [ ] Each Zod schema is JSON Schema, and each tool keeps its name.
- [ ] No `ai` or `@ai-sdk/*` import is left in a ported route.
