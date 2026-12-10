/**
 * brain-memory-surprise.test.ts — the entropy seam (omega-brain-memory arch §4): surprise-gated encoding.
 * Order: default-OFF (byte-identical) FIRST, then the gate's behaviour, with a revert-detecting assertion.
 * Uses the default lexical similarity port (deterministic Jaccard) — no embedder needed.
 */
import { describe, expect, it } from "vitest";
import { BrainMemoryBackend } from "./brain-memory.js";

describe("brain-memory surprise-gated encoding (entropy seam)", () => {
  it("DEFAULT-OFF: importance stays the flat 0.5 default (byte-identical when the seam is unwired)", async () => {
    const m = new BrainMemoryBackend({ now: () => 1000 });
    const r = await m.store({ content: "the cat sat on the mat" });
    expect(r.importance).toBe(0.5);
  });

  it("ON: a NOVEL write (no near neighbour) earns HIGH importance (surprise ≈ 1)", async () => {
    const m = new BrainMemoryBackend({ now: () => 1000, surpriseImportance: true });
    const r = await m.store({ content: "quantum entanglement in superconductors" });
    expect(r.importance).toBeGreaterThan(0.9); // first item ⇒ maximal novelty
  });

  it("ON: a NEAR-DUPLICATE earns LOW importance (surprise ≈ 0) and is << the novel — load-bearing", async () => {
    const m = new BrainMemoryBackend({ now: () => 1000, surpriseImportance: true });
    const novel = await m.store({ content: "the cat sat on the mat" }); // first ⇒ high
    const dup = await m.store({ content: "the cat sat on the mat" }); // identical ⇒ surprise≈0 ⇒ low
    expect(dup.importance).toBeLessThan(0.2);
    // If the surprise wire were reverted to flat 0.5, dup would equal novel; the gate makes dup << novel.
    expect(dup.importance).toBeLessThan(novel.importance);
  });

  it("ON but an explicit importance is provided ⇒ the caller wins (surprise not applied)", async () => {
    const m = new BrainMemoryBackend({ now: () => 1000, surpriseImportance: true });
    await m.store({ content: "the cat sat on the mat" });
    const r = await m.store({ content: "the cat sat on the mat", importance: 0.77 });
    expect(r.importance).toBe(0.77);
  });
});
