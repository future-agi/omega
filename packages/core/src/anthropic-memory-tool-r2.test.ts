import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  InMemoryWorkflowStore,
  memoryFilesTool,
  SqliteWorkflowStore,
  type JsonObject,
  type ToolDefinition,
  type ToolExecutionContext,
  type WorkflowStore
} from "./index.js";

// Review fixes for the memory tool: parallel commands on one path do not overwrite each other, files do not expire with a
// store's default TTL, an oversized file gets the documented error, and a command on one file reads that file by key.

const context = {} as ToolExecutionContext;
const run = (memory: ToolDefinition, input: JsonObject) => memory.execute(input, context) as Promise<unknown>;

/** A store whose calls yield to the event loop, so two tool calls really interleave. */
class SlowStore extends InMemoryWorkflowStore {
  searches = 0;
  gets = 0;
  private tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
  override async get(...args: Parameters<WorkflowStore["get"]>) { this.gets += 1; await this.tick(); return super.get(...args); }
  override async put(...args: Parameters<WorkflowStore["put"]>) { await this.tick(); return super.put(...args); }
  override async search(...args: Parameters<WorkflowStore["search"]>) { this.searches += 1; await this.tick(); return super.search(...args); }
}

describe("parallel commands on one path", () => {
  it("two creates give one success and one 'already exists'", async () => {
    const memory = memoryFilesTool({ store: new SlowStore() });
    const results = await Promise.allSettled([
      run(memory, { command: "create", path: "/memories/a.md", file_text: "first" }),
      run(memory, { command: "create", path: "/memories/a.md", file_text: "second" })
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(failed.reason)).toContain("already exists");
  });

  it("two str_replace edits on one file keep both", async () => {
    const memory = memoryFilesTool({ store: new SlowStore() });
    await run(memory, { command: "create", path: "/memories/a.md", file_text: "alpha\nbeta\n" });
    await Promise.all([
      run(memory, { command: "str_replace", path: "/memories/a.md", old_str: "alpha", new_str: "ALPHA" }),
      run(memory, { command: "str_replace", path: "/memories/a.md", old_str: "beta", new_str: "BETA" })
    ]);
    expect(await run(memory, { command: "view", path: "/memories/a.md" })).toContain("ALPHA\n     2\tBETA");
  });

  it("two inserts on one file keep both", async () => {
    const memory = memoryFilesTool({ store: new SlowStore() });
    await run(memory, { command: "create", path: "/memories/a.md", file_text: "x\n" });
    await Promise.all([
      run(memory, { command: "insert", path: "/memories/a.md", insert_line: 0, insert_text: "one" }),
      run(memory, { command: "insert", path: "/memories/a.md", insert_line: 0, insert_text: "two" })
    ]);
    const view = String(await run(memory, { command: "view", path: "/memories/a.md" }));
    expect(view).toContain("one");
    expect(view).toContain("two");
  });

  it("a rename and an edit of the same file do not lose the edit or leave two copies", async () => {
    const store = new SlowStore();
    const memory = memoryFilesTool({ store });
    await run(memory, { command: "create", path: "/memories/a.md", file_text: "alpha" });
    const results = await Promise.allSettled([
      run(memory, { command: "rename", old_path: "/memories/a.md", new_path: "/memories/b.md" }),
      run(memory, { command: "str_replace", path: "/memories/a.md", old_str: "alpha", new_str: "ALPHA" })
    ]);
    expect(results[0]!.status).toBe("fulfilled");
    expect(await store.get(["memories"], "/memories/a.md")).toBeUndefined();
    const moved = await store.get(["memories"], "/memories/b.md");
    // The edit either ran first (b.md holds it) or found a.md gone and was refused.
    const edited = results[1]!.status === "fulfilled";
    expect(moved?.value.text).toBe(edited ? "ALPHA" : "alpha");
  });
});

describe("files do not expire with the store's default TTL", () => {
  it("a file written to a SqliteWorkflowStore with defaultTtlSeconds is still there after the TTL and a sweep", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-memory-ttl-"));
    try {
      let now = 1_000_000;
      const store = new SqliteWorkflowStore({ path: join(root, "m.db"), defaultTtlSeconds: 60, now: () => now });
      const memory = memoryFilesTool({ store });
      await run(memory, { command: "create", path: "/memories/keep.md", file_text: "keep me\n" });
      now += 3_600_000;
      await store.sweep();
      expect(await run(memory, { command: "view", path: "/memories/keep.md" })).toContain("keep me");
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the 64 KiB record cap", () => {
  it("an oversized file is refused with 'Error: file exceeds 64 KiB', on create and on insert", async () => {
    const memory = memoryFilesTool({ store: new InMemoryWorkflowStore() });
    await expect(run(memory, { command: "create", path: "/memories/big.md", file_text: "x".repeat(70_000) }))
      .rejects.toThrow("Error: file exceeds 64 KiB");
    await run(memory, { command: "create", path: "/memories/ok.md", file_text: "x".repeat(60_000) });
    await expect(run(memory, { command: "insert", path: "/memories/ok.md", insert_line: 0, insert_text: "y".repeat(10_000) }))
      .rejects.toThrow("Error: file exceeds 64 KiB");
  });

  it("the tool description names the cap", () => {
    expect(memoryFilesTool({ store: new InMemoryWorkflowStore() }).description).toContain("64 KiB");
  });
});

describe("a command on one file reads that file by key", () => {
  it("view, str_replace and insert on a file do not list the namespace", async () => {
    const store = new SlowStore();
    const memory = memoryFilesTool({ store });
    await run(memory, { command: "create", path: "/memories/a.md", file_text: "alpha\n" });
    store.searches = 0;
    await run(memory, { command: "view", path: "/memories/a.md" });
    await run(memory, { command: "str_replace", path: "/memories/a.md", old_str: "alpha", new_str: "beta" });
    await run(memory, { command: "insert", path: "/memories/a.md", insert_line: 0, insert_text: "top" });
    expect(store.searches).toBe(0);
  });

  it("a directory view, a missing path and a non-memory record keep their results", async () => {
    const store = new SlowStore();
    const memory = memoryFilesTool({ store });
    await run(memory, { command: "create", path: "/memories/d/a.md", file_text: "a" });
    expect(await run(memory, { command: "view", path: "/memories/d" })).toContain("/memories/d/a.md");
    await expect(run(memory, { command: "str_replace", path: "/memories/none.md", old_str: "a", new_str: "b" })).rejects.toThrow("does not exist");
    await store.put(["memories"], "/memories/foreign", { other: 1 });
    await expect(run(memory, { command: "view", path: "/memories/foreign" })).rejects.toThrow("is not a memory file");
  });
});
