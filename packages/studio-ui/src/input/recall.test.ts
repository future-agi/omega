// Earlier inputs: newest first, once each, at most 20, per entry; with storage blocked, this visit's list
// still works; the page's key is never among them (only inputs are kept).
import { describe, expect, it } from "vitest";
import { keptVersion, onInputKept, recalledInputs, rememberInput, RECALL_LIMIT } from "./recall.js";

class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>();
  get length() { return this.items.size; }
  clear() { this.items.clear(); }
  getItem(key: string) { return this.items.get(key) ?? null; }
  key(index: number) { return [...this.items.keys()][index] ?? null; }
  removeItem(key: string) { this.items.delete(key); }
  setItem(key: string, value: string) { this.items.set(key, value); }
}

class BlockedStorage extends MemoryStorage {
  override getItem(): string | null { throw new Error("blocked"); }
  override setItem(): void { throw new Error("blocked"); }
}

describe("earlier inputs", () => {
  it("keeps them newest first, once each, at most 20, per entry", () => {
    const storage = new MemoryStorage();
    rememberInput("router", { question: "one" }, storage);
    rememberInput("router", { question: "two" }, storage);
    rememberInput("router", { question: "two" }, storage);
    rememberInput("checkout", { note: "x" }, storage);
    expect(recalledInputs("router", storage)).toEqual([{ question: "two" }, { question: "one" }]);
    for (let index = 0; index < 30; index += 1) rememberInput("router", { index }, storage);
    expect(recalledInputs("router", storage)).toHaveLength(RECALL_LIMIT);
    expect(recalledInputs("checkout", storage)).toEqual([{ note: "x" }]);
  });

  it("tells a composer still on screen each time an input is kept, so ⌘↑ finds the newest at once", () => {
    const storage = new MemoryStorage();
    let heard = 0;
    const stop = onInputKept(() => { heard += 1; });
    const before = keptVersion();
    rememberInput("conversation", { question: "first" }, storage);
    rememberInput("conversation", { question: "second" }, storage);
    expect(keptVersion()).toBe(before + 2);
    expect(heard).toBe(2);
    expect(recalledInputs("conversation", storage)).toEqual([{ question: "second" }, { question: "first" }]);
    stop();
    rememberInput("conversation", { question: "third" }, storage);
    expect(heard).toBe(2);
  });

  it("works for this visit when storage is blocked", () => {
    const storage = new BlockedStorage();
    rememberInput("blocked-entry", { a: 1 }, storage);
    rememberInput("blocked-entry", { a: 2 }, storage);
    expect(recalledInputs("blocked-entry", storage)).toEqual([{ a: 2 }, { a: 1 }]);
  });
});
