import { describe, expect, it, vi } from "vitest";
import { SummaryBufferThreadStore } from "./summary-buffer-thread-store.js";
import { InMemoryThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

// A clear over an unreadable snapshot store either erases the summary before the raw log or erases nothing.
// It does not leave a summary of text the caller cleared. The pasted key below is synthetic.
const PASTED = "sk-synthetic-0000-clear-fixture";
const costTen = (messages: readonly Message[]): number => messages.length * 10;
const text = (messages: readonly Message[]): string => JSON.stringify(messages);

async function seeded() {
  const raw = new InMemoryThreadStore();
  const snapshots = new InMemoryThreadStore();
  const summarize = vi.fn(async (input: { messages: Message[] }) => `summary: ${input.messages.map((m) => m.content).join(" | ")}`);
  const sb = new SummaryBufferThreadStore({ store: raw, summaryStore: snapshots, summarize, maxTokenLimit: 20, tokenCounter: costTen });
  await sb.append("s", [{ role: "user", content: `my key is ${PASTED}` }, { role: "assistant", content: "noted" }]);
  await sb.append("s", [{ role: "user", content: "next" }, { role: "assistant", content: "ok" }]);
  expect((await sb.getState("s"))?.summary).toContain(PASTED);
  expect(text(await raw.load("s"))).toContain(PASTED);
  return { raw, snapshots, sb, summarize };
}

describe("SummaryBufferThreadStore clear with an unreadable snapshot store", () => {
  it("erases the summary before the raw log, rejects, and a later read holds neither the raw text nor a summary of it", async () => {
    const { raw, snapshots, sb } = await seeded();
    const unreadable = vi.spyOn(snapshots, "load").mockRejectedValue(new Error("unreadable sidecar"));
    await expect(sb.clear("s")).rejects.toMatchObject({ code: "store_failed" });
    unreadable.mockRestore();
    expect(await raw.load("s")).toEqual([]);
    expect(await sb.getState("s")).toBeUndefined();
    const replay = await sb.load("s");
    expect(text(replay)).not.toContain(PASTED);
    expect(replay).toEqual([]);
  });

  it("with a snapshot store that also fails to clear, rejects and erases nothing", async () => {
    const { raw, snapshots, sb } = await seeded();
    const before = await raw.load("s");
    const state = await sb.getState("s");
    const unreadable = vi.spyOn(snapshots, "load").mockRejectedValue(new Error("unreadable sidecar"));
    const failing = vi.spyOn(snapshots, "clear").mockRejectedValue(new Error("failing sidecar"));
    await expect(sb.clear("s")).rejects.toMatchObject({ code: "store_failed" });
    unreadable.mockRestore();
    failing.mockRestore();
    expect(await raw.load("s")).toEqual(before);
    expect(await sb.getState("s")).toEqual(state);
    await sb.clear("s");
    expect(await raw.load("s")).toEqual([]);
    expect(text(await sb.load("s"))).not.toContain(PASTED);
  });

  it("with a snapshot store that cannot take the marker, rejects and leaves the raw log in place", async () => {
    const { raw, snapshots, sb } = await seeded();
    const before = await raw.load("s");
    const unreadable = vi.spyOn(snapshots, "load").mockRejectedValue(new Error("unreadable sidecar"));
    const full = vi.spyOn(snapshots, "append").mockRejectedValue(new Error("full sidecar"));
    await expect(sb.clear("s")).rejects.toMatchObject({ code: "store_failed" });
    unreadable.mockRestore();
    full.mockRestore();
    expect(await raw.load("s")).toEqual(before);
    expect(text(await sb.load("s"))).not.toContain(`summary: my key is ${PASTED}`);
  });

  it("a healthy snapshot store clears both and resolves", async () => {
    const { raw, sb, summarize } = await seeded();
    const calls = summarize.mock.calls.length;
    await sb.clear("s");
    expect(await raw.load("s")).toEqual([]);
    expect(await sb.getState("s")).toBeUndefined();
    expect(await sb.load("s")).toEqual([]);
    expect(summarize.mock.calls.length).toBe(calls);
  });
});
