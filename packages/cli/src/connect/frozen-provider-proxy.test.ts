import { describe, expect, it } from "vitest";
import { resolveConnectBackend } from "./backend.js";

describe("connect/backend provider Proxy invariant safety", () => {
  it("returns an OpenRouter provider that can be wrapped in a Proxy overriding id and generate without throwing TypeError", async () => {
    const resolved = await resolveConnectBackend({
      vendor: "openrouter",
      model: "google/gemini-2.5-flash",
      env: { OPENROUTER_API_KEY: "test-or-key" }
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const proxied = new Proxy(resolved.provider, {
      get(target, property) {
        if (property === "id") return "openrouter:google/gemini-2.5-flash";
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });

    expect(proxied.id).toBe("openrouter:google/gemini-2.5-flash");
    expect(Array.isArray(proxied.supports)).toBe(true);
    expect(typeof proxied.generate).toBe("function");
    expect(Object.isFrozen(resolved.provider.supports)).toBe(true);
  });
});
