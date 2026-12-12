// Omega side of the MULTI-AGENT (sequential pipeline) head-to-head. A 3-stage team
// planner -> solver(tools) -> verifier solves a verifiable arithmetic task. Same model
// (gpt-4o-mini), same tools, same task as the LangGraph sequential pipeline. Emits JSON metrics.
// The region between the FE markers is what the LoC metric counts.
import { createOmega, defineTeam, agent, tool, jsonObjectSchema } from "@omega/core";
import { createOmegaChatModelProvider } from "../../packages/model-chat-provider/dist/index.js";
import { loadOptionalEnvFile } from "../load-env.mjs";

loadOptionalEnvFile();
if (!process.env.OPENAI_API_KEY) {
  process.stdout.write(JSON.stringify({ error: "no OPENAI_API_KEY" }));
  process.exit(2);
}

const PROMPT = "A widget and two gadgets are purchased, with 8% sales tax on the subtotal. What is the total cost?";

// ---- BEGIN framework expression (LoC counted) ----
const getPrice = tool({
  name: "get_price",
  description: "Return the unit price in dollars of an item ('widget' or 'gadget').",
  inputSchema: jsonObjectSchema({ item: "string" }),
  async execute({ item }) {
    const price = { widget: 10, gadget: 25 }[String(item).toLowerCase()];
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
const planner = agent({ id: "planner", name: "Planner", instructions: "Break the purchasing question into explicit arithmetic steps (which prices to fetch, what to add, what tax to apply). Output the plan only.", model: provider.id, sandbox: "none" });
const solver = agent({ id: "solver", name: "Solver", instructions: "Follow the plan. Use get_price, add, and apply_tax to compute the total. State the computed total.", model: provider.id, tools: [getPrice, add, applyTax], sandbox: "none" });
const verifier = agent({ id: "verifier", name: "Verifier", instructions: "Check the solver's arithmetic and reply with ONLY the final total as a number.", model: provider.id, sandbox: "none" });
const team = defineTeam({ name: "Purchasing Team", agents: [planner, solver, verifier] });
const omega = createOmega({ providers: [provider], agents: [planner, solver, verifier] });
const result = await omega.runWorkflow(team, PROMPT);
// ---- END framework expression ----

const content = typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? result.output ?? "");
const nums = (content.match(/\d+(?:\.\d+)?/g) || []).map(Number);
const solved = nums.some((n) => Math.abs(n - 64.8) < 0.005);
process.stdout.write(JSON.stringify({ framework: "omega", topology: "sequential", solved, finalAnswer: content.slice(0, 120), status: result.status }));
