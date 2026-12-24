// @omega/sdk — build an LLM agent (prompt + tools + reasoning loop), BYO-model.
//
// This is the idiom a LangGraph / CrewAI developer expects: declare typed tools, pick a model provider, ask a
// natural-language question, and the agent reasons + invokes the tools to answer. It runs on ANY provider that
// implements the small ModelProvider interface — here OpenAI via @omega/model-chat-provider (BYO your own key).
//
// What Omega adds over a plain agent loop: every tool call is a governed, receipt-backed effect (see the
// governed-process quickstart, quickstart.mjs). Here we show the reasoning surface; that one shows the governance.
//
//   OPENAI_API_KEY=sk-... node packages/sdk/examples/llm-agent.mjs
// Without OPENAI_API_KEY it exits 2 before any request, unless OMEGA_BASE_URL points at another endpoint.
// (Or swap the provider for Anthropic / a local OpenAI-compatible endpoint — nothing here is Gemini-specific.)

import { runAgent, tool } from "../dist/index.js";
import { createOmegaChatModelProvider } from "../../model-chat-provider/dist/index.js";

// 1. A model provider — bring your own. Point baseUrl/model at OpenAI, Anthropic, or any OpenAI-compatible host.
if (!process.env.OPENAI_API_KEY && !process.env.OMEGA_BASE_URL) {
  console.error("OPENAI_API_KEY is not set: this example calls the OpenAI API. Export it, or set OMEGA_BASE_URL to another endpoint.");
  process.exit(2);
}
const provider = createOmegaChatModelProvider({
  id: "openai",
  model: process.env.OMEGA_MODEL ?? "gpt-6-luna",
  // OpenAI takes tools for gpt-6-luna on Chat Completions only with reasoning off.
  ...(process.env.OMEGA_MODEL ? {} : { reasoningEffort: "none" }),
  baseUrl: process.env.OMEGA_BASE_URL ?? "https://api.openai.com/v1",
  apiKey: process.env.OPENAI_API_KEY
});

// 2. Typed tools — a bare field-map schema, no wrapper ceremony.
const getPrice = tool({
  name: "get_price",
  description: "Unit price of an item.",
  inputSchema: { item: "string" },
  execute: ({ item }) => ({ price: item === "widget" ? 10 : 7.5 })
});
const applyTax = tool({
  name: "apply_tax",
  description: "Apply a tax percentage to an amount.",
  inputSchema: { amount: "number", rate_percent: "number" },
  execute: ({ amount, rate_percent }) => ({ total: Number(amount) * (1 + Number(rate_percent) / 100) })
});

// 3. Run it — spec + question + the provider. The agent plans, calls the tools, and returns the answer.
const result = await runAgent(
  {
    name: "Pricing",
    instructions: "Use the tools to compute the answer. Reply with just the final number.",
    model: provider.id,
    tools: [getPrice, applyTax]
  },
  "What is the total cost, including 8% tax, of three widgets?",
  { providers: [provider] }
);

console.log(result.content);
