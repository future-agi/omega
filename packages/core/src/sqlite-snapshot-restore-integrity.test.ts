import { describe, expect, it } from "vitest";
import { SqliteMemoryStore } from "./index.js";

const rec = (content: string) => ({ scope: "agent" as const, kind: "semantic" as const, agentId: "a1", content, tags: [], importance: 0.5 });

describe("SqliteMemoryStore.restoreSnapshot integrity (H7)", () => {
  it("refuses a bundle whose content was altered after export, and leaves the live data untouched", async () => {
    const source = await SqliteMemoryStore.open(":memory:");
    const target = await SqliteMemoryStore.open(":memory:");
    try {
      await source.put(rec("original fact"));
      const bundle = await source.exportSnapshot();
      await target.put(rec("live data that must survive a refused restore"));

      const tampered = { ...bundle, records: bundle.records.map((r) => ({ ...r, content: "forged content" })) };
      await expect(target.restoreSnapshot(tampered)).rejects.toThrow(/fingerprint/i);
      expect((await target.list("agent")).map((r) => r.content)).toEqual(["live data that must survive a refused restore"]);

      await target.restoreSnapshot(bundle);
      expect((await target.list("agent")).map((r) => r.content)).toEqual(["original fact"]);
    } finally {
      await source.close?.();
      await target.close?.();
    }
  });
  it("allowFingerprintMismatch is the explicit opt-out", async () => {
    const source = await SqliteMemoryStore.open(":memory:");
    const target = await SqliteMemoryStore.open(":memory:");
    await source.put(rec("x"));
    const bundle = await source.exportSnapshot();
    const tampered = { ...bundle, records: bundle.records.map((r) => ({ ...r, content: "edited" })) };
    await target.restoreSnapshot(tampered, { allowFingerprintMismatch: true });
    expect((await target.list("agent")).map((r) => r.content)).toEqual(["edited"]);
  });
});
