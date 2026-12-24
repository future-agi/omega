---
name: omega-migrate-from-langchain
description: Port a LangChain.js agent (createAgent, tool, middleware, checkpointer, responseFormat) to Omega, one working path at a time, with a keyless test for each port. Use when a project imports from "langchain" or "@langchain/*" and the task is to move it to Omega, or to compare the two.
license: Apache-2.0
---

# Migrate from LangChain.js to Omega

Port one working path at a time: a path that runs today and has an input whose good output you know. Read the omega-core skill first ([`../omega-core/SKILL.md`](../omega-core/SKILL.md)); it covers building the checkout, importing Omega and testing with no API key.

The migration page this skill mirrors: [From LangChain](../../docs/public-docs/get-started/migrate/from-langchain.md).

## Find what to port

Search the project for these names and list every entry point that runs an agent (a route, a job, a command):

- `createAgent`, `initChatModel`, `agent.invoke`, `agent.stream`, `agent.streamEvents`
- `tool(` from `langchain` or `@langchain/core/tools`, and the Zod schemas the tools take
- `middleware:`, `humanInTheLoopMiddleware`, `modelRetryMiddleware`, `modelFallbackMiddleware`, `modelCallLimitMiddleware`, `toolCallLimitMiddleware`
- `checkpointer`, `MemorySaver`, `thread_id`
- `responseFormat`

## Concept map

