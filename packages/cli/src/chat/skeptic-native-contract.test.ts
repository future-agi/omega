import { describe, expect, it } from "vitest";
import { createVertexGeminiStreamingProvider } from "@omega/core";
import { createChatModelSkepticVerifier } from "./omega-runtime.js";

describe("chat skeptic instructions at the native provider boundary", () => {
  it("delivers the independent skeptic role and preserves positive and negative verification outcomes", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let responseText = "VERDICT: CORRECT";
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      project: "fixture", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "fixture-token",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: responseText }] }, finishReason: "STOP" }] });
      },
    });
    const options = createChatModelSkepticVerifier({
      provider, getProvider: () => provider, getRunSignal: () => undefined, model: provider.id,
    });
    if (!("verifier" in options)) throw new Error("Expected the chat model skeptic verifier");
    const { verifier } = options;
    const input = {
      task: "Review the workspace and produce a cited release report",
      claimedSolution: "The report cites README.md and records the missing test configuration.",
      evidence: "README.md was read; no test configuration was found.",
    };
    expect(await verifier.verify(input)).toMatchObject({ verdict: "likely_correct", accept: true });
    responseText = "VERDICT: WRONG\nFLAW: The report claims tests passed without any executed result.";
    expect(await verifier.verify(input)).toMatchObject({
      verdict: "likely_wrong", accept: false,
      refutation: "The report claims tests passed without any executed result.",
    });
    responseText = "VERDICT: UNCERTAIN\nFLAW: The cited test result cannot be established from the evidence.";
    expect(await verifier.verify(input)).toMatchObject({ verdict: "uncertain", accept: false });

    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      expect(body["systemInstruction"]).toEqual({ parts: [{
        text: "You are an independent skeptic verifier. Try to refute the claimed solution with a concrete flaw.",
      }] });
      expect(JSON.stringify(body["contents"])).toContain("VERDICT: CORRECT");
      expect(JSON.stringify(body["contents"])).toContain(input.task);
      expect(JSON.stringify(body["contents"])).toContain(input.evidence);
    }
  });
});
