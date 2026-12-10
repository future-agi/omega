import { expect, it } from "vitest";
import { InMemoryMemoryStore, type MemoryConnector } from "@omega/memory/stores";
import { resolveWorkingMemory, workingMemoryUpdateTool } from "./memory-block-tools.js";
import type { ToolExecutionContext } from "./types.js";

const identity = async (s: string) => s;
const policy = { scope: "session" as const };
function run(): ToolExecutionContext {
  return { agent: { id: "atlas", memory: { enabled: true, scopes: ["session"], workingMemory: policy } },
    userId: "nora", sessionId: "a", workspaceId: "w", orgId: "o", screenMemoryBlockWrite: identity } as unknown as ToolExecutionContext;
}

/** A second connector instance over one backend stands in for a second process: it has its own edit queue. */
function process(backend: InMemoryMemoryStore, bothListed: Promise<void>, listed: () => void): MemoryConnector {
  return new Proxy(backend, { get(target, key) {
    if (key === "listBlocks") return async (...args: Parameters<MemoryConnector["listBlocks"]>) => {
      const result = await target.listBlocks(...args);
      listed();
      return result;
    };
    if (key === "createBlock") return async (...args: Parameters<MemoryConnector["createBlock"]>) => {
      await bothListed;
      return target.createBlock(...args);
    };
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

it("a cross-process first-edit race leaves working memory usable and resolves to one deterministic block", async () => {
  const backend = new InMemoryMemoryStore();
  let count = 0, release!: () => void;
  const bothListed = new Promise<void>((resolve) => { release = resolve; });
  const listed = () => { if (++count === 2) release(); };
  const first = process(backend, bothListed, listed), second = process(backend, bothListed, listed);
  await Promise.all([workingMemoryUpdateTool({ store: first }).execute({ content: "plan: one" }, run()),
    workingMemoryUpdateTool({ store: second }).execute({ content: "plan: two" }, run())]);
  // Both processes missed each other's block: the race outcome this test pins.
  expect((await backend.listBlocks()).length).toBe(2);
  // Later edits and lookups agree on the oldest block (createdAt, then id) instead of refusing.
  await workingMemoryUpdateTool({ store: backend }).execute({ content: "plan: three" }, run());
  const [oldest] = (await backend.listBlocks()).sort((a, b) =>
    a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  expect(oldest!.content).toBe("plan: three");
  const pinned = await resolveWorkingMemory(backend, run(), policy, "lookup", identity);
  expect(pinned?.id).toBe(oldest!.id);
  expect(pinned?.content).toBe("plan: three");
  expect((await backend.listBlocks()).length).toBe(2);
});
