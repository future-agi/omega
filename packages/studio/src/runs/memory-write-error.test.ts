import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/core";
import { fixtureMemoryWriter } from "./memory-write.js";

/** A memory store's own error text (a host path, a record id) never reaches a Studio caller through a memory write. */
class FailingStore extends InMemoryMemoryStore {
  override async put(): Promise<never> {
    throw new Error("EACCES: open /srv/data/acme/memory.json for record rec_123");
  }
}

describe("a Studio memory write whose store fails", () => {
  it("refuses with a fixed message, without the store's path or id", async () => {
    const fixture = { app: { runtime: { memory: new FailingStore() } } } as never;
    const write = fixtureMemoryWriter(fixture, { sessionId: "s1" })!;
    const failure = await write({ kind: "create", body: { scope: "session", content: "hello", tags: [] } }).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const shown = JSON.stringify({ message: (failure as Error).message, body: (failure as { toJSON?: () => unknown }).toJSON?.() });
    expect(shown).not.toMatch(/srv\/data|rec_123|EACCES/);
  });
});
