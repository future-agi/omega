import { describe, expect, it } from "vitest";
import { SummaryBufferThreadStore } from "./summary-buffer-thread-store.js";
import { InMemoryThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

// A signal that aborts while the post-append fold is running stops it, even when the summarizer ignores the signal.
const costTen = (messages: readonly Message[]): number => messages.length * 10;
const turns = (n: number): Message[] => Array.from({ length: n }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", content: `m${i}` }));

describe("SummaryBufferThreadStore abort during a fold", () => {
  it("rejects with the signal's reason and writes no snapshot; the raw turn is kept", async () => {
    const controller = new AbortController();
    const reason = new Error("stop the fold");
    const raw = new InMemoryThreadStore();
    const sb = new SummaryBufferThreadStore({ store: raw, maxTokenLimit: 20, tokenCounter: costTen, signal: controller.signal,
      summarize: async () => { controller.abort(reason); return "a summary written after the stop"; } });
    await expect(sb.append("s", turns(4))).rejects.toBe(reason);
    expect(await raw.load("s")).toEqual(turns(4));
    expect(await sb.getState("s")).toBeUndefined();
  });

  it("without an abort the same fold writes its snapshot", async () => {
    const sb = new SummaryBufferThreadStore({ store: new InMemoryThreadStore(), maxTokenLimit: 20, tokenCounter: costTen,
      signal: new AbortController().signal, summarize: async () => "a summary" });
    await sb.append("s", turns(4));
    expect((await sb.getState("s"))?.summary).toBe("a summary");
  });
});
