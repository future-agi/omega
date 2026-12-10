import { describe, expect, it } from "vitest";

import type { MemorySelectionRequest, MemorySelector } from "./memory-selection.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const answer = "The observatory archive opens on Thursday.";
const long = `${"Routine inventory was checked. ".repeat(90)}${answer} The published schedule is current.`;
const query = (queryCenteredWindow?: boolean) => ({
  scopes: ["workspace" as const], workspaceId: "w", text: "When does the observatory archive open?",
  now: "2026-11-06T00:00:00.000Z", limit: 1,
  retrieval: { answerTimeSelection: true, selectionPool: 10, ...(queryCenteredWindow === undefined ? {} : { queryCenteredWindow }) }
});

function recordingSelector() {
  const seen: MemorySelectionRequest[] = [];
  const selector: MemorySelector = {
    async select(request) {
      seen.push(request);
      return { text: request.candidates.filter((item) => item.content.includes(answer)).map((item) => `[${item.id}]`).join("\n") };
    }
  };
  return { seen, selector };
}

describe.each(["memory", "file"] as const)("store answer-time selection window (%s)", (backend) => {
  async function setup() {
    const { seen, selector } = recordingSelector();
    const directory = backend === "file" ? await mkdtemp(join(tmpdir(), "omega-g5-wiring-")) : undefined;
    const store = directory === undefined ? new InMemoryMemoryStore({ selector, embedder: null })
      : new FileMemoryStore(join(directory, "memory.json"), { selector, embedder: null });
    const target = await store.put({ scope: "workspace", workspaceId: "w", content: long, tags: [], importance: 0.5 });
    for (const text of ["The observatory archive is large.", "The observatory archive has a new roof.", "Archive staff open the observatory gate."]) {
      await store.put({ scope: "workspace", workspaceId: "w", content: text, tags: [], importance: 0.5 });
    }
    return { seen, store, target, cleanup: async () => { if (directory !== undefined) await rm(directory, { recursive: true, force: true }); } };
  }

  it("opt-in query-centred windows let the selector see a long record's tail answer", async () => {
    const { seen, store, target, cleanup } = await setup();
    try {
      const rows = await store.search(query(true));
      expect(seen).toHaveLength(1);
      expect(seen[0]?.queryCenteredWindow).toBe(true);
      expect(rows.map((row) => row.record.id)).toEqual([target.id]);
      expect(rows[0]?.record.content).toBe(long);
    } finally { await cleanup(); }
  });

  it.each([undefined, false] as const)("CONTROL absent or false option sends the unchanged request (%s)", async (option) => {
    const { seen, store, target, cleanup } = await setup();
    try {
      const rows = await store.search(query(option));
      expect(seen).toHaveLength(1);
      expect(Object.prototype.hasOwnProperty.call(seen[0], "queryCenteredWindow")).toBe(false);
      expect(seen[0]?.candidates.some((item) => item.content.includes(answer))).toBe(false);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.record.id).not.toBe(target.id);
    } finally { await cleanup(); }
  });

  it.each(["inherited", "getter"] as const)("ignores a %s queryCenteredWindow that is not an own data field", async (shape) => {
    const { seen, store, cleanup } = await setup();
    try {
      const own = { answerTimeSelection: true, selectionPool: 10 };
      const retrieval = shape === "inherited" ? Object.assign(Object.create({ queryCenteredWindow: true }), own)
        : Object.defineProperty({ ...own }, "queryCenteredWindow", { enumerable: true, get: () => true });
      await store.search({ ...query(), retrieval });
      expect(seen).toHaveLength(1);
      expect(Object.prototype.hasOwnProperty.call(seen[0], "queryCenteredWindow")).toBe(false);
    } finally { await cleanup(); }
  });

  it("leaves exact-mode selector requests unchanged even when the option is set", async () => {
    const { seen, store, cleanup } = await setup();
    try {
      await store.search({ ...query(true), text: "observatory archive",
        retrieval: { ...query(true).retrieval, mode: "exact" as const, strategy: "off" as const } });
      expect(seen).toHaveLength(1);
      expect(Object.prototype.hasOwnProperty.call(seen[0], "queryCenteredWindow")).toBe(false);
    } finally { await cleanup(); }
  });
});
