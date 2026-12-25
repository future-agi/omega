import { describe, expect, it } from "vitest";
import { BedrockConverseProvider } from "./bedrock-provider.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

/** A region is a part of the host that gets the credential of the request. */
describe("a region in the host of a provider", () => {
  const asked: string[] = [];
  const fetchHere = async (input: RequestInfo | URL): Promise<Response> => {
    asked.push(new URL(input instanceof Request ? input.url : String(input)).host);
    return Response.json({}, { status: 400 });
  };
  const request = { messages: [{ role: "user", content: "hi" }] } as never;
  const bedrock = (region: string) =>
    new BedrockConverseProvider({
      model: "amazon.nova-lite-v1:0",
      region,
      apiKey: "test-key",
      fetch: fetchHere,
    });
  const vertex = (location: string) =>
    createVertexGeminiStreamingProvider({
      model: "gemini-3.5-flash",
      project: "p",
      location,
      tokenSource: async () => "test-token",
      fetch: fetchHere,
    });

  it.each(["other.example.test/x?", "a.b", "a/b", "a@b", "a:1", "a#"])(
    "refuses %j before a request",
    async (region) => {
      asked.length = 0;
      expect(() => vertex(region)).toThrow("letters, digits and hyphens only");
      await expect(bedrock(region).generate(request)).rejects.toThrow();
      expect(asked).toEqual([]);
    },
  );

  it("asks the host of a real one", async () => {
    asked.length = 0;
    await vertex("europe-west4\n")
      .generate(request)
      .catch(() => undefined);
    await bedrock("eu-central-1")
      .generate(request)
      .catch(() => undefined);
    expect([...new Set(asked)]).toEqual([
      "europe-west4-aiplatform.googleapis.com",
      "bedrock-runtime.eu-central-1.amazonaws.com",
    ]);
  });
});
