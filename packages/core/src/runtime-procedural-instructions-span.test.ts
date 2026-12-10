/**
 * P2b follow-up (traceai finding, main 11-17): default-on procedural instructions must not add a
 * "memory.procedures.admitted" span to ordinary runs. Evidence (and so the span) exists only when procedures are
 * actually considered: an explicit own true, or the default with host approval authority.
 */
import { describe, expect, it } from "vitest";
import { createMemoryPromotionQueue } from "@omega/memory";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { renderProceduralInstructions } from "./runtime-procedural-instructions.js";
import type { AgentSpec, RunInput, RuntimeContext } from "./types.js";

const input = { input: "Help.", orgId: "org-one" } as RunInput;
const context = { runId: "run", traceId: "trace", sessionId: "s" } as RuntimeContext;
const agent = (memory: Record<string, unknown> | undefined): AgentSpec =>
  ({ id: "assistant", name: "Assistant", instructions: "Answer.", model: "m", ...(memory === undefined ? {} : { memory }) }) as unknown as AgentSpec;
const active = { enabled: true, scopes: ["org"] };

describe("procedures span only when procedures are considered", () => {
  it("DEFAULT_NO_AUTHORITY_NO_EVIDENCE: an ordinary run (no host approvals) yields no evidence, so no span", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    for (const memory of [active, { enabled: false, scopes: ["org"] }, { enabled: true, scopes: [] }]) {
      const out = await renderProceduralInstructions(store, agent(memory), input, context, undefined);
      expect(out).toEqual({ text: "" });
    }
  });

  it("DEFAULT_INACTIVE_WITH_AUTHORITY_NO_EVIDENCE: approvals configured but memory inactive -> no span", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const out = await renderProceduralInstructions(store, agent({ enabled: false, scopes: ["org"] }), input, context, createMemoryPromotionQueue());
    expect(out).toEqual({ text: "" });
  });

  it("DEFAULT_WITH_AUTHORITY_RECORDS_EVIDENCE: approvals configured and memory active -> evidence (span) as designed", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const out = await renderProceduralInstructions(store, agent(active), input, context, createMemoryPromotionQueue());
    expect(out.evidence).toBeDefined();
  });

  it("EXPLICIT_TRUE_KEEPS_PRE_P2B_EVIDENCE: an own true still reports inactive / authority_unavailable", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    const inactive = await renderProceduralInstructions(store, agent({ enabled: false, scopes: ["org"], proceduralInstructions: true }), input, context, undefined);
    expect(inactive.evidence?.["outcome"]).toBe("inactive");
    const unavailable = await renderProceduralInstructions(store, agent({ ...active, proceduralInstructions: true }), input, context, undefined);
    expect(unavailable.evidence?.["outcome"]).toBe("authority_unavailable");
  });

  it("OWN_FALSE_AND_NO_MEMORY_POLICY_STAY_SILENT", async () => {
    const store = new InMemoryMemoryStore({ embedder: null });
    expect(await renderProceduralInstructions(store, agent({ ...active, proceduralInstructions: false }), input, context, createMemoryPromotionQueue())).toEqual({ text: "" });
    expect(await renderProceduralInstructions(store, agent(undefined), input, context, createMemoryPromotionQueue())).toEqual({ text: "" });
  });
});
