import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, type AgentSpec, type Message, type ModelProvider } from "./index.js";

// The origin a reasoning capture is keyed on is normalised (scheme and host case, default port, trailing and repeated
// slashes), carries no userinfo or query, and a capture from before origins existed is still echoed.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "chat-completions", sandbox: { mode: "none" } };
const tools = [{ name: "calc", description: "c", inputSchema: { type: "object", properties: {} } }];
const DETAILS = [{ type: "reasoning.text", text: "step one", signature: "sig-a", index: 0 }];
const call = { id: "c1", type: "function", function: { name: "calc", arguments: "{\"expr\":\"1\"}" } };

function provider(baseUrl: string, model: string, bodies: Record<string, any>[]): ModelProvider {
  return new ChatCompletionsCompatibleProvider({
    id: `p:${model}`, model, baseUrl, apiKey: "k",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", reasoning_details: DETAILS, tool_calls: [call] } }] });
    }
  });
}
const request = (messages: Message[]) => ({ agent, messages, tools, modalities: ["text"] }) as never;
const assistants = (body: Record<string, any>) => (body.messages as Array<Record<string, any>>).filter((m) => m.role === "assistant");
const transcript = (calls: NonNullable<Awaited<ReturnType<ModelProvider["generate"]>>["toolCalls"]>): Message[] => [
  { role: "user", content: "go" }, { role: "assistant", content: "", toolCalls: calls }, { role: "tool", name: "calc", toolCallId: calls[0]!.id, content: "1" }
];
const echoed = (body: Record<string, any>) => JSON.stringify(assistants(body)[0]!.reasoning_details) === JSON.stringify(DETAILS);

describe("reasoning origin normalisation and privacy", () => {
  it.each(["https://A.example/v1", "https://a.example:443/v1", "https://a.example/v1//", "https://a.example/v1/", "https://a.example//v1"])(
    "%s is the same origin as https://a.example/v1", async (other) => {
      const first = (await provider("https://a.example/v1", "m", []).generate(request([{ role: "user", content: "go" }]))).toolCalls!;
      const bodies: Record<string, any>[] = [];
      await provider(other, "m", bodies).generate(request(transcript(first)));
      expect(echoed(bodies[0]!)).toBe(true);
    });

  it("a different host or port is a different origin (control)", async () => {
    const first = (await provider("https://a.example/v1", "m", []).generate(request([{ role: "user", content: "go" }]))).toolCalls!;
    for (const other of ["https://b.example/v1", "https://a.example:8443/v1", "http://a.example/v1"]) {
      const bodies: Record<string, any>[] = [];
      await provider(other, "m", bodies).generate(request(transcript(first)));
      expect(assistants(bodies[0]!)[0], other).not.toHaveProperty("reasoning_details");
    }
  });

  it("the stored origin holds no userinfo and no query", async () => {
    const calls = (await provider("https://user:secret@h.example/v1?key=abc#frag", "m", []).generate(request([{ role: "user", content: "go" }]))).toolCalls!;
    const stored = JSON.stringify(calls);
    for (const leaked of ["user", "secret", "key=abc", "frag"]) expect(stored, leaked).not.toContain(leaked);
    expect(stored).toContain("h.example/v1|m");
    // The same endpoint, written with other credentials, is still the same origin.
    const bodies: Record<string, any>[] = [];
    await provider("https://other:pw@h.example/v1/?key=zzz", "m", bodies).generate(request(transcript(calls)));
    expect(echoed(bodies[0]!)).toBe(true);
  });

  it("a capture from before origins existed is echoed; a capture with another origin is not", async () => {
    const calls = (await provider("https://a.example/v1", "m", []).generate(request([{ role: "user", content: "go" }]))).toolCalls!;
    const strip = (origin: string | undefined) => calls.map((c) => {
      const meta = JSON.parse(JSON.stringify(c.providerMetadata)) as Record<string, Record<string, unknown>>;
      for (const key of Object.keys(meta)) {
        if (origin === undefined) delete meta[key]!.reasoningOrigin;
        else if ("reasoningOrigin" in meta[key]!) meta[key]!.reasoningOrigin = origin;
      }
      return { ...c, providerMetadata: meta } as typeof c;
    });
    const legacy: Record<string, any>[] = [], other: Record<string, any>[] = [];
    await provider("https://z.example/v1", "m", legacy).generate(request(transcript(strip(undefined))));
    expect(echoed(legacy[0]!)).toBe(true);
    await provider("https://z.example/v1", "m", other).generate(request(transcript(strip("https://a.example/v1|m"))));
    expect(assistants(other[0]!)[0]).not.toHaveProperty("reasoning_details");
  });
});
