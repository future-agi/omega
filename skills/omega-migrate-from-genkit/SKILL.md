---
name: omega-migrate-from-genkit
description: Port a Genkit for JavaScript project (genkit(), defineTool, generate with tools, defineFlow, definePrompt, interrupts, chat sessions) to Omega, one working path at a time, with a keyless test for each port. Use when a project imports from "genkit" or "@genkit-ai/*" and the task is to move it to Omega, or to compare the two.
license: Apache-2.0
---

# Migrate from Genkit to Omega

Port one working path at a time: a path that runs today and has an input whose good output you know. Read the omega-core skill first ([`../omega-core/SKILL.md`](../omega-core/SKILL.md)); it covers building the checkout, importing Omega and testing with no API key.

The migration page this skill mirrors: [From Genkit](../../docs/public-docs/get-started/migrate/from-genkit.md).

## Find what to port

Search the project for these names and list every flow and every call to a model:

- `genkit(`, `plugins:`, `googleAI`, `vertexAI`, `openAI` plugin imports
- `ai.defineTool(`, `ai.generate(`, `ai.generateStream(`, `maxTurns`
- `ai.defineFlow(`, `ai.defineStreamingFlow(`, `onCallGenkit`, `expressHandler`
- `ai.definePrompt(`, `.prompt` files (Dotprompt)
- `ai.defineInterrupt(`, `interrupts`, `resume`
- `ai.createSession(`, `session.chat(`

## Concept map

| Genkit | Omega | Read |
| --- | --- | --- |
| `genkit({ plugins, model })` | providers from `vendor:model` strings (with `runAgent`) or passed to `createOmega({ providers })` | [providers](../omega-core/references/providers.md) |
| `googleAI.model("gemini-...")` | `google:<model>` with `GEMINI_API_KEY`; for Vertex AI, `createVertexGeminiProvider` | [providers](../omega-core/references/providers.md) |
| `ai.defineTool({ name, description, inputSchema }, fn)` with Zod | `tool({ name, description, inputSchema, execute })`. Omega takes JSON Schema or its shorthand, not Zod | [Defining a tool](../../docs/public-docs/components/tools.md) |
| `ai.generate({ system, prompt, tools, maxTurns })` | `runAgent({ name, instructions, model, tools }, prompt, { maxTurns })` | the example below |
| `ai.generateStream` | `runAgent(agent, prompt, { run: { onModelStreamEvent } })` | [cookbook 06](../../examples/cookbook/06-streaming-agent/README.md) |
| `output: { schema }` | an `output` schema on the agent and `app.runJson(input)` | [cookbook 07](../../examples/cookbook/07-structured-extraction/README.md) |
| `ai.defineFlow` | a plain async function that calls `runAgent`, or a workflow when the flow has steps, branches or a human in it | [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| `ai.definePrompt` | a prompt registry with versions | [cookbook 10](../../examples/cookbook/10-prompt-versioned-agent/README.md) |
| interrupts on a tool | tool `annotations.approval` plus an `approveTool` handler; in a workflow, an `approval` or `wait` node | [The approval handler](../../docs/public-docs/components/approvals-and-hitl.md), [cookbook 35](../../examples/cookbook/35-human-approved-release-workflow/README.md) |
| `ai.createSession` / `session.chat` | `app.session()` with a `session`-scoped memory policy | [cookbook 23](../../examples/cookbook/23-session-memory-assistant/README.md) |

Genkit names were checked on 2026-09-24 against <https://genkit.dev/docs/tool-calling/>.

## Port a working flow

1. Port the tools first: same names, same descriptions, the Zod schema rewritten as JSON Schema.
2. Port each `ai.generate` call: `system` becomes `instructions`, the model becomes a `vendor:model` string, `maxTurns` stays `maxTurns`:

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

3. Port the flow around it as a plain function first. Move to a workflow only for steps that need a checkpoint, a branch or a person.
4. Test it with a scripted model before you spend a key: assert the same tool calls, and what the model was shown.
5. Run it once on the real model, compare with the Genkit flow's output, switch the callers, then the next flow.

## What has no equivalent

Each was checked in the Omega code on 2026-10-05:

- **The Developer UI.** `omega web` chats with one agent at a time: its built-in one, or a spec you pass with `--spec` ([Local web GUI](../../docs/public-docs/deploy/web-gui.md)). It does not run your flows, prompts or tools one by one. Run and inspect your agents with `omega run --spec`, the SDK and trace files.
- **Dotprompt files.** Prompts live in a prompt registry in code, not in `.prompt` files.
- **Native structured output on other providers.** `runJson` sends the schema in the vendor's own JSON-schema format, by default, on the Responses, Chat Completions and Anthropic routes `createProviderFromModel` builds, for models that take it; `azure:`, `bedrock:`, `cohere:`, `ollama:`, `sap-ai-core:`, `vertex:`, `watsonx:`, a model the one-key gateway routes and a provider you build yourself get it in the instructions. Either way the reply is validated, and one that fails the schema gets one repair turn by default (`maxRepairs`) ([details](../../docs/public-docs/help/known-issues.md#native-structured-output-only-on-the-openai-and-anthropic-prefixes)).
- **Supplying the tool's result at an interrupt.** A decision approves the call, approves it with [edited arguments](../../docs/public-docs/components/approvals-and-hitl.md#edit-a-call-before-it-runs), or refuses it; it cannot supply the tool's result instead of running the tool. See [Known issues](../../docs/public-docs/help/known-issues.md#an-approval-cannot-answer-in-the-tools-place).

## Checklist

- [ ] Every flow and every `generate` call is listed, with its tools and plugins.
- [ ] Each model is a `vendor:model` string or a provider you build, and its key is set where it runs.
- [ ] Each ported flow has a keyless test that asserts its tool calls.
- [ ] Each interrupt is an approval, an `approval` node or a `wait` node.
- [ ] No `genkit` or `@genkit-ai/*` import is left in a ported flow.