| LangChain.js | Omega | Read |
| --- | --- | --- |
| `createAgent({ model, tools, systemPrompt })` | an agent object `{ name, instructions, model, tools }`, run with `runAgent` or registered with `createOmega` | [omega-core](../omega-core/SKILL.md#pick-one-way-to-run-an-agent) |
| `model: "openai:gpt-6-luna"` | the same `vendor:model` string | [providers](../omega-core/references/providers.md) |
| `tool(fn, { name, description, schema })` with Zod | `tool({ name, description, inputSchema, execute })`. Omega takes JSON Schema or its shorthand `{ city: "string" }`, not Zod: convert each schema | [Defining a tool](../../docs/public-docs/components/tools.md) |
| `agent.invoke({ messages })` | `runAgent(agent, input)` or `app.run(input)`; the answer is `result.content` | [cookbook 01](../../examples/cookbook/01-first-agent/README.md) |
| `agent.stream` / `streamEvents` | `runAgent(agent, input, { run: { onModelStreamEvent } })` | [cookbook 06](../../examples/cookbook/06-streaming-agent/README.md) |
| `humanInTheLoopMiddleware` | tool `annotations.approval` plus an `approveTool` handler | [The approval handler](../../docs/public-docs/components/approvals-and-hitl.md) |
| `piiMiddleware` with `redact` or `block` | a guardrail on the agent with `check: piiCheck()`, which reads the new input and the final answer | [Security: guardrails](../../docs/public-docs/production/security.md#guardrails) |
| `modelRetryMiddleware`, `modelFallbackMiddleware` | provider wrappers: `createRetryingModelProvider`, `modelRouter` | [cookbook 08](../../examples/cookbook/08-router-and-retry/README.md) |
| `modelCallLimitMiddleware`, `toolCallLimitMiddleware` | the runtime options `maxModelCalls` and `toolCallLimits`, per tool or `"*"` for all tools, which end the run with `OmegaRunLimitExceededError`. To stop calling tools and still get an answer, `maxTurns` or `maxToolCalls` | [Limit model and tool calls](../../docs/public-docs/components/middleware-and-wrappers.md#limit-model-and-tool-calls) |
| custom hooks in `middleware: [...]` (`beforeModel`, `afterModel`, `wrapModelCall`, `wrapToolCall`) | the `middleware` runtime option: a list of objects with a `name` and any of `beforeModel`, `afterModel`, `beforeTool` and `afterTool`, run in LangChain's order. `beforeTool` and `afterTool` can replace a tool call's arguments and its result. No hook wraps a model call: a provider wrapper does that | [Run middleware](../../docs/public-docs/components/middleware-and-wrappers.md#run-middleware) |
| `checkpointer: new MemorySaver()` with a `thread_id` | the earlier messages as `history` in the run options, or a session (`app.session()`) whose agent has a `session`-scoped memory policy, which recalls earlier turns into the prompt | [cookbook 23](../../examples/cookbook/23-session-memory-assistant/README.md) |
| `responseFormat` (Zod) | an `output` schema on the agent and `app.runJson(input)` | [cookbook 07](../../examples/cookbook/07-structured-extraction/README.md) |

LangChain names were checked on 2026-09-24 against <https://docs.langchain.com/oss/javascript/langchain/agents>. The call-limit middleware and the custom hooks come from the migration page, which checked them on 2026-09-25 and 2026-09-26 against <https://docs.langchain.com/oss/javascript/langchain/middleware/built-in> and <https://docs.langchain.com/oss/javascript/langchain/middleware/custom>.

## Port a working agent

1. Port the tools first: same names, same descriptions, the Zod schema rewritten as JSON Schema.
2. Port the agent: `systemPrompt` becomes `instructions`; `model` keeps its string.
3. Run it with `runAgent`. The ported quickstart agent:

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

4. Test it with a scripted model before you spend a key: assert the same tool calls, and what the model was shown (omega-core, "Test with no API key").
5. Run it once on the real model, compare with the LangChain path's output, switch the callers, delete the old path, and take the next one.

## Approvals

A tool that needs a person's sign-off declares it in `annotations`, and the run's `approveTool` handler decides. Leave the handler out and every gated call is denied:

<!-- include: examples/cookbook/12-approval-gated-ops-agent/index.mjs#L45-L54 -->
```js
  const deployRelease = tool({
    name: "deploy_release",
    description: "Deploy a release of a service to staging or prod.",
    inputSchema: { service: "string", version: "string", environment: { type: "string", enum: ["staging", "prod"] } },
    annotations: { risk: "high", destructive: true, approval: { mode: "always", reason: "Deploys change what customers run." } },
    execute: ({ service, version, environment }) => {
      actions.push(`deploy_release ${service}@${version} -> ${environment}`);
      return { service, version, environment, deployed: true };
    }
  });
```

<!-- include: examples/cookbook/12-approval-gated-ops-agent/index.mjs#L70-L80 -->
```js
// 2. The approval handler: your change policy, or a person answering a prompt. It gets one request
//    per gated call and approves (optionally with edited arguments) or denies. This one allows staging, refuses prod.
export function changePolicyApprover(asked = []) {
  return async (request) => {
    asked.push(request);
    if (request.toolName === "deploy_release" && request.arguments.environment === "prod") {
      return { approved: false, reason: "Prod is frozen until the Thursday change window.", reviewerId: "change-policy" };
    }
    return { approved: true, reason: "Allowed by the change policy.", reviewerId: "change-policy" };
  };
}
```

Pass the handler as `approveTool` in the run options. For approvals that survive a restart, see [cookbook 13](../../examples/cookbook/13-durable-approval-inbox/README.md).

## What has no equivalent

Each was checked in the Omega code on 2026-10-05:

- **Guardrails on tool calls, tool results or history.** A guardrail check reads only the run's new input and its final answer, and a guardrail with no `check` or `builtin` enforces nothing (a run reports it `unenforced`, and refuses one of severity `block` unless `strictGuardrails: false`). Check or mask the rest in a `beforeTool`, `afterTool` or `beforeModel` middleware.
- **Answering in a tool's place at approval.** A decision approves the call, approves it with [edited arguments](../../docs/public-docs/components/approvals-and-hitl.md#edit-a-call-before-it-runs), or refuses it; it cannot return a result instead of running the tool. See [Known issues](../../docs/public-docs/help/known-issues.md#an-approval-cannot-answer-in-the-tools-place).
- **A cache of model responses.** There is none. The Anthropic provider has an opt-in `promptCaching` flag for the vendor's prompt cache.
- **Native structured output on other providers.** `runJson` sends the schema in the vendor's own JSON-schema format, by default, on the Responses, Chat Completions and Anthropic routes `createProviderFromModel` builds, for models that take it; `azure:`, `bedrock:`, `cohere:`, `ollama:`, `sap-ai-core:`, `vertex:`, `watsonx:`, a model the one-key gateway routes and a provider you build yourself get it in the instructions. Either way the reply is validated, and one that fails the schema gets one repair turn by default (`maxRepairs`) ([details](../../docs/public-docs/help/known-issues.md#native-structured-output-only-on-the-openai-and-anthropic-prefixes)).
- **Frontend and generative-UI SDKs.** There is no UI package.

## Checklist

- [ ] Every entry point from "Find what to port" is listed, with the order you will port them in.
- [ ] Each ported path has a keyless test that asserts its tool calls and what the model was shown.
- [ ] Each Zod schema is JSON Schema, and each tool keeps its name.
- [ ] Every item you relied on from "What has no equivalent" has a decision written next to the port.
- [ ] No LangChain import is left in a ported path.
