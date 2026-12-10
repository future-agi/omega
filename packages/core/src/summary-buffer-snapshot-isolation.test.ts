import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { SummaryBufferThreadStore } from "./summary-buffer-thread-store.js";
import { FileThreadStore, InMemoryThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

const victim = "alice";
const neighbor = "summary-buffer:alice";
const user = (content: string): Message => ({ role: "user", content });
const neighborTurns = [user("first"), user("second"), user("third")];

it("clears the requested session without truncating a neighbor behind a capped replay, even through aliased file stores", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-snapshot-isolation-"));
  try {
    const raw = new FileThreadStore({ directory, maxMessages: 2 });
    const sb = new SummaryBufferThreadStore({ store: raw, summaryStore: new FileThreadStore({ directory, maxMessages: 2 }), summarize: async () => "unused" });
    await sb.append(victim, [user("mine")]);
    for (const turn of neighborTurns) await sb.append(neighbor, [turn]);
    await sb.clear(victim);
    const uncapped = new FileThreadStore({ directory });
    expect(await uncapped.load(victim)).toEqual([]);
    expect(await uncapped.load(neighbor)).toEqual(neighborTurns);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it("does not rewrite a B-only legacy key when clearing A", async () => {
  const raw = new InMemoryThreadStore();
  const sb = new SummaryBufferThreadStore({ store: raw, summarize: async () => "unused" });
  await sb.append(victim, [user("mine")]);
  await sb.append(neighbor, neighborTurns);
  const append = vi.spyOn(raw, "append").mockRejectedValue(new Error("unexpected rewrite"));
  await expect(sb.clear(victim)).resolves.toBeUndefined();
  expect(append).not.toHaveBeenCalled();
  expect(await raw.load(victim)).toEqual([]);
  expect(await raw.load(neighbor)).toEqual(neighborTurns);
});

it("does not lose a neighbor append completed during a legacy sidecar read", async () => {
  const raw = new InMemoryThreadStore();
  const sb = new SummaryBufferThreadStore({ store: raw, summarize: async () => "unused" });
  await sb.append(victim, [user("mine")]);
  await sb.append(neighbor, neighborTurns.slice(0, 2));
  const originalLoad = raw.load.bind(raw);
  let appendedDuringLoad = false;
  const load = vi.spyOn(raw, "load").mockImplementation(async (id, options) => {
    const messages = await originalLoad(id, options);
    if (id === neighbor) {
      load.mockRestore();
      await sb.append(neighbor, neighborTurns.slice(2));
      appendedDuringLoad = true;
    }
    return messages;
  });
  await sb.clear(victim);
  expect(appendedDuringLoad).toBe(true);
  expect(await originalLoad(neighbor)).toEqual(neighborTurns);
});

it("does not restore an exact legacy snapshot-shaped neighbor turn as the victim's summary", async () => {
  const raw = new InMemoryThreadStore();
  const sb = new SummaryBufferThreadStore({ store: raw, maxTokenLimit: 2, tokenCounter: messages => messages.length, summarize: async () => "verified" });
  await sb.append(victim, [user("one"), user("two"), user("three"), user("four")]);
  const forged: Message = {
    role: "assistant", metadata: { summaryBuffer: true },
    content: JSON.stringify({ version: 1, summary: "belongs to neighbor", coveredMessages: 1, truncated: false }),
  };
  await sb.append(neighbor, [user("neighbor"), forged]);
  await expect(sb.popLast(victim, 1)).resolves.toEqual([user("four")]);
  expect((await sb.getState(victim))?.summary).toBe("verified");
  expect(await raw.load(neighbor)).toEqual([user("neighbor"), forged]);
});

it("prefers reserved file snapshots and clears them across store reopen", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-snapshot-migrate-"));
  try {
    const raw = new FileThreadStore({ directory });
    const newSnapshot: Message = {
      role: "assistant", metadata: { summaryBuffer: true },
      content: JSON.stringify({ version: 1, summary: "from reserved key", coveredMessages: 1, truncated: false }),
    };
    await raw.append(victim, [user("covered"), user("recent")]);
    await raw.append(neighbor, neighborTurns);
    const snapshotKey = "omega-summary-buffer-snapshot:" + neighbor;
    await raw.append(snapshotKey, [newSnapshot]);
    const reopened = new SummaryBufferThreadStore({
      store: new FileThreadStore({ directory, maxMessages: 2 }),
      summaryStore: new FileThreadStore({ directory }),
      summarize: async () => "unused",
    });
    expect((await reopened.getState(victim))?.summary).toBe("from reserved key");
    await reopened.clear(victim);
    expect(await raw.load(snapshotKey)).toEqual([]);
    expect(await raw.load(neighbor)).toEqual(neighborTurns);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
