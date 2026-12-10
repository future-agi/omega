import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEmbedder } from "./embedding.js";
import { FileMemoryStore } from "./stores/memory.js";
import type { MemoryQuery } from "./types.js";

// READY1-L3: live-controller-operational-recall.test.ts "L3 isolates same-named workspaces sharing a real file store"
// failed 1 of 2 cloud runs with the bare prompt. Two FileMemoryStore instances shared one file, as two CLI processes
// sharing --memory-store do. One published its turn's conversation records while the other's lesson search was
// awaiting. The search's next load adopted that document, and the adoption fence answered [] for a lesson that was on
// disk the whole time. All waits here are explicit barriers: no timers, sleeps or providers.

function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, release, async hold() { enter(); await released; } };
}

/** Holds the next query embedding at an armed barrier. Every search attempt embeds its query once, so `queries` counts attempts. */
function heldQueryEmbedder() {
  let next: ReturnType<typeof barrier> | undefined;
  let queries = 0;
  const embedder: MemoryEmbedder = {
    async embed(_text, kind) {
      if (kind === "query") {
        queries += 1;
        const gate = next;
        next = undefined;
        if (gate !== undefined) await gate.hold();
      }
      return [1, 0];
    }
  };
  return {
    embedder,
    queries: () => queries,
    holdNext() {
      const gate = barrier();
      next = gate;
      return gate;
    }
  };
}

/** Fail by assertion, never by hanging, when the search settles without reaching its barrier. */
async function enteredBeforeCompletion(gate: ReturnType<typeof barrier>, pending: Promise<unknown>) {
  await Promise.race([
    gate.entered,
    pending.then(() => { throw new Error("the search settled without reaching its query barrier"); })
  ]);
}

const PROMPT = "Tell me about the failed command.";
const OFF = { embedder: null, selector: null } as const;
// The TUI's lesson query (operational-lesson-recall.ts): one agent, one workspace, the lesson tag, limit 3.
const LESSON_QUERY: MemoryQuery = {
  text: PROMPT, scopes: ["agent"], agentId: "omega-chat", workspaceId: "ws-b", tags: ["operational-lesson"], limit: 3
};

function conversation(content: string) {
  return {
    scope: "session" as const, agentId: "omega-chat", sessionId: "recall-0",
    content, tags: ["conversation"], importance: 0.3
  };
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** One file, a lesson already on it, and a warmed reader instance whose next query embedding can be held. */
async function sharedStore() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-search-publication-"));
  dirs.push(dir);
  const file = path.join(dir, "shared.json");
  const lesson = await new FileMemoryStore(file, OFF).put({
    scope: "agent", agentId: "omega-chat", workspaceId: "ws-b",
    content: "AVOID: read_file failed: the failed command wrote nothing (WORKSPACE_B_FAILURE)",
    tags: ["operational-lesson"], importance: 0.8
  });
  const held = heldQueryEmbedder();
  const reader = new FileMemoryStore(file, { embedder: held.embedder, selector: null });
  // Warm: the reader's first load, and proof the lesson answers this query before any race.
  expect((await reader.search(LESSON_QUERY)).map((hit) => hit.record.id)).toEqual([lesson.id]);
  expect(held.queries()).toBe(1);
  return { file, lesson, held, reader };
}

describe("FileMemoryStore search while another instance publishes to the same file", () => {
  it("answers from the document it adopted, not [], when another instance publishes mid-search", async () => {
    const { file, lesson, held, reader } = await sharedStore();
    const gate = held.holdNext();
    const pending = reader.search(LESSON_QUERY);
    await enteredBeforeCompletion(gate, pending);
    try {
      // The other process's routine post-turn write: a session record this query does not admit.
      await new FileMemoryStore(file, OFF).put(conversation(PROMPT));
    } finally { gate.release(); }
    expect((await pending).map((hit) => hit.record.id)).toEqual([lesson.id]);
    // The fenced attempt, then one attempt over the adopted document.
    expect(held.queries()).toBe(3);
    // The reader did adopt the other instance's publication.
    expect((await reader.list("session")).map((record) => record.content)).toEqual([PROMPT]);
  });

  it("still ends fail-closed with [] when another instance publishes during every one of its four attempts", async () => {
    const { file, held, reader } = await sharedStore();
    const writer = new FileMemoryStore(file, OFF);
    let gate = held.holdNext();
    const pending = reader.search(LESSON_QUERY);
    const settled = pending.then(() => "settled" as const);
    let fenced = 0;
    while (await Promise.race([gate.entered.then(() => "held" as const), settled]) === "held") {
      fenced += 1;
      const current = gate;
      try {
        await writer.put(conversation(`turn ${fenced}`));
      } finally {
        // Arm the next attempt's barrier before releasing this one.
        gate = held.holdNext();
        current.release();
      }
    }
    expect(await pending).toEqual([]);
    expect(fenced).toBe(4);
    expect(held.queries()).toBe(5);
  });
});
