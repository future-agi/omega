import { beforeEach, expect, it, vi } from "vitest";
import type { StudioServerState } from "../routes/route.js";
import { readRunView } from "./run-views.js";
import { priorChat } from "./thread-messages.js";

const { lineage } = vi.hoisted(() => ({ lineage: new Map<string, { relation: string; parentRunId: string }>() }));
vi.mock("./run-views.js", () => ({ readRunView: vi.fn() }));

function store(ids: string[], metadata: Record<string, unknown> = {}, seeded: string[] = [], external = false) {
  const policy = (id: string) => seeded.includes(id) ? { threadStateSeeded: true } : undefined;
  return { devStore: {
    runStoreExternal: external,
    records: {
      threads: { runsOf: async () => ids, linkOf: async (id: string) => ids.includes(id) ? { threadId: "thread" } : undefined },
      ...(external ? { policies: { get: async (id: string) => policy(id) } } : {})
    },
    policies: { get: external ? () => undefined : policy },
    lineageRecords: { get: async (id: string) => lineage.get(id) },
    runStore: { index: { get: async (id: string) => ({ input: { metadata: metadata[id] } }) } }
  } } as unknown as StudioServerState;
}

beforeEach(() => {
  lineage.clear();
  vi.mocked(readRunView).mockReset().mockImplementation(async (_state, id) => {
    if (id === "sibling") throw new Error("unreadable sibling");
    return { id, checkpoints: [{ id: "cp", state: { nodes: { agent: { id, agentId: "agent", content: id } } } }], lastCheckpointId: "cp" } as unknown as Awaited<ReturnType<typeof readRunView>>;
  });
});

it("starts retained history at a seed whose source was pruned", async () => {
  const state = store(["kept"], { kept: { threadState: { runId: "removed", checkpointId: "cp", values: {} } } }, ["kept"]);
  expect(await priorChat(state, "thread", "kept")).toEqual({ messages: [], scope: "kept" });
  expect(readRunView).not.toHaveBeenCalled();
});

it("does not let even fully shaped caller metadata reset the conversation", async () => {
  const state = store(["source", "turn"], { turn: { threadState: { runId: null, checkpointId: null, values: {} } } });
  expect(await priorChat(state, "thread", "turn")).toMatchObject({ messages: [{ content: "source" }] });
});

it("reads linked turns and fork lineage from the external records store", async () => {
  const state = store(["first", "parent", "sibling", "edit"], {}, [], true);
  lineage.set("edit", { relation: "fork", parentRunId: "parent" });
  expect(await priorChat(state, "thread", "edit")).toMatchObject({ scope: "parent", messages: [{ content: "first" }] });
  expect(vi.mocked(readRunView).mock.calls.map(([, id]) => id)).toEqual(["first"]);
});

it.each(["fork", "replay"])("a %s uses the parent's prior without reading its sibling", async (relation) => {
  const state = store(["first", "parent", "sibling", "edit"]);
  lineage.set("edit", { relation, parentRunId: "parent" });
  expect(await priorChat(state, "thread", "edit")).toMatchObject({ scope: "parent", messages: [{ content: "first" }] });
  expect(vi.mocked(readRunView).mock.calls.map(([, id]) => id)).toEqual(["first"]);
});

it("reads the selected seed rather than the intervening branch", async () => {
  const state = store(["source", "sibling", "turn"], { turn: { threadState: { runId: "source", checkpointId: "cp" } } }, ["turn"], true);
  expect(await priorChat(state, "thread", "turn")).toMatchObject({ messages: [{ content: "source" }] });
  expect(vi.mocked(readRunView).mock.calls.map(([, id]) => id)).toEqual(["source"]);
});
