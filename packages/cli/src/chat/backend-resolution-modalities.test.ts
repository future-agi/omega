import type { ModelProvider } from "@omega/core";
import { describe, expect, it } from "vitest";
import { resolveChatBackend } from "./backend-resolution.js";

const provider: ModelProvider = {
  id: "own-route",
  supports: ["text", "image"],
  generate: async () => ({ content: "" }),
};

describe("OMEGA_INPUT_MODALITIES with a provider the caller passes in", () => {
  it.each(["vision", "image", "text,,image", "text,", ",text", " "])(
    "refuses %j",
    async (value) => {
      const resolution = await resolveChatBackend(
        { provider, env: { OMEGA_INPUT_MODALITIES: value } },
        [],
      );
      expect(resolution).toEqual({
        ok: false,
        message: expect.stringContaining("OMEGA_INPUT_MODALITIES"),
      });
    },
  );

  it("keeps the provider as the caller made it when the list can be read, or is not set", async () => {
    for (const env of [{ OMEGA_INPUT_MODALITIES: "text" }, { OMEGA_INPUT_MODALITIES: "" }, {}]) {
      const resolution = await resolveChatBackend({ provider, env }, []);
      expect(resolution.ok && resolution.provider).toBe(provider);
      expect(provider.supports).toEqual(["text", "image"]);
    }
  });
});
