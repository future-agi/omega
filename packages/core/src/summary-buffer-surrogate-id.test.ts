import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { SummaryBufferThreadStore, SummaryBufferThreadStoreError } from "./summary-buffer-thread-store.js";
import { FileThreadStore, InMemoryThreadStore } from "./thread-memory.js";

// The errors the changeset states for a session id with an unpaired surrogate behind a SummaryBufferThreadStore.
const aliased = "fixture-session-\uD800";
const message = { role: "user" as const, content: "fixture" };
const storeFailed = (error: unknown) => error instanceof SummaryBufferThreadStoreError && error.code === "store_failed";

it("rejects a surrogate id over a file store: append with the file store's TypeError, reads and edits with store_failed", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-summary-surrogate-"));
  try {
    const store = new SummaryBufferThreadStore({ store: new FileThreadStore({ directory }), summarize: async () => "fixture" });
    await expect(store.append(aliased, [message])).rejects.toBeInstanceOf(TypeError);
    for (const call of [() => store.load(aliased), () => store.getState(aliased), () => store.popLast(aliased, 1), () => store.clear(aliased)]) {
      await expect(call().then(() => "resolved", (error: unknown) => storeFailed(error))).resolves.toBe(true);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("writes the raw message and then rejects with store_failed when only a separate file summaryStore rejects the id", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-summary-surrogate-split-"));
  try {
    const raw = new InMemoryThreadStore();
    const store = new SummaryBufferThreadStore({ store: raw, summaryStore: new FileThreadStore({ directory }), summarize: async () => "fixture" });
    await expect(store.append(aliased, [message]).then(() => "resolved", (error: unknown) => storeFailed(error))).resolves.toBe(true);
    expect(await raw.load(aliased)).toEqual([message]);
    for (const call of [() => store.load(aliased), () => store.getState(aliased)]) {
      await expect(call().then(() => "resolved", (error: unknown) => storeFailed(error))).resolves.toBe(true);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
