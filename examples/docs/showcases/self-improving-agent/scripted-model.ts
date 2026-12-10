// Test plumbing, not shown on the page: the scripted model that plays the three agents in CI. It
// reads what each request showed the model (the system prompt, the messages, this run's tool
// results) and answers as a model would. The replay serves each answer in OpenAI's wire format, so
// the real provider code parses it; the runtime, organs, tools, approvals, stores and gates are real.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

/** What the tool writer answers: one function, its tests and its input schema. */
export const WRITTEN_TOOL = {
  code:
    "function p95_latency(input) { const s = [...input.samples].sort((a, b) => a - b); " +
    "return { p95: s[Math.ceil(0.95 * s.length) - 1] }; }",
  description: "The 95th percentile of latency samples, by nearest rank.",
  tests: [
    {
      name: "ten samples",
      input: { samples: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
      assertion: "equals",
      expected: { p95: 10 }
    },
    { name: "one sample", input: { samples: [42] }, assertion: "equals", expected: { p95: 42 } }
  ],
  inputSchema: { samples: { type: "array", items: { type: "number" } } }
};

const SERVICES = ["checkout", "search", "media", "payments", "cart", "inventory", "orders", "auth"];

/** A short, stable tag per question, so every tool call id in one run is unique and readable. */
function tagOf(text: string): string {
  let hash = 2166136261;
  for (const char of text) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  return `q${hash.toString(36)}`;
}

function parse(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return output;
  }
}

function analyst(view: ModelRequestView): ReplyOptions {
  const text = [view.system, ...view.messages.map((m) => m.text)].join("\n");
  // The question is the first line: on the Anthropic wire the runtime's transient hints (which can
  // name another service) ride at the end of that same user message instead of in the system prompt.
  const question = (view.messages.find((m) => m.role === "user")?.text ?? "").split("\n")[0]!;
  const service = SERVICES.find((name) => question.includes(name)) ?? "";
  const tag = tagOf(question);
  const results = view.toolResults.map((r) => ({ id: r.callId, value: parse(r.output) }));
  const call = (name: string, args: Record<string, unknown>): ReplyOptions => ({
    toolCalls: [{ id: `${tag}_${name}_${results.length + 1}`, name, arguments: args }]
  });

  const p95 = results.find((r) => r.id.includes("_p95_latency_"))?.value as { p95?: number };
  if (p95?.p95 !== undefined) return { text: `The p95 latency of ${service} is ${p95.p95} ms.` };

  const samples = results.filter((r) => Array.isArray(r.value)).at(-1)?.value as number[] | undefined;
  if (samples !== undefined) {
    const offered = view.tools.includes("p95_latency");
    const forged = results.find((r) => r.id.includes("_forge_tool_"))?.value as
      | { adopted?: boolean }
      | undefined;
    if (!offered && forged === undefined) {
      const reason = "No tool computes a percentile of latency samples.";
      return call("forge_tool", { capability: "p95_latency", reason });
    }
    if (!offered) return { text: `I cannot compute the p95 of ${service} without a tool.` };
    const refuted = text.includes("[ADVERSARIAL-VERIFY]");
    const computeRule = view.system.includes("never read it off the samples");
    if (samples.length >= 20 && !refuted && !computeRule) {
      // Reads the slowest sample off a long list and calls it the p95: the mistake the check catches.
      return { text: `The p95 latency of ${service} is ${Math.max(...samples)} ms.` };
    }
    return call("p95_latency", { samples });
  }

  const fiveMinutes =
    view.system.includes("window 5m") || // the instruction the learning loop added
    text.includes("FRESH-START") || // a restart from a brief that carries the runbook
    /\[TOOL-SKILL\][^\n]*fetch_latency[^\n]*FAIL[^\n]*1h/.test(text); // tool skill's caution
  return call("fetch_latency", { service, window: fiveMinutes ? "5m" : "1h" });
}

function judge(view: ModelRequestView): ReplyOptions {
  const prompt = view.messages.map((m) => m.text).join("\n");
  const stuck = /Last outcome:[^\n]*failed/.test(prompt);
  const verdict = stuck
    ? { confidence: 0.05, rationale: "The same query failed twice; the runbook names another window." }
    : { confidence: 0.8, rationale: "The last call returned data." };
  return { text: JSON.stringify(verdict) };
}

/** The scripted model: one reply per request, from what that request showed the model. */
export function scriptedModel(view: ModelRequestView): ReplyOptions {
  const said = view.messages.map((m) => m.text).join("\n");
  if (said.includes("tool-forging codegen engine")) return { text: JSON.stringify(WRITTEN_TOOL) };
  if (view.system.includes("Judge whether the agent is making progress")) return judge(view);
  if (view.system.includes("Answer latency questions")) return analyst(view);
  throw new Error(`The scripted model does not play this agent: ${view.system.slice(0, 80)}`);
}
