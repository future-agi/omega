import { expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { assembleContextPack, type MemoryRecallDetail } from "./contexts.js";
import type { AgentSpec } from "./types.js";

it("retains shared pins and recalled records when only the managed lookup fails", async () => {
  const memory = new InMemoryMemoryStore();
  const shared = await memory.createBlock({ label: "Rules", content: "Keep notes.", scope: "agent", agentIds: ["loom"] });
  const record = await memory.put({ scope: "agent", agentId: "loom", content: "Violet ribbon", importance: 1, tags: [] });
  const list = memory.listBlocks.bind(memory);
  const controller = new AbortController();
  const abort = new Error("cancelled");
  let cancel = false;
  vi.spyOn(memory, "listBlocks").mockImplementation(async (filter) => {
    if (filter?.tags?.length) {
      if (cancel) controller.abort(abort);
      throw new Error("sensitive connector data");
    }
    return list(filter);
  });
  const agent: AgentSpec = { id: "loom", name: "Loom", model: "fixture", instructions: "Answer.",
    memory: { enabled: true, scopes: ["agent", "session"], sharedBlockIds: [shared.id], workingMemory: { scope: "session", template: "Empty notes" } } };
  const details: MemoryRecallDetail[] = [];
  const assemble = () => assembleContextPack({ memory, agent, input: { input: "Violet ribbon", signal: controller.signal },
    context: { agent, sessionId: "first", runId: "r", traceId: "t" }, onRecalled: (detail) => details.push(detail) });
  const pack = await assemble();
  expect(pack.blocks.map(({ block }) => block.id)).toEqual([shared.id]);
  expect(pack.entries.map(({ record }) => record.id)).toEqual([record.id]);
  expect(details.map(({ error }) => error)).toEqual(["Working memory lookup unavailable."]);
  expect(JSON.stringify(details)).not.toContain("sensitive connector data");
  cancel = true;
  await expect(assemble()).rejects.toBe(abort);
  expect(details).toHaveLength(1);
});
