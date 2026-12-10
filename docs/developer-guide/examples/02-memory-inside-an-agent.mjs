// 2 · Memory INSIDE an agent — the thing the guide is actually for.
//   node docs/developer-guide/examples/02-memory-inside-an-agent.mjs
//
// `02-memory-store-and-recall.mjs` drives a store directly. That proves the store works; it does not
// prove an AGENT remembers, which is the claim a developer is actually here for. Chapter 2 documents
// the joined-up version in prose, and prose is exactly what rots — the `docs/memory/` snippet gate
// exists because a quickstart there threw on its third line while every test passed. So this file
// executes the chapter's central claim, end to end, and fails loudly if it stops being true.
//
// It also demonstrates the part that makes the layer PLUGGABLE: the agent below is defined once and
// never changes. Only the store does.

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOmega,
  createMemoryRecord,
  verifiablyDeleteMemory,
  InMemoryMemoryStore,
  FileMemoryStore,
  EchoModelProvider
} from "@omega/core";

/** ONE agent definition, reused against every backend below. This is the pluggability claim. */
const agent = {
  id: "helper",
  name: "helper",
  instructions: "You are a helper.",
  model: "echo",
  // The switch is on the AGENT, not the store. A store handed to the runtime is a place to put
  // things, not permission to: "this agent may retain what the user typed" is a decision about
  // someone's data, so it lives with the agent that made the promise.
  memory: {
    enabled: true,
    scopes: ["session", "user"],
    writeUserMessages: true,
    writeAssistantMessages: true,
    topK: 5
  }
};

const appFor = (memory) =>
  createOmega({ providers: [new EchoModelProvider()], memory, agents: [agent], defaultAgent: "helper" });

// ── 1. Capacity is not consent ────────────────────────────────────────────────────────────────
// The same runtime, the same store, an agent with NO memory policy: nothing is retained. Worth
// seeing once, so that an empty store later reads as a missing policy rather than a broken backend.
{
  const memory = new InMemoryMemoryStore({ lexical: true });
  const bare = { id: "bare", name: "bare", instructions: "You are a helper.", model: "echo" };
  const app = createOmega({ providers: [new EchoModelProvider()], memory, agents: [bare], defaultAgent: "bare" });
  const r = await app.runtime.run(bare, { input: "my favourite colour is teal", sessionId: "s1", userId: "u1" });
  assert.equal(r.memoriesWritten.length, 0, "an agent without a memory policy must retain nothing");
  assert.equal((await memory.list()).length, 0, "the store must still be empty");
  console.log("no policy          -> memoriesWritten 0, store empty");
}

// ── 2. With the policy, the agent remembers — and recall reaches the CONTEXT ─────────────────
{
  const memory = new InMemoryMemoryStore({ lexical: true });
  const app = appFor(memory);

  const first = await app.runtime.run(agent, { input: "my favourite colour is teal", sessionId: "s1", userId: "u1" });
  assert.equal(first.memoriesWritten.length, 2, "the user turn and the assistant turn are both retained");
  assert.equal((await memory.list())[0].content, "my favourite colour is teal");

  const second = await app.runtime.run(agent, { input: "what colour did I say?", sessionId: "s1", userId: "u1" });
  // This is the assertion worth copying. It does NOT ask the model whether it remembered — a model
  // will happily claim it did. It checks whether the fact was placed in the context window, which is
  // the only part your memory layer is responsible for.
  const inContext = second.messages.some((m) => JSON.stringify(m).includes("teal"));
  assert.equal(inContext, true, "the retained fact must be recalled into the context window");
  console.log("with policy        -> memoriesWritten 2, recalled into context");
}

// ── 3. Swap the backend. The agent above does not change. ────────────────────────────────────
// `FileMemoryStore` puts the same records on disk, so memory outlives the process. A SECOND store
// instance over the same path is opened below: nothing is shared in memory between them, so a
// successful recall proves the records made the round trip through the file rather than a cache.
const dir = mkdtempSync(join(tmpdir(), "omega-guide-memory-"));
try {
  const path = join(dir, "memory.json");

  const writer = appFor(new FileMemoryStore(path, { lexical: true }));
  const wrote = await writer.runtime.run(agent, { input: "my favourite colour is teal", sessionId: "s1", userId: "u1" });
  assert.equal(wrote.memoriesWritten.length, 2);

  const reader = appFor(new FileMemoryStore(path, { lexical: true }));
  const recalled = await reader.runtime.run(agent, { input: "what colour did I say?", sessionId: "s1", userId: "u1" });
  assert.equal(
    recalled.messages.some((m) => JSON.stringify(m).includes("teal")),
    true,
    "a fresh store over the same file must recall what the first one wrote"
  );
  console.log("file backend       -> survives a fresh store over the same path");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ── 4. Erasure: `verified` is not the field you think it is ──────────────────────────────────
// If you are building a right-to-erasure flow, read this section rather than the function name.
// `put()` mints its own id, so the id on the record you constructed is NOT the id in the store, and
// deleting by the wrong one is silent: no throw, nothing removed.
{
  const store = new InMemoryMemoryStore({ lexical: true });
  const mine = createMemoryRecord({ content: "delete me", scope: "user", ownerId: "alice", tags: [], importance: 0.5 });
  const stored = await store.put(mine);
  assert.notEqual(mine.id, stored.id, "the store owns identity — keep what put() returns");

  const miss = await verifiablyDeleteMemory(store, mine.id);
  assert.equal(miss.found, false);
  assert.equal(miss.deleted, false);
  assert.equal((await store.list()).length, 1, "a deletion by the wrong id removes nothing");

  // THE TRAP. `verified` is TRUE on that no-op. It means "the verification ran and the post-state is
  // consistent" — with nothing found, there is nothing residual, so the check honestly passes. It
  // does NOT mean "your record is gone". A flow that asserts the field named after the guarantee
  // would sign off on having deleted nothing at all.
  assert.equal(miss.verified, true, "verified is true even when nothing was found — assert `found`");

  const hit = await verifiablyDeleteMemory(store, stored.id);
  assert.equal(hit.found, true);
  assert.equal(hit.deleted, true);
  assert.equal(hit.verified, true);
  assert.equal((await store.list()).length, 0);
  console.log("erasure            -> found:false is the miss signal; verified is true either way");
}

console.log("OK  memory works inside an agent, and the backend is a one-line swap");
