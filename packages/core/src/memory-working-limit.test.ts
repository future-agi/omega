import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { workingMemoryUpdateTool } from "./memory-block-tools.js";
import type { AgentSpec, ToolExecutionContext } from "./types.js";

// An agent update of managed working memory is capped: 8,000 characters when the block sets no limit of its own.
type Policy = NonNullable<AgentSpec["memory"]>;
const memory: Policy = { enabled: true, scopes: ["session"], writeAssistantMessages: false, writeUserMessages: false };
const run = { agent: { id: "atlas", memory }, sessionId: "s1", screenMemoryBlockWrite: async (text: string) => text } as unknown as ToolExecutionContext;

describe("working memory size cap", () => {
  it("refuses an update over 8,000 characters and keeps the prior text", async () => {
    const store = new InMemoryMemoryStore();
    const tool = workingMemoryUpdateTool({ store });
    await tool.execute({ content: "a".repeat(8_000) }, run);
    expect((await store.listBlocks())[0]!.content).toHaveLength(8_000);
    await expect(tool.execute({ content: "b".repeat(8_001) }, run)).rejects.toThrow(/limit exceeded/);
    const blocks = await store.listBlocks();
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.content).toBe("a".repeat(8_000));
  });

  it("refuses a first update over the cap without creating a block", async () => {
    const store = new InMemoryMemoryStore();
    await expect(workingMemoryUpdateTool({ store }).execute({ content: "c".repeat(8_001) }, run)).rejects.toThrow(/limit exceeded/);
    expect(await store.listBlocks()).toEqual([]);
  });

  it("a block limit set by the operator replaces the default cap", async () => {
    const store = new InMemoryMemoryStore();
    const tool = workingMemoryUpdateTool({ store });
    await tool.execute({ content: "start" }, run);
    const block = (await store.listBlocks())[0]!;
    await store.updateBlock(block.id, { limit: 20_000 });
    await tool.execute({ content: "d".repeat(12_000) }, run);
    expect((await store.listBlocks())[0]!.content).toHaveLength(12_000);
  });
});
