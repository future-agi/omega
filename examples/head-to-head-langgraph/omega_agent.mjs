// Omega side of the Omega-vs-LangGraph head-to-head (see experiments/head-to-head-langgraph/README.md).
// Same task, same model (gpt-4o-mini), same tool semantics as the LangGraph side. Emits a JSON
// metrics line to stdout. OMEGA_FAIL_FIRST=1 enables the reliability variant (get_price raises
// once). The "framework expression" region between the FE markers is what the LoC metric counts.
import { createOmega, agent, tool, jsonObjectSchema } from "@omega/core";
import { createOmegaChatModelProvider } from "../../packages/model-chat-provider/dist/index.js";
import { loadOptionalEnvFile } from "../load-env.mjs";

loadOptionalEnvFile();
if (!process.env.OPENAI_API_KEY) {
  process.stdout.write(JSON.stringify({ error: "no OPENAI_API_KEY" }));
  process.exit(2);
}

const PROMPT = "What is the total cost, including 8% tax, of one widget and two gadgets? Use the tools and reply with only the final number.";
const PRICES = { widget: 10, gadget: 25 };
let priceCalls = 0;
const failFirst = process.env.OMEGA_FAIL_FIRST === "1";

// ---- BEGIN framework expression (LoC counted) ----
const getPrice = tool({
  name: "get_price",
  description: "Return the unit price in dollars of an item ('widget' or 'gadget').",
  inputSchema: jsonObjectSchema({ item: "string" }),
  async execute({ item }) {
    priceCalls += 1;
    if (failFirst && priceCalls === 1) throw new Error("price service temporarily unavailable, retry");
    const price = PRICES[String(item).toLowerCase()];
    if (price === undefined) throw new Error(`unknown item: ${item}`);
    return { price };
  }
});
const add = tool({
  name: "add",
  description: "Add two numbers and return the sum.",
  inputSchema: jsonObjectSchema({ a: "number", b: "number" }),
  async execute({ a, b }) {
    return { sum: Number(a) + Number(b) };
  }
});
const applyTax = tool({
  name: "apply_tax",
  description: "Apply a percentage tax to an amount and return the total.",
  inputSchema: jsonObjectSchema({ amount: "number", rate_percent: "number" }),
  async execute({ amount, rate_percent }) {
    return { total: Number(amount) * (1 + Number(rate_percent) / 100) };
  }
});
const baseUrl = process.env.OPENAI_BASE_URL ?? process.env.OMEGA_MODEL_BASE_URL ?? "https://api.openai.com/v1";
const provider = createOmegaChatModelProvider({ id: "openai-chat", model: process.env.OMEGA_MODEL ?? "gpt-4o-mini", baseUrl, apiKey: process.env.OPENAI_API_KEY });
const shopper = agent({
  id: "shopper",
  name: "Shopper",
  instructions: "You compute costs using the provided tools. Always use the tools for prices and arithmetic. Reply with only the final number.",
  model: provider.id,
  tools: [getPrice, add, applyTax],
  sandbox: "none"
});
const omega = createOmega({ providers: [provider], agents: [shopper], defaultAgent: "shopper", maxTurns: 12 });
const result = await omega.run(PROMPT);
// ---- END framework expression ----

const content = typeof result.content === "string" ? result.content : JSON.stringify(result.content);
const modelCalls = (result.messages ?? []).filter((m) => m.role === "assistant").length;
const expected = 64.8;
const num = (content.match(/\d+(?:\.\d+)?/g) || []).map(Number);
const solved = num.some((n) => Math.abs(n - expected) < 0.005);
process.stdout.write(JSON.stringify({
  framework: "omega",
  variant: failFirst ? "B-recover" : "A",
  solved,
  finalAnswer: content.slice(0, 120),
  modelCalls,
  priceToolCalls: priceCalls,
  totalMessages: (result.messages ?? []).length,
  tokens: result.usage ?? null
}));
