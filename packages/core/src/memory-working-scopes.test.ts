import { expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { workingMemoryUpdateTool } from "./memory-block-tools.js";
import type { MemoryPolicy, ToolExecutionContext } from "./types.js";
import { effectiveWorkingMemory } from "./working-memory-policy.js";

it("selects default and explicit working memory only within the declared scopes", () => {
  expect(effectiveWorkingMemory({ enabled: true, scopes: ["agent", "session"] })).toEqual({ scope: "session" });
  for (const scope of ["user", "session"] as const) {
    const workingMemory = { scope, template: "seed" };
    expect(effectiveWorkingMemory({ enabled: true, scopes: [scope], workingMemory })).toEqual(workingMemory);
  }
});

const denied: MemoryPolicy[] = [
  { enabled: true, scopes: ["agent"] },
  { enabled: true, scopes: ["user"] },
  { enabled: true, scopes: ["user"], workingMemory: { scope: "session" } },
  { enabled: true, scopes: ["session"], workingMemory: { scope: "user" } },
];

it.each(denied)("refuses an undeclared working scope without a write: %j", async (memory) => {
  const store = new InMemoryMemoryStore();
  const context = { agent: { id: "atlas", memory }, userId: "nora", sessionId: "first",
    screenMemoryBlockWrite: async (text: string) => text } as ToolExecutionContext;
  expect(effectiveWorkingMemory(memory)).toBeUndefined();
  await expect(workingMemoryUpdateTool({ store }).execute({ content: "draft" }, context)).rejects.toThrow("Working memory unavailable.");
  expect(await store.listBlocks()).toHaveLength(0);
  expect(await store.listOperations()).toHaveLength(0);
});
