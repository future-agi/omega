import { describe, expect, it } from "vitest";
import {
  InMemoryWorkflowStore,
  memoryFilesTool,
  withSemanticIndex,
  type JsonObject,
  type ToolDefinition,
  type ToolExecutionContext,
  type WorkflowStore
} from "./index.js";

// Review fixes, round 3: a semantic-wrapped store keeps a write's own TTL option (so memory files never expire),
// a file and a directory cannot be created with the same name, and a RangeError is reported as "file exceeds
// 64 KiB" only when the file is over the cap.

const context = {} as ToolExecutionContext;
const run = (memory: ToolDefinition, input: JsonObject) => memory.execute(input, context) as Promise<unknown>;
const embedder = { dimensions: 2, embedBatch: async (texts: string[]) => texts.map(() => [1, 0]) };

class SlowStore extends InMemoryWorkflowStore {
  private tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
  override async get(...args: Parameters<WorkflowStore["get"]>) { await this.tick(); return super.get(...args); }
  override async put(...args: Parameters<WorkflowStore["put"]>) { await this.tick(); return super.put(...args); }
  override async search(...args: Parameters<WorkflowStore["search"]>) { await this.tick(); return super.search(...args); }
}

describe("semantic-wrapped store keeps put options", () => {
  it("a memory file on a store with defaultTtlSeconds is still there after the TTL", async () => {
    let now = 1_000_000;
    const base = new InMemoryWorkflowStore({ defaultTtlSeconds: 10, now: () => now });
    const memory = memoryFilesTool({ store: withSemanticIndex(base, { embedder, fields: ["text"] }) });
    await run(memory, { command: "create", path: "/memories/a.md", file_text: "keep me" });
    now += 3_600_000; // an hour later; the store's default TTL is 10 seconds
    expect(await run(memory, { command: "view", path: "/memories/a.md" })).toContain("keep me");
  });

  it("an explicit ttlSeconds reaches the wrapped store", async () => {
    let now = 1_000_000;
    const base = new InMemoryWorkflowStore({ now: () => now });
    const store = withSemanticIndex(base, { embedder, fields: ["text"] });
    await store.put(["n"], "k", { text: "short lived" }, { ttlSeconds: 5 });
    now += 60_000;
    expect(await base.get(["n"], "k")).toBeUndefined();
  });
});

describe("a file and a directory with one name", () => {
  it("parallel create /memories/a and /memories/a/b gives exactly one success", async () => {
    const memory = memoryFilesTool({ store: new SlowStore() });
    const results = await Promise.allSettled([
      run(memory, { command: "create", path: "/memories/a", file_text: "file" }),
      run(memory, { command: "create", path: "/memories/a/b", file_text: "nested" })
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
});

describe("RangeError mapping", () => {
  it("a RangeError on a small file is surfaced as the store's own error, not 'file exceeds 64 KiB'", async () => {
    class Refusing extends InMemoryWorkflowStore {
      override async put(): Promise<void> { throw new RangeError("key too long for this backend"); }
    }
    const memory = memoryFilesTool({ store: new Refusing() });
    await expect(run(memory, { command: "create", path: "/memories/a.md", file_text: "tiny" }))
      .rejects.toThrow("key too long for this backend");
  });

  it("a file over the cap still gets 'Error: file exceeds 64 KiB'", async () => {
    const memory = memoryFilesTool({ store: new InMemoryWorkflowStore() });
    await expect(run(memory, { command: "create", path: "/memories/big.md", file_text: "x".repeat(70_000) }))
      .rejects.toThrow("Error: file exceeds 64 KiB");
  });
});
