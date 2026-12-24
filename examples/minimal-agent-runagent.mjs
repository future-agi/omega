// The smallest Omega idiom: import the framework primitives + a provider, declare tools (bare
// field-map schemas — no jsonObjectSchema wrapper), then `runAgent(spec, input, { providers })` —
// no explicit app/registry/defaultAgent ceremony. Three wiring concepts: tool, provider, runAgent.
// Mirrors the head-to-head pricing task so the count is comparable to the LangGraph `create_agent`
// example in examples/head-to-head-langgraph/langgraph_agent.py. Needs OPENAI_API_KEY to run (exits 2 without it).
import { runAgent, tool } from "@omega/core";
import { createOmegaChatModelProvider } from "../packages/model-chat-provider/dist/index.js";

if (!process.env.OPENAI_API_KEY) { console.error("OPENAI_API_KEY is not set: this example calls the OpenAI API. Export it and re-run."); process.exit(2); }
const baseUrl = process.env.OPENAI_BASE_URL ?? process.env.OMEGA_MODEL_BASE_URL ?? "https://api.openai.com/v1";
const model = process.env.OMEGA_MODEL ?? "gpt-6-luna";
// On Chat Completions, OpenAI takes tools from a GPT-6 model only with its reasoning off.
const reasoning = model.startsWith("gpt-6") ? { reasoningEffort: "none" } : {};
const provider = createOmegaChatModelProvider({ id: "openai", model, baseUrl, apiKey: process.env.OPENAI_API_KEY, ...reasoning });
const getPrice = tool({ name: "get_price", description: "Unit price of an item.", inputSchema: { item: "string" }, execute: ({ item }) => ({ price: item === "widget" ? 10 : 7.5 }) });
const add = tool({ name: "add", description: "Add two numbers.", inputSchema: { a: "number", b: "number" }, execute: ({ a, b }) => ({ sum: Number(a) + Number(b) }) });
const applyTax = tool({ name: "apply_tax", description: "Apply a tax percentage.", inputSchema: { amount: "number", rate_percent: "number" }, execute: ({ amount, rate_percent }) => ({ total: Number(amount) * (1 + Number(rate_percent) / 100) }) });

const result = await runAgent(
  { name: "Pricing", instructions: "Use the tools; reply with the final number.", model: provider.id, tools: [getPrice, add, applyTax] },
  "What is the total cost, including 8% tax, of one widget and two gadgets? Use the tools; reply with the final number.",
  { providers: [provider] }
);
console.log(result.content);
