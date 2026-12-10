import { describe, expect, it } from "vitest";
import { createMetacognitionFromProvider } from "./metacognition-port.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

/** The native route streams internal calls: answer its stream URL with the same reply as one SSE chunk. */
const vertexReply = (url: unknown, reply: unknown): Response => String(url).includes(":streamGenerateContent")
  ? new Response(`data: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } })
  : Response.json(reply);

describe("metacognition instructions at the native provider boundary", () => {
  it("delivers the judge instructions and preserves calibrated, low-confidence, and malformed outcomes", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let responseText = '{"confidence":0.8,"rationale":"The cited source provides the required evidence."}';
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      project: "fixture", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "fixture-token",
      fetch: async (url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return vertexReply(url, { candidates: [{ content: { role: "model", parts: [{ text: responseText }] }, finishReason: "STOP" }] });
      },
    });
    const instructions = "Assess the agent's calibrated confidence (feeling-of-knowing) for the current goal.";
    const monitor = createMetacognitionFromProvider(provider, {
      id: "native-contract-monitor", name: "Monitor", instructions, model: provider.id,
    });
    const context = { admitted: ["README.md describes the runtime."], lastAction: "file_read" };

    expect(await monitor.assessConfidence("Inspect the runtime evidence", context)).toEqual({
      confidence: 0.8, rationale: "The cited source provides the required evidence.",
    });
    responseText = '{"confidence":0.2,"rationale":"No test result has been observed."}';
    expect(await monitor.assessConfidence("Inspect the runtime evidence", context)).toEqual({
      confidence: 0.2, rationale: "No test result has been observed.",
    });
    responseText = "The result has no confidence JSON.";
    expect(await monitor.assessConfidence("Inspect the runtime evidence", context)).toEqual({
      confidence: 0.1, rationale: "parse-failure: defaulting to low confidence",
    });

    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      expect(body["systemInstruction"]).toEqual({ parts: [{ text: instructions }] });
      expect(JSON.stringify(body["contents"])).toContain("Return ONLY a JSON object with these exact fields");
      expect(JSON.stringify(body["contents"])).toContain("README.md describes the runtime.");
    }
  });
});
