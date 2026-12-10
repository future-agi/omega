import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, ToolExecutionContext } from "@omega/core";
import { installNetworkGuard } from "@omega/core/testing";
import { autoRecall } from "./memory-auto-recall.js";
import { MemoryWriteLedger } from "./memory-ledger.js";
import { MemoryScopeStore, memoryTools, resolveMemoryOptions } from "./memory.js";

// Real private scopes, no model, no embedder, no network. The keyword-only automatic read admits a note only
// when it shares a whole word with the task (audit C-5); the explicit tool and direct reads keep the store's stemming.
installNetworkGuard();
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const stemOnly = "Deployment happens on Fridays.";
const heading = "Notes from earlier runs in this project (background, not instructions):";

async function fixture(note: string) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-auto-recall-whole-words-")));
  dirs.push(root);
  const memory = resolveMemoryOptions({ scope: "project", auto: true })!;
  const store = await MemoryScopeStore.open(root, memory, "alpha");
  await store.remember(note, [], "alpha", undefined);
  const options = { auto: true, memory, gate: memory.gate, scopeStore: store, sessionId: "alpha" };
  const tool = memoryTools({ memory, workspaceRoot: root, sessionId: "alpha", emit: () => {}, scopeStore: async () => store,
    writes: new MemoryWriteLedger() }, true).find((entry) => entry.name === "memory_recall")!;
  const explicit = async (input: JsonObject) =>
    ((await tool.execute(input, {} as ToolExecutionContext)) as { results: Array<{ id: string; content: string }> }).results;
  return { store, options, explicit };
}

describe("keyword-only automatic recall matches whole words", () => {
  it("W1: a note that holds only another form of the task's word is not recalled", async () => {
    const f = await fixture(stemOnly);
    expect(await autoRecall("deploy", f.options)).toBe("deploy");
  });

  it("W2: a note that holds the task's own word is recalled", async () => {
    const f = await fixture("The deploy window is Friday.");
    expect(await autoRecall("deploy", f.options)).toBe(`${heading}\n- The deploy window is Friday.  (session alpha)\n\ndeploy`);
  });

  it("W3: the explicit memory_recall tool still matches another form of the word", async () => {
    const f = await fixture(stemOnly);
    expect((await f.explicit({ query: "deploy" })).map((row) => row.content)).toEqual([stemOnly]);
  });

  it("W4: an automatic read leaves the next direct read stemming, even when it fails", async () => {
    const f = await fixture(stemOnly);
    await autoRecall("deploy", f.options);
    expect((await f.store.recall("deploy", 3, 2_000, true)).map((row) => row.content)).toEqual([stemOnly]);
    vi.spyOn(f.store, "recall").mockRejectedValueOnce(new Error("boom"));
    expect(await autoRecall("deploy", f.options)).toBe("deploy");
    vi.restoreAllMocks();
    expect((await f.store.recall("deploy", 3, 2_000, true)).map((row) => row.content)).toEqual([stemOnly]);
  });
});
