// Contract controls; NOT_RUN by the writer. afterModel is before held publication, not live delivery.
import { expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifyInput } from "./adversarial-verify.js";
import type { ModelProvider, ModelStreamEvent } from "./types.js";

for (const native of [true, false]) it.each(["output", "verifier", "none"] as const)(
  `afterModel replacement participates in %s publication (native=${native})`, async (gate) => {
    const events: ModelStreamEvent[] = [];
    const order: string[] = [];
    const provider: ModelProvider = { id: "middleware-stream", supports: ["text"], async generate() { return { content: "ORIGINAL" }; } };
    if (native) provider.stream = async function* () {
      yield { kind: "model.stream.delta", content: "ORIGINAL" };
      yield { kind: "model.stream.completed", response: { content: "ORIGINAL" } };
    };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), middleware: [{
      name: "replace", afterModel(response) {
        order.push("middleware");
        expect(response.content).toBe("ORIGINAL");
        if (gate === "none") expect(events.some((e) => e.kind === "model.stream.delta" && e.content === "ORIGINAL")).toBe(true);
        else expect(events).toEqual([]);
        return { ...response, content: "REPLACED" };
      },
    }],
    ...(gate === "output" ? { guardrailChecks: [{ id: "output", stages: ["output" as const], check({ text }: { text: string }) {
      order.push("check");
      expect(events).toEqual([]);
      expect(text).toBe("REPLACED");
      return { action: "pass" as const };
    } }] } : {}),
    ...(gate === "verifier" ? { adversarialVerify: { maxRetries: 0, exhaustion: "fail_closed" as const, verifier: { async verify(input: AdversarialVerifyInput) {
      order.push("check");
      expect(events).toEqual([]);
      expect(input.claimedSolution).toBe("REPLACED");
      return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct" as const, accept: true };
    } } } } : {}),
    });
    const result = await runtime.run({ id: "fixture", name: "fixture", model: provider.id, instructions: "fixture", tools: [], sandbox: { mode: "none" },
      ...(gate === "output" ? { guardrails: [{ id: "output", description: "fixture", severity: "block" as const }] } : {}),
    }, { input: "fixture" }, {
      onModelResponse(response) { order.push("diagnostic"); expect(response.content).toBe("ORIGINAL"); },
      onModelStreamEvent(event) { events.push(structuredClone(event)); },
    });
    expect(result.content).toBe("REPLACED");
    expect(order).toEqual(gate === "none" ? ["diagnostic", "middleware"] : ["diagnostic", "middleware", "check"]);
    expect(events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content)).toEqual([gate === "none" ? "ORIGINAL" : "REPLACED"]);
  },
);
