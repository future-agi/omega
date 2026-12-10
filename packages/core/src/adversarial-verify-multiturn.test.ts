// Multi-turn adversarial verification awareness: prompt framing, long-conversation initial-goal
// retention, mutating metadata propagation, and bounded default continuation on multi-turn runs.
import { describe, expect, it } from "vitest";
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  buildAdversarialVerifyPrompt,
  type AdversarialVerifyInput
} from "./adversarial-verify.js";
import { ProviderRegistry } from "./models.js";
import { adversarialVerificationEvidence } from "./runtime-adversarial-evidence.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { AgentSpec, Message, ModelProvider, ModelResponse } from "./types.js";

describe("buildAdversarialVerifyPrompt multi-turn framing", () => {
  it("is byte-identical when hasPriorHistory is absent or false and adds multi-turn guidance when true", () => {
    const base = { task: "Yes, please proceed.", claimedSolution: "Done.", evidence: "ok" };
    const without = buildAdversarialVerifyPrompt(base);
    const explicitFalse = buildAdversarialVerifyPrompt({ ...base, hasPriorHistory: false });
    const multiTurn = buildAdversarialVerifyPrompt({ ...base, hasPriorHistory: true });

    expect(explicitFalse).toBe(without);
    expect(without).not.toContain("ongoing multi-turn conversation");
    expect(multiTurn).toContain("ongoing multi-turn conversation");
  });
});

describe("adversarialVerificationEvidence long multi-turn transcript retention", () => {
  it("retains the initial user request alongside the newest messages when transcript exceeds 20 messages", () => {
    const messages: Message[] = [
      { role: "system", content: "Support policy." },
      { role: "user", content: "INITIAL_CUSTOMER_GOAL: change booking REC-42 to May 20" },
      ...Array.from({ length: 24 }, (_, i) => ({
        role: (i % 2 === 0 ? "assistant" : "user") as "assistant" | "user",
        content: `follow-up turn ${i + 1}`
      })),
      { role: "user", content: "Yes, please confirm." }
    ];
    const evidence = adversarialVerificationEvidence(messages, [])!;
    expect(evidence).toContain("INITIAL_CUSTOMER_GOAL: change booking REC-42 to May 20");
    expect(evidence).toContain("Yes, please confirm.");
    expect(evidence.length).toBeLessThanOrEqual(30_000);
  });
});

describe("OmegaRuntime multi-turn adversarial verification wiring", () => {
  function makeSetup(explicitContinuations?: { readonly maxContinuations: number }) {
    const seenInputs: AdversarialVerifyInput[] = [];
    let workerCalls = 0;
    const provider: ModelProvider = {
      id: "mt-verify-model",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        workerCalls += 1;
        if (workerCalls === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "c1", name: "lookup_item", arguments: {} },
              { id: "c2", name: "calc_helper", arguments: {} },
              { id: "c3", name: "update_item", arguments: {} }
            ]
          };
        }
        return { content: "Updated item successfully." };
      }
    };

    const tools = new ToolRegistry()
      .register({
        ...defineTool({
          name: "lookup_item",
          description: "Read item",
          inputSchema: { type: "object", properties: {} },
          annotations: { readOnly: true },
          execute: () => ({ status: "ok" })
        }),
        mutating: false
      } as never)
      .register(
        defineTool({
          name: "calc_helper",
          description: "Pure helper without readOnly or mutating",
          inputSchema: { type: "object", properties: {} },
          execute: () => "42"
        })
      )
      .register({
        ...defineTool({
          name: "update_item",
          description: "Mutate item",
          inputSchema: { type: "object", properties: {} },
          execute: () => ({ updated: true })
        }),
        mutating: true
      } as never);

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      maxTurns: 12,
      adversarialVerify: {
        maxRetries: 1,
        exhaustion: "deliver_refuted",
        ...(explicitContinuations !== undefined ? { continueOnRefutation: explicitContinuations } : {}),
        verifier: {
          async verify(input) {
            seenInputs.push(input);
            return {
              protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
              verdict: "likely_wrong",
              accept: false,
              refutation: "still needs check"
            };
          }
        }
      }
    });

    const agent: AgentSpec = {
      id: "agent-mt",
      name: "Agent",
      model: "mt-verify-model",
      instructions: "Help the user.",
      tools: ["lookup_item", "calc_helper", "update_item"],
      sandbox: { mode: "none" }
    };

    return { runtime, agent, seenInputs, workerCalls: () => workerCalls };
  }

  it("propagates mutating metadata and keeps default 2 continuations on single-shot runs (no history)", async () => {
    const f = makeSetup();
    await f.runtime.run(f.agent, { input: "Update the item." });
    // 1 initial + 1 repair + 2 continuations = 4 verifier calls
    expect(f.seenInputs).toHaveLength(4);
    expect(f.seenInputs[0]!.hasPriorHistory).toBeUndefined();
    expect(f.seenInputs[0]!.toolkitDeclaresMutating).toBe(true);
    expect(f.seenInputs[0]!.toolCalls).toEqual([
      { name: "lookup_item", readOnly: true, ok: true, mutating: false },
      { name: "calc_helper", readOnly: false, ok: true },
      { name: "update_item", readOnly: false, ok: true, mutating: true }
    ]);
  });

  it("propagates hasPriorHistory and keeps the default continueOnRefutation on multi-turn runs", async () => {
    const f = makeSetup();
    await f.runtime.run(f.agent, {
      input: "Yes, go ahead.",
      history: [
        { role: "user", content: "Please update item 1." },
        { role: "assistant", content: "Please confirm." }
      ]
    });
    // The documented default (on, 2 continuations) applies to follow-up turns too:
    // 1 initial + 1 repair + 2 continuations = 4 verifier calls.
    expect(f.seenInputs).toHaveLength(4);
    expect(f.seenInputs[0]!.hasPriorHistory).toBe(true);
    expect(f.seenInputs[0]!.toolkitDeclaresMutating).toBe(true);
  });

  it("honors an explicit continueOnRefutation opt-out on multi-turn runs", async () => {
    const f = makeSetup({ maxContinuations: 0 });
    await f.runtime.run(f.agent, {
      input: "Yes, go ahead.",
      history: [
        { role: "user", content: "Please update item 1." },
        { role: "assistant", content: "Please confirm." }
      ]
    });
    // 1 initial + 1 repair = 2 verifier calls.
    expect(f.seenInputs).toHaveLength(2);
    expect(f.seenInputs[0]!.hasPriorHistory).toBe(true);
  });
});
