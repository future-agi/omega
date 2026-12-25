import { describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import {
  agent,
  createOmega,
  createPolicyPreMutationVerifier,
  detectReasoningEffortDrop,
  isAbstentionOrRefusalAnswer,
  isProviderRefusalError,
} from "./index.js";

function makeStubProvider(
  id: string,
  handler: (request: ModelRequest) => Promise<string> | string,
): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const text = await handler(request);
      return {
        content: text,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };
}

describe("@omega/sdk createOmega tribunal, fallbackModel, and preMutationVerifier wiring", () => {
  it("rescues upstream provider refusals automatically via fallbackModel", async () => {
    const primary = makeStubProvider("family-a", () => {
      throw new Error("HTTP 400: blocked by safety classifier refusal");
    });
    const fallback = makeStubProvider("family-b", () => "Verified scientific answer: C");

    const app = createOmega({
      providers: [primary, fallback],
      fallbackModel: fallback,
      agents: [agent({ id: "sci", model: "family-a", instructions: "Answer clearly." })],
    });

    const out = await app.run("Explain the molecular pathway.");
    expect(out.content).toBe("Verified scientific answer: C");
    expect(out.metadata?.fallbackUsed).toBe(true);
  });

  it("routes 2-lead consensus and escalates disagreements/abstentions to the adversarial tribunal", async () => {
    const leadA = makeStubProvider("lead-a", () => "42");
    const leadB = makeStubProvider("lead-b", () => "42");
    const judge = makeStubProvider("judge", () => "99");

    const consensusApp = createOmega({
      providers: [leadA, leadB, judge],
      tribunal: { models: [leadA, leadB], adjudicator: judge },
      agents: [agent({ id: "solver", model: "lead-a", instructions: "Solve." })],
    });
    const consensusOut = await consensusApp.run("6 * 7?");
    expect(consensusOut.content).toBe("42");
    expect(consensusOut.metadata?.tribunalRoute).toBe("consensus");

    const abstA = makeStubProvider("abst-a", () => "Unable to determine");
    const abstB = makeStubProvider("abst-b", () => "Unable to determine");
    const rescueJudge = makeStubProvider("rescue-judge", () => "1984");

    const abstApp = createOmega({
      providers: [abstA, abstB, rescueJudge],
      tribunal: { models: [abstA, abstB], adjudicator: rescueJudge },
      agents: [agent({ id: "solver", model: "abst-a", instructions: "Solve." })],
    });
    const abstOut = await abstApp.run("Publication year?");
    expect(abstOut.content).toBe("1984");
    expect(abstOut.metadata?.tribunalRoute).toBe("tribunal");
    expect(abstOut.metadata?.abstentionBlockedConsensus).toBe(true);
  });

  it("supports 3-lead orthogonal consensus via createOmega({ tribunal })", async () => {
    const leadA = makeStubProvider("m1", () => "Paris");
    const leadB = makeStubProvider("m2", () => "Lyon");
    const leadC = makeStubProvider("m3", () => "Paris");
    const judge = makeStubProvider("m-judge", () => "Marseille");

    const app = createOmega({
      providers: [leadA, leadB, leadC, judge],
      tribunal: { models: [leadA, leadB, leadC], adjudicator: judge },
      agents: [agent({ id: "geo", model: "m1", instructions: "Answer." })],
    });
    const out = await app.run("Capital of France?");
    expect(out.content).toBe("Paris");
    expect(out.metadata?.tribunalRoute).toBe("consensus");
  });

  it("applies pending-execution framing when preMutationVerifier is enabled and exposes SDK helpers", async () => {
    const provider = makeStubProvider(
      "support",
      () => "Proposed change for order #W900 ($50.00). Would you like me to proceed?",
    );
    const verifier = createPolicyPreMutationVerifier();
    const app = createOmega({
      providers: [provider],
      preMutationVerifier: verifier,
      agents: [agent({ id: "support", model: "support", instructions: "Assist." })],
    });

    const out = await app.run("Cancel order #W900");
    expect(out.content).toContain("No change has been submitted yet");
    expect(isProviderRefusalError("safety policy violation")).toBe(true);
    expect(isAbstentionOrRefusalAnswer("Unable to determine")).toBe(true);
    expect(detectReasoningEffortDrop({ requestedEffort: "high", reasoningTokens: 0 }).dropped).toBe(
      true,
    );
  });
});
