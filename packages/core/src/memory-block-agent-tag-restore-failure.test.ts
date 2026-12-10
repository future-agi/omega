import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, type MemoryBlock, type MemoryBlockUpdateInput } from "@omega/memory/stores";
import { memoryBlockTools } from "./memory-block-tools.js";
import type { AgentSpec, ToolExecutionContext } from "./types.js";

// A store that drops the agent-written tag gets the prior text back and the edit is refused. When putting the prior text
// back fails too, the refusal says so: the block then holds the agent's text without the tag. Synthetic text only.
type Policy = NonNullable<AgentSpec["memory"]>;
const PLANTED = "Synthetic agent text for the restore check";

class TagDroppingStore extends InMemoryMemoryStore {
  failRestore = false;
  writes = 0;
  override async updateBlock(id: string, patch: MemoryBlockUpdateInput, actor?: Parameters<InMemoryMemoryStore["updateBlock"]>[2]): Promise<MemoryBlock> {
    this.writes += 1;
    if (this.failRestore && this.writes > 1) throw new Error("synthetic restore failure");
    const { tags: _dropped, ...rest } = patch;
    return super.updateBlock(id, rest, actor);
  }
}

async function edit(store: TagDroppingStore): Promise<{ error: unknown; content: string }> {
  const block = await store.createBlock({ label: "plan", scope: "agent", content: "Team plan.", workspaceId: "w", agentIds: ["atlas"] });
  const editing: Policy = { enabled: true, scopes: ["agent"], sharedBlockIds: [block.id], sharedBlockEditors: true, unboundBlockEdits: true,
    writeAssistantMessages: false, writeUserMessages: false };
  const run = { agent: { id: "atlas", memory: editing }, sessionId: "alice-session", screenMemoryBlockWrite: async (text: string) => text,
    userId: "alice", workspaceId: "w" } as unknown as ToolExecutionContext;
  const error = await memoryBlockTools({ store })[2].execute({ blockId: block.id, content: PLANTED }, run).then(() => undefined, (failure: unknown) => failure);
  return { error, content: (await store.listBlocks())[0]!.content };
}

describe("keptAgentWrittenTag surfaces a failed restore", () => {
  it("RED: when the prior text cannot be put back, the refusal says the restore failed and the block holds the untagged text", async () => {
    const store = new TagDroppingStore();
    store.failRestore = true;
    const { error, content } = await edit(store);
    expect(content).toBe(PLANTED);
    expect(String((error as Error).message)).toMatch(/agent-written tag/);
    expect(String((error as Error).message)).toMatch(/prior text could not be put back/);
    expect(String((error as Error).message)).not.toContain(PLANTED);
    expect(String((error as Error).message)).not.toContain("synthetic restore failure");
  });

  it("control: when the restore succeeds, the refusal is the plain one and the prior text is back", async () => {
    const { error, content } = await edit(new TagDroppingStore());
    expect(content).toBe("Team plan.");
    expect(String((error as Error).message)).toBe("Memory block write refused: the store did not keep the agent-written tag.");
  });
});
