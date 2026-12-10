import { InMemoryMemoryStore } from "@omega/memory/stores";
import { expect, it, vi } from "vitest";
import { createOmega } from "./framework.js";
import { modelCapabilitySetFrom } from "./model-registry/capabilities.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

it.each(["data", "accessor"] as const)(
  "SFAST-MIDDLEWARE-BUDGET: selector keeps Vertex thinking disabled after a beforeModel %s edit",
  async (kind) => {
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let i = 0; i < 4; i++) {
      await memory.put({ scope: "workspace", workspaceId: "w", content: `orbit ledger ${i}`, tags: [], importance: 0.5 });
    }

    const model = "gemini-2.5-flash";
    const bodies: unknown[] = [];
    const provider = createVertexGeminiStreamingProvider({
      id: "host", model, location: "global", project: "fixture", reasoningEffort: "",
      tokenSource: async () => "FAKE",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const text = bodies.length === 1 ? "[m4] [m1]" : "answer";
        return Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });
      }
    });
    Object.defineProperties(provider, {
      route: { value: { providerId: "vertex", endpointId: "fixture", modelId: model } },
      capabilities: { value: modelCapabilitySetFrom({ reasoningEffort: "unknown" }, "builtin") }
    });

    const readBudget = vi.fn(() => 1024);
    const hooks: string[] = [];
    const app = createOmega({
      memory, providers: [provider], streaming: "off", defaultAgent: "answer",
      agents: [{ id: "answer", name: "Answer", instructions: "Answer from memory.", model: provider.id,
        memory: { enabled: true, scopes: ["workspace"], topK: 2 } }],
      middleware: [{ name: "add-thinking-budget", beforeModel(request) {
        hooks.push(request.agent.id);
        if (request.agent.id !== "omega-memory-selector") return { ...request, thinkingBudget: 512 };
        if (kind === "data") return { ...request, thinkingBudget: 1024 };
        return Object.defineProperty({ ...request }, "thinkingBudget", { enumerable: true, get: readBudget });
      } }]
    });

    const result = await app.run("orbit ledger", { workspaceId: "w", userId: "u", sessionId: "s" });
    expect(hooks).toEqual(["omega-memory-selector", "answer"]);
    expect(result.content).toBe("answer");
    expect(readBudget).not.toHaveBeenCalled();
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ generationConfig: { thinkingConfig: { thinkingBudget: 0 }, maxOutputTokens: 256 } });
    // The selector owns its budget; the ordinary answer still honors middleware.
    expect(bodies[1]).toMatchObject({ generationConfig: { thinkingConfig: { thinkingBudget: 512 } } });
  }
);

it.each(["no-op", "data"] as const)(
  "SFAST-HOOK-PROTOTYPE: after a %s first hook, a second hook sees an ordinary request object on the selector",
  async (first) => {
    const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let i = 0; i < 4; i++) {
      await memory.put({ scope: "workspace", workspaceId: "w", content: `orbit ledger ${i}`, tags: [], importance: 0.5 });
    }
    const model = "gemini-2.5-flash";
    const bodies: unknown[] = [];
    const provider = createVertexGeminiStreamingProvider({
      id: "host", model, location: "global", project: "fixture", reasoningEffort: "",
      tokenSource: async () => "FAKE",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const text = bodies.length === 1 ? "[m4] [m1]" : "answer";
        return Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] });
      }
    });
    Object.defineProperties(provider, {
      route: { value: { providerId: "google", endpointId: "vertex", modelId: model } },
      capabilities: { value: modelCapabilitySetFrom({ reasoningEffort: "yes" }, "builtin") }
    });
    const seen: { agent: string; own: boolean; proto: boolean }[] = [];
    const app = createOmega({
      memory, providers: [provider], streaming: "off", defaultAgent: "answer",
      agents: [{ id: "answer", name: "Answer", instructions: "Answer from memory.", model: provider.id,
        memory: { enabled: true, scopes: ["workspace"], topK: 2 } }],
      middleware: [
        { name: "first", beforeModel(request) { return first === "no-op" ? undefined : { ...request }; } },
        { name: "second", beforeModel(request) {
          seen.push({ agent: request.agent.id, own: request.hasOwnProperty("messages"),
            proto: Object.getPrototypeOf(request) === Object.prototype });
        } }
      ]
    });
    const result = await app.run("orbit ledger", { workspaceId: "w", userId: "u", sessionId: "s" });
    expect(result.content).toBe("answer");
    expect(seen).toEqual([
      { agent: "omega-memory-selector", own: true, proto: true },
      { agent: "answer", own: true, proto: true }
    ]);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ generationConfig: { thinkingConfig: { thinkingBudget: 0 }, maxOutputTokens: 256 } });
  }
);
