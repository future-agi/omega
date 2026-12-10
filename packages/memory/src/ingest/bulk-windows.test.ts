import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemoryConversation as ingestWithDefaults } from "./pipeline.js";
import type { ConversationFactInput, ConversationFactWriter, MemoryConversation } from "./index.js";

// W-ON-1: assistantStatements is ON by default and adds a second writer call; these tests count the user windows only, so pin it off.
const ingestMemoryConversation: typeof ingestWithDefaults = (conversation, options) => ingestWithDefaults(conversation, { assistantStatements: false, ...options });

function conversation(roles: readonly ("user" | "assistant")[], content: (index: number) => string = (i) => `Turn ${i} says hello.`): MemoryConversation {
  return {
    conversationId: "bulk", sessionId: "bulk-session", binding: { scope: "session", sessionId: "tenant-session" },
    participants: [{ id: "ari", name: "Ari" }, { id: "bot", name: "Bot" }],
    turns: roles.map((role, i) => ({ turnId: `t${i}`, turnIndex: i, speaker: role === "user" ? "ari" : "bot", role, content: content(i) }))
  };
}
const alternating = (n: number): ("user" | "assistant")[] => Array.from({ length: n }, (_, i) => (i % 2 === 0 ? "user" : "assistant"));

/** Records each window; proposes one fact about the newest user turn, or a fixed one when `same` is set. */
function recorder(same = false): { writer: ConversationFactWriter; windows: string[][] } {
  const windows: string[][] = [];
  const writer: ConversationFactWriter = async (input: ConversationFactInput) => {
    windows.push(input.sources.map((s) => s.turnId));
    const source = [...input.sources].reverse().find((s) => s.role === "user");
    if (source === undefined) return { facts: [] };
    return { facts: [{ subject: "Ari", subjectId: "ari", relation: same ? "likes" : `said-${source.turnId}`, object: same ? "tea" : source.turnId,
      content: same ? "Ari likes tea." : `Ari said ${source.turnId}.`, kind: "semantic", assertionStatus: "asserted", negated: false, event: false,
      supports: [{ recordId: source.recordId, start: source.start, end: source.end, quote: source.content }] }] };
  };
  return { writer, windows };
}
const newStore = () => new InMemoryMemoryStore({ embedder: null });
const newest = (windows: string[][]) => windows.map((w) => w.at(-1));

describe("bulk conversation fact windows (opt-in)", () => {
  it("reaches all ten user turns of twenty alternating turns", async () => {
    const { writer, windows } = recorder();
    const receipt = await ingestMemoryConversation(conversation(alternating(20)), { store: newStore(), factWriter: writer, factWindows: "all" });
    expect(newest(windows)).toEqual(Array.from({ length: 10 }, (_, i) => `t${i * 2}`));
    expect(receipt.factRecords).toHaveLength(10);
  });

  it("extracts an early user turn followed by nine assistant turns", async () => {
    const { writer, windows } = recorder();
    const receipt = await ingestMemoryConversation(conversation(["user", ...Array(9).fill("assistant")]),
      { store: newStore(), factWriter: writer, factWindows: "all" });
    expect(newest(windows)).toEqual(["t0"]);
    expect(receipt.factRecords).toHaveLength(1);
  });

  it("makes no window for an oversized newest turn but still covers earlier turns", async () => {
    const { writer, windows } = recorder();
    const receipt = await ingestMemoryConversation(conversation(alternating(5), (i) => (i === 4 ? "x".repeat(9000) : `Turn ${i} says hello.`)),
      { store: newStore(), factWriter: writer, factWindows: "all" });
    expect(newest(windows)).toEqual(["t0", "t2"]);
    expect(receipt.factRecords).toHaveLength(2);
  });

  it("admits a fact repeated across windows once", async () => {
    const { writer, windows } = recorder(true);
    const store = newStore();
    await ingestMemoryConversation(conversation(alternating(8)), { store, factWriter: writer, factWindows: "all" });
    expect(windows).toHaveLength(4);
    expect((await store.list()).filter((r) => r.metadata?.fact !== undefined)).toHaveLength(1);
  });

  it("(control) an explicit non-all value keeps one newest-eight window", async () => {
    // W-ON-1: an omitted factWindows is now "all" (see the default-ON test below), so the control names the option.
    for (const extra of [{ factWindows: undefined }, { factWindows: false }, { factWindows: "none" }]) {
      const { writer, windows } = recorder();
      await ingestMemoryConversation(conversation(alternating(20)), { store: newStore(), factWriter: writer, ...extra } as never);
      expect(windows).toEqual([Array.from({ length: 8 }, (_, i) => `t${12 + i}`)]);
    }
  });

  it("(control) an inherited or accessor option never selects all windows", async () => {
    const inherited = Object.assign(Object.create({ factWindows: "all" }), { store: newStore(), assistantStatements: false });
    const a = recorder();
    inherited.factWriter = a.writer;
    await ingestWithDefaults(conversation(alternating(20)), inherited);
    expect(a.windows).toHaveLength(1);
    const b = recorder();
    const accessor = { store: newStore(), factWriter: b.writer, assistantStatements: false };
    Object.defineProperty(accessor, "factWindows", { enumerable: true, get() { return "all"; } });
    await ingestWithDefaults(conversation(alternating(20)), accessor as never);
    expect(b.windows).toHaveLength(1);
  });
});

// W-ON-1: the option absent means every user turn is covered; any explicit non-"all" value keeps one newest window.
describe("bulk conversation fact windows default ON", () => {
  it("absent factWindows covers all user turns; explicit unset or other keeps one window", async () => {
    const absent = recorder();
    await ingestMemoryConversation(conversation(alternating(20)), { store: newStore(), factWriter: absent.writer });
    expect(newest(absent.windows)).toEqual(Array.from({ length: 10 }, (_, i) => `t${i * 2}`));
    for (const extra of [{ factWindows: undefined }, { factWindows: false }, { factWindows: "none" }]) {
      const { writer, windows } = recorder();
      await ingestMemoryConversation(conversation(alternating(20)), { store: newStore(), factWriter: writer, ...extra } as never);
      expect(windows).toEqual([Array.from({ length: 8 }, (_, i) => `t${12 + i}`)]);
    }
  });
});
