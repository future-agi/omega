import { describe, expect, it } from "vitest";
import { createMemoryWriteGate, type MemoryStore } from "@omega/memory";
import { putLearnedMemory, screenMemoryRecordForWrite } from "./runtime-memory-write-screen.js";

const SECRET = "AKIA" + "ABCDEFGHIJKLMNOP";
const fields = { scope: "session" as const, sessionId: "s1", tags: [], importance: 0.5 };

describe("ruling 716 runtime write-screen snapshot", () => {
  it("refuses an undefined first getter answer without reading its later secret", () => {
    let reads = 0;
    const record = { ...fields, get content(): string { return (reads++ === 0 ? undefined : SECRET) as unknown as string; } };
    expect(() => screenMemoryRecordForWrite(createMemoryWriteGate(), record)).toThrow("string content");
    expect(reads).toBe(1);
  });

  it("screens a Proxy's first value once and never hands its get trap to the store", async () => {
    let reads = 0;
    const record = new Proxy({ ...fields, content: "benign" }, {
      get(target, key, receiver) { return key === "content" ? (reads++ === 0 ? "benign" : SECRET) : Reflect.get(target, key, receiver); }
    });
    const result = screenMemoryRecordForWrite(createMemoryWriteGate(), record);
    expect(result.blocked).toBe(false);
    if (result.blocked) throw new Error(result.reason);
    let stored: unknown;
    const memory = { async put(candidate: typeof result.record) { stored = candidate.content; return { ...candidate, id: "m", createdAt: "now", updatedAt: "now" }; } } as MemoryStore;
    await putLearnedMemory(memory, result.record);
    expect(stored === "benign").toBe(true);
    expect(reads).toBe(1);
    expect(result.record === record).toBe(false);
  });

  it("a recording store never receives a Proxy's benign-benign-secret third answer", async () => {
    let reads = 0;
    const record = new Proxy({ ...fields, content: "benign" }, {
      get(target, key, receiver) { return key === "content" ? (++reads <= 2 ? "benign" : SECRET) : Reflect.get(target, key, receiver); }
    });
    const result = screenMemoryRecordForWrite(createMemoryWriteGate(), record);
    expect(result.blocked).toBe(false);
    if (result.blocked) throw new Error(result.reason);
    const received: string[] = [];
    const memory: MemoryStore = {
      async put(candidate) {
        received.push(candidate.content);
        return { ...fields, content: "store acknowledgement", id: "m", createdAt: "now", updatedAt: "now" };
      },
      async search() { return []; },
      async list() { return []; },
      async delete() { return false; }
    };
    await putLearnedMemory(memory, result.record);
    expect(received.includes(SECRET), "the store must never observe an unscreened secret").toBe(false);
    expect(received).toEqual(["benign"]);
    expect(reads).toBe(1);
  });

  it("keeps screened content across the asynchronous learning-store hand-off", async () => {
    const record = { ...fields, content: "benign" };
    const result = screenMemoryRecordForWrite(createMemoryWriteGate(), record);
    expect(result.blocked).toBe(false);
    if (result.blocked) throw new Error(result.reason);
    await Promise.resolve().then(() => { record.content = SECRET; });
    const memory = { async put(candidate: typeof result.record) { return { ...candidate, id: "m", createdAt: "now", updatedAt: "now" }; } } as MemoryStore;
    expect((await putLearnedMemory(memory, result.record))?.content === "benign").toBe(true);
    expect(Object.getOwnPropertyDescriptor(result.record, "content")?.writable).toBe(false);
  });

  it("keeps an original frozen clean record, but snapshots mutable content", () => {
    const frozen = Object.freeze({ ...fields, content: "benign" });
    const first = screenMemoryRecordForWrite(createMemoryWriteGate(), frozen);
    expect(first.blocked).toBe(false);
    if (first.blocked) throw new Error(first.reason);
    expect(first.record).toBe(frozen);
    const mutable = { ...fields, content: "benign" };
    const second = screenMemoryRecordForWrite(createMemoryWriteGate(), mutable);
    expect(second.blocked).toBe(false);
    if (second.blocked) throw new Error(second.reason);
    expect(second.record === mutable).toBe(false);
  });
});
