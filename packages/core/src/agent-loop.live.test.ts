import { describe, expect, it } from "vitest";
import { createOmega, jsonObjectOutput, modelRouter, tool } from "./framework.js";
import { renderPromptVersion, createPromptVersion } from "./prompts.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

/**
 * LIVE agent-loop scenarios on every vendor the machine can reach (see live-matrix.live.test.ts for the
 * switches). Each one asserts what Omega must do with a real model, never the model's wording:
 * tool call -> result reaches the model; runJson returns schema-valid JSON; streamed deltas arrive in order
 * and join to the answer; a handoff lands on the target agent with the user's context; a router whose first
 * route is dead answers from the second; a prompt template's rendered text steers the agent; history
 * carried by the caller is used. Vertex is capped at 12 calls per lane, so it skips tool calling, structured output and the handoff (recorded in round 1, 6 calls); the
 * retry middleware scenario is in agent-loop-b.live.test.ts.
 */
const matrix = await probeLiveModelMatrix({ requireOptIn: true });
// The default Ollama model is a tiny local one: its model-dependent assertions run only when asked for, so the default unit suite stays model-free.
const ollamaOptIn = process.env.OMEGA_LIVE_MATRIX === "1" || Boolean(process.env.OMEGA_LIVE_MODEL_OLLAMA);
console.info(`[agent-loop.live] ${liveMatrixSummary(matrix)}`);
const TIMEOUT = 180_000;

/**
 * The vendor's real provider (withCallBudget hides stream(), so it would never exercise vendor SSE) behind a
 * recorder: it keeps stream() when the provider has one, captures every request, and enforces the call cap itself.
 */
function recorded(vendor: { createModel(): ModelProvider }, maxCalls: number) {
  const raw = Object.getPrototypeOf(vendor.createModel()) as ModelProvider;
  const requests: ModelRequest[] = [];
  const counts = { generate: 0, stream: 0 };
  const admit = (request: ModelRequest) => {
    if (requests.length >= maxCalls) throw new Error(`live call cap ${maxCalls} reached`);
    requests.push(request);
  };
  const model = Object.create(raw) as ModelProvider;
  Object.defineProperty(model, "generate", { value: (r: ModelRequest) => { admit(r); counts.generate += 1; return raw.generate(capRequest(r)); } });
  if (typeof raw.stream === "function") {
    Object.defineProperty(model, "stream", { value: (r: ModelRequest): AsyncIterable<ModelStreamEvent> => { admit(r); counts.stream += 1; return raw.stream!(capRequest(r)); } });
  }
  return { model, requests, counts, canStream: typeof raw.stream === "function" };
}
/** Free and trial tiers (Groq, Cohere, OpenRouter) throttle on output tokens per minute: every request carries a cap. */
const OUTPUT_CAP = 900;
const capRequest = (r: ModelRequest): ModelRequest => ({ ...r, maxOutputTokens: Math.min(r.maxOutputTokens ?? OUTPUT_CAP, OUTPUT_CAP) });
const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));

