import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { memoryStoreWriteGate } from "@omega/memory";
import { SqliteMemoryStore } from "./sqlite.js";

const directory = mkdtempSync(join(tmpdir(), "omega-sqlite-gate-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("SqliteMemoryStore exposes its write gate", () => {
  it("reports the default gate, a configured gate and writeGate: false", async () => {
    const byDefault = await SqliteMemoryStore.open(join(directory, "a.db"));
    const configured = await SqliteMemoryStore.open(join(directory, "b.db"), { writeGate: { redactPii: false } });
    const off = await SqliteMemoryStore.open(join(directory, "c.db"), { writeGate: false });
    try {
      const gate = memoryStoreWriteGate(byDefault);
      expect(typeof (gate as { screen?: unknown }).screen).toBe("function");
      const kept = memoryStoreWriteGate(configured);
      expect(kept).not.toBe(false);
      expect(kept).not.toBe(gate);
      expect(memoryStoreWriteGate(off)).toBe(false);
    } finally {
      await Promise.all([byDefault, configured, off].map((store) => (store as unknown as { close?: () => Promise<void> | void }).close?.()));
    }
  });
});
