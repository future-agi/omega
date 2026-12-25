import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSpec, ModelProvider } from "@omega/core";

const { resolveDefaultEmbedder } = vi.hoisted(() => ({ resolveDefaultEmbedder: vi.fn(() => undefined) }));
vi.mock("../model-resolver.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../model-resolver.js")>(),
  resolveDefaultEmbedder
}));
import { createChatForgeWiring } from "./chat-forge-wiring.js";

const provider: ModelProvider = {
  id: "scripted",
  supports: ["text"],
  async generate() { throw new Error("The embedder selection check must not call its model"); }
};
const codegenAgent: AgentSpec = { id: "consent-writer", name: "Writer", instructions: "Do the task.", model: "scripted" };
afterEach(() => { vi.clearAllMocks(); vi.restoreAllMocks(); });

describe("chat forge's undefined embedder requires explicit consent", () => {
  it.each([undefined, "", "0", "true", "yes"])("does not resolve a default for opt-in %s", (optIn) => {
    const wiring = createChatForgeWiring({
      args: [], env: { OMEGA_SEMANTIC_RECALL: optIn }, provider, codegenAgent
    });
    expect(wiring.forge).toBeDefined();
    expect(resolveDefaultEmbedder).not.toHaveBeenCalled();
  });
  it("honours offline even with opt-in", () => {
    createChatForgeWiring({ args: [], env: { OMEGA_SEMANTIC_RECALL: "1", OMEGA_OFFLINE: "1" }, provider, codegenAgent });
    expect(resolveDefaultEmbedder).not.toHaveBeenCalled();
  });
  it("reaches the actual default resolver only with opt-in", () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const env = { OMEGA_SEMANTIC_RECALL: "1" };
    createChatForgeWiring({ args: [], env, provider, codegenAgent });
    expect(resolveDefaultEmbedder).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ env }));
  });
  it("preserves explicit null as the core stub even with opt-in", () => {
    createChatForgeWiring({ args: [], env: { OMEGA_SEMANTIC_RECALL: "1" }, provider, codegenAgent, embedder: null });
    expect(resolveDefaultEmbedder).not.toHaveBeenCalled();
  });
});