for (const vendor of matrix) {
  // Vertex is capped at 12 calls per lane: tool calling, structured output and handoff ran in round 1. Set
  // OMEGA_LIVE_VERTEX_FULL=1 to run them on Vertex too (about 8 more calls).
  const lean = vendor.vendor === "vertex" && process.env.OMEGA_LIVE_VERTEX_FULL !== "1";
  // The default Ollama model (qwen2.5:0.5b) is too small to call a tool or route a handoff reliably; name a bigger one
  // with OMEGA_LIVE_MODEL_OLLAMA (qwen2.5:3b does tool calls) to run those on it.
  const tiny = vendor.vendor === "ollama" && !process.env.OMEGA_LIVE_MODEL_OLLAMA;
  describe.skipIf(!vendor.available || (vendor.vendor === "ollama" && !ollamaOptIn))(vendor.title, () => {
    it.skipIf(tiny || lean)("tool calling: the tool runs once with the model's arguments and the answer uses its result", { timeout: TIMEOUT }, async () => {
      const rec = recorded(vendor, 4);
      const model = rec.model;
      const seen: string[] = [];
      const lookup = tool({
        name: "lookup_code",
        description: "Returns the secret access code for a room number such as 12.",
        inputSchema: { room: "string" },
        execute: ({ room }: { room: string }) => { seen.push(String(room)); return { code: "ZEBRA-4471" }; }
      });
      const app = createOmega({ providers: [model], tools: [lookup], agents: [{ id: "a", name: "a", instructions: "Use lookup_code to get codes; never guess them. Quote the code exactly.", model: model.id, tools: ["lookup_code"] }], defaultAgent: "a" });
      const out = await app.run("What is the access code for room 12?");
      expect(seen.length).toBeGreaterThanOrEqual(1);
      expect(seen[0]).toContain("12");
      expect(out.toolResults[0]!.ok).toBe(true);
      // What Omega did: the request after the tool ran carries the tool message with the tool's result.
      const afterTool = rec.requests.at(-1)!;
      expect(afterTool.messages.some((m) => m.role === "tool" && text(m.content).includes("ZEBRA-4471"))).toBe(true);
      expect(rec.requests[0]!.tools?.map((t) => t.name)).toEqual(["lookup_code"]);
    });

    it.skipIf(lean)("structured output: runJson returns schema-valid JSON", { timeout: TIMEOUT }, async () => {
      const model = Object.create(vendor.createModel({ maxCalls: 3 }), {}) as ModelProvider;
      const real = Object.getPrototypeOf(model) as ModelProvider;
      Object.defineProperty(model, "generate", { value: (r: ModelRequest) => real.generate(capRequest(r)) });
      const app = createOmega({ providers: [model], agents: [{ id: "a", name: "a", instructions: "Answer only with the requested JSON.", model: model.id }], defaultAgent: "a" });
      const r = await app.runJson("Give the capital city of France and its country.", { output: jsonObjectOutput({ city: "string", country: "string" }) });
      expect(typeof (r.value as { city: unknown }).city).toBe("string");
      expect(typeof (r.value as { country: unknown }).country).toBe("string");
      expect(r.validation.passed).toBe(true);
    });

    it.skipIf(tiny || lean)("handoff: the request lands on the target agent, which sees the user's own words", { timeout: TIMEOUT }, async () => {
      const rec = recorded(vendor, 5);
      const model = rec.model;
      const app = createOmega({
        providers: [model],
        agents: [
          { id: "triage", name: "triage", instructions: "You only route. For ANY question about an invoice or refund, your whole reply is one call of the omega_handoff tool with the arguments {\"agent\":\"billing\",\"reason\":\"invoice or refund question\"}. Never answer in text.", model: model.id, handoffs: ["billing"] },
          { id: "billing", name: "billing", instructions: "You are the billing desk. Answer in one short sentence.", model: model.id }
        ],
        defaultAgent: "triage"
      });
      const out = await app.run("Please refund invoice INV-90210.", { maxHandoffs: 1 });
      expect(out.agentId).toBe("billing");
      // The billing agent's own request has its system prompt and a user turn that restates the original ask.
      const billing = rec.requests.find((r) => text(r.messages[0]?.content).includes("billing desk"))!;
      expect(billing).toBeDefined();
      expect(billing.messages.filter((m) => m.role === "user").map((m) => text(m.content)).join("\n")).toContain("Original request: Please refund invoice INV-90210");
    });

    it.skipIf(!vendor.available || !recorded(vendor, 1).canStream)("streaming: the vendor's own stream() is used; many deltas arrive in order and join to the answer", { timeout: TIMEOUT }, async () => {
      const rec = recorded(vendor, 2);
      const app = createOmega({ providers: [rec.model], agents: [{ id: "a", name: "a", instructions: "Reply with two paragraphs of at least thirty words each.", model: rec.model.id }], defaultAgent: "a" });
      const events: ModelStreamEvent[] = [];
      const out = await app.run("Describe the sea at length.", { onModelStreamEvent: (e: ModelStreamEvent) => { events.push(e); } });
      expect(rec.counts.stream).toBe(1);
      expect(rec.counts.generate).toBe(0);
      expect(events[0]!.kind).toBe("model.stream.started");
      const completed = events.at(-1)!;
      expect(completed.kind).toBe("model.stream.completed");
      expect(completed.metadata?.fallback).not.toBe(true); // a real stream, not generate() wrapped as one delta
      const deltas = events.filter((e) => e.kind === "model.stream.delta").map((e) => String(e.content));
      expect(deltas.length).toBeGreaterThan(1);
      expect(deltas.join("").trim()).toBe(String(out.content).trim());
    });

    it("router: a dead first route falls through to this vendor, which answers", { timeout: TIMEOUT }, async () => {
      const rec = recorded(vendor, 2);
      const real = rec.model;
      const dead = scriptedModel({ id: "dead", turns: [new Error("route down")] });
      const router = modelRouter({ id: "live-router", providers: [dead, real] });
      const app = createOmega({ providers: [router], agents: [{ id: "a", name: "a", instructions: "Answer briefly.", model: "live-router" }], defaultAgent: "a" });
      const out = await app.run("Say hello.");
      expect(dead.calls).toBe(1);
      expect(rec.requests).toHaveLength(1);
      expect(String(out.content).length).toBeGreaterThan(0);
    });

    it("prompts and short-term memory: a rendered template steers the agent and caller history is used", { timeout: TIMEOUT }, async () => {
      const rec = recorded(vendor, 2);
      const model = rec.model;
      const v = createPromptVersion({ name: "Keeper", template: "You remember what the user told you. The house keyword is {{kw}}. Answer in one short sentence.", variables: [{ name: "kw", type: "string", required: true }] });
      const instructions = renderPromptVersion(v, { kw: "quokka" }).rendered;
      const app = createOmega({ providers: [model], agents: [{ id: "a", name: "a", instructions, model: model.id }], defaultAgent: "a" });
      const out = await app.run({ input: "What city did I say I live in, and what is the house keyword?", history: [{ role: "user", content: "I live in Lisbon." }, { role: "assistant", content: "Noted." }] });
      // What Omega sent: the rendered template as the system prompt, and the caller's history before the new turn.
      const sent = rec.requests[0]!.messages;
      expect(text(sent[0]!.content)).toContain("The house keyword is quokka");
      expect(sent.map((m) => text(m.content)).findIndex((c) => c.includes("I live in Lisbon"))).toBeGreaterThan(0);
      expect(sent.filter((m) => m.role === "user").map((m) => text(m.content)).join("\n")).toContain("What city did I say");
      expect(String(out.content).length).toBeGreaterThan(0);
    });
  });
}
