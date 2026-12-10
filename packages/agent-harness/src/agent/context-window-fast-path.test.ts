import { describe, expect, it, vi } from "vitest";
import { estimateContextTokens, type Message, type ModelProvider } from "@omega/core";
import { buildOrgans } from "./organs.js";
import { alphaParityProfile, fullProfile } from "./profiles.js";

const anchor = { systemPrompt: "Keep state", goal: "Continue", constraints: [] };
const history = (): Message[] => [
  { role: "system", content: anchor.systemPrompt },
  ...Array.from({ length: 20 }, (_, i): Message => ({
    role: i % 2 === 0 ? "user" : "assistant", content: `turn ${i}: ${"x".repeat(1200)}`
  }))
];
function selection(initial: number) {
  let tokens = initial;
  const generate = vi.fn(async () => { throw new Error("Sizing must not dispatch a provider"); });
  const provider: ModelProvider = {
    id: "dx2-small-window", supports: ["text"], generate,
    get limits() { return { inputTokens: { value: tokens, source: "catalog" as const } }; }
  };
  return { provider, generate, select: (next: number) => { tokens = next; } };
}

describe("DX2-SOL-5: profile repair-only sizing", () => {
  for (const [name, make] of [["full", fullProfile], ["alpha", alphaParityProfile]] as const) {
    it(`${name}: bounds the first 6000-token continuation to a declared 4096 window without helpers`, async () => {
      const selected = selection(4096);
      const manager = buildOrgans({ organs: make().organs, provider: selected.provider, env: {} }).contextManager!;
      const messages = history();
      const original = structuredClone(messages);
      expect(estimateContextTokens(messages)).toBeGreaterThan(6000);
      expect(estimateContextTokens(messages)).toBeLessThan(8000);
      const result = await manager.assemble({ turn: 1, anchor, messages });
      // Regression: b13f665 returns all ~6000 tokens before considering the window.
      expect(estimateContextTokens(result.turnMessages)).toBeLessThanOrEqual(4096);
      expect(result.evictedCount).toBeGreaterThan(0);
      expect(result.engaged).toBe(false);
      expect(result.recalled).toEqual([]);
      expect(result.turnMessages).toContainEqual(messages.at(-1));
      expect(messages).toEqual(original);
      expect(selected.generate).not.toHaveBeenCalled();
    });

    it(`${name}: re-sizes large -> small -> large without replacing the manager or history`, async () => {
      const selected = selection(32_000);
      const manager = buildOrgans({ organs: make().organs, provider: selected.provider, env: {} }).contextManager!;
      const messages = history();
      const original = structuredClone(messages);
      const first = await manager.assemble({ turn: 1, anchor, messages });
      expect(first.turnMessages).toEqual(messages);
      selected.select(4096);
      // Assemble BEFORE inspecting manager.window: the actual consumer must refresh it.
      const small = await manager.assemble({ turn: 2, anchor, messages });
      expect(estimateContextTokens(small.turnMessages)).toBeLessThanOrEqual(4096);
      expect(small.evictedCount).toBeGreaterThan(0);
      selected.select(32_000);
      const restored = await manager.assemble({ turn: 3, anchor, messages });
      expect(restored.turnMessages).toEqual(first.turnMessages);
      expect(restored.evictedCount).toBe(0);
      expect([first.engaged, small.engaged, restored.engaged]).toEqual([false, false, false]);
      expect(messages).toEqual(original);
      expect(selected.generate).not.toHaveBeenCalled();
    });

    it(`${name}: leaves fitting history unchanged and explicit larger overrides authoritative`, async () => {
      const selected = selection(4096);
      const profile = make();
      const cfg = profile.organs.contextManager;
      if (cfg === false) throw new Error("Profile lost its context manager");
      const manager = buildOrgans({ organs: profile.organs, provider: selected.provider, env: {} }).contextManager!;
      const messages = history().slice(0, 5);
      const original = structuredClone(messages);
      const result = await manager.assemble({ turn: 1, anchor, messages });
      expect(result.turnMessages).toEqual(original);
      expect(result.evictedCount).toBe(0);
      expect(result.engaged).toBe(false);
      const overridden = buildOrgans({
        organs: { ...profile.organs, contextManager: { ...cfg, windowMax: 32_000 } },
        provider: selected.provider, env: {}
      }).contextManager!;
      const longer = history();
      for (const tokens of [4096, 2048, 64_000]) {
        selected.select(tokens);
        expect((await overridden.assemble({ turn: 1, anchor, messages: longer })).turnMessages).toEqual(longer);
        expect(overridden.window).toMatchObject({ tokens: 32_000, source: "option" });
      }
      expect(messages).toEqual(original);
      expect(selected.generate).not.toHaveBeenCalled();
    });
  }
});
