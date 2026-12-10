import { describe, expect, it } from "vitest";
import { capOutputTokens, liveOutputCap } from "./cap-output.js";
import type { ModelProvider, ModelRequest } from "../types.js";

function spy() {
  const seen: Array<number | undefined> = [];
  const provider = {
    id: "spy",
    supports: ["text"],
    async generate(request: ModelRequest) { seen.push(request.maxOutputTokens); return { content: "ok" }; },
    async *stream(request: ModelRequest) { seen.push(request.maxOutputTokens); yield { type: "text-delta", text: "ok" }; }
  } as unknown as ModelProvider;
  return { provider, seen };
}

describe("capOutputTokens", () => {
  it("lowers an absent or larger maxOutputTokens to the cap, keeps a smaller one, on generate and stream", async () => {
    const { provider, seen } = spy();
    const capped = capOutputTokens(provider, 512);
    const base = { agent: { id: "a", name: "a", instructions: "", model: "m" }, messages: [], tools: [] } as unknown as ModelRequest;
    await capped.generate(base);
    await capped.generate({ ...base, maxOutputTokens: 4000 });
    await capped.generate({ ...base, maxOutputTokens: 100 });
    for await (const _ of capped.stream!(base)) void _;
    expect(seen).toEqual([512, 512, 100, 512]);
    expect(capped.id).toBe("spy");
  });

  it("leaves a provider without stream() without one", () => {
    const provider = { id: "x", supports: ["text"], async generate() { return { content: "" }; } } as unknown as ModelProvider;
    expect(capOutputTokens(provider, 10).stream).toBeUndefined();
  });

  it("names the tier caps", () => {
    expect([liveOutputCap("groq"), liveOutputCap("cohere"), liveOutputCap("openrouter"), liveOutputCap("openai")]).toEqual([1024, 1024, 256, undefined]);
  });
});
