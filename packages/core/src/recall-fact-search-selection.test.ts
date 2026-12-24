import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import { createOmega } from "./framework.js";
import { isDerivedRecallRecord, isDerivedRecallText } from "./recall-fact-slots.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, MemoryRecord, ModelRequest } from "./types.js";

const scope = { scope: "workspace", workspaceId: "w", orgId: "o" } as const;
const identity = { workspaceId: "w", orgId: "o", userId: "u", sessionId: "s" };
const agent: AgentSpec = {
  id: "facts",
  name: "Facts",
  model: "host",
  instructions: "Answer from memory.",
  memory: { enabled: true, scopes: ["workspace"], topK: 8 },
};
const isSelection = (request: ModelRequest) => request.agent.id === "omega-memory-selector";

interface Row {
  readonly id: string;
  readonly content: string;
}
const listed = (request: ModelRequest): Row[] =>
  request.messages
    .map((message) => String(message.content))
    .join("\n")
    .split("\n")
    .filter((line) => line.startsWith('{"id":"m'))
    .map((line) => JSON.parse(line) as Row);

async function store(facts: number, episodes: number): Promise<MemoryStore> {
  const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let index = 0; index < facts; index += 1)
    await memory.put({
      ...scope,
      content: `The orbit ledger entry ${index} is kept in drawer ${index}.`,
      tags: [],
      importance: 0.3,
    });
  for (let index = 0; index < episodes; index += 1)
    await memory.put({
      ...scope,
      content: `Action Episode [SUCCESS score=1.00]: orbit ledger drawer question ${index}\nSteps: 1. file_read [ok]`,
      tags: ["omega:action-episode"],
      importance: 0.9,
    });
  return memory;
}

/** One run whose selection model picks the first episode it is shown and the facts `wanted` names. */
async function recall(memory: MemoryStore, wanted: RegExp) {
  const host = functionModel({
    id: "host",
    respond: (request) => {
      if (!isSelection(request)) return "answer";
      const rows = listed(request);
      const picks = [
        rows.find((row) => isDerivedRecallText(row.content)),
        ...rows.filter((row) => wanted.test(row.content)),
      ];
      return picks.map((row) => (row === undefined ? "" : `[${row.id}]`)).join("\n");
    },
  });
  const app = createOmega({
    providers: [host],
    memory,
    agents: [agent],
    defaultAgent: agent.id,
  });
  const output = await app.run("orbit ledger drawer", identity);
  return {
    lists: host.requests.filter(isSelection).map(listed),
    recalled: (output.memoriesRecalled ?? []).map((record) => record.content),
  };
}

describe("the extra search for facts", () => {
  it("shows the selection model no episode, and still finds the facts", async () => {
    const { lists, recalled } = await recall(await store(60, 12), /drawer (?:7|41)\./);
    expect(lists).toHaveLength(2);
    const [first, second] = lists;
    expect(first!.some((row) => isDerivedRecallText(row.content))).toBe(true);
    expect(second!.some((row) => isDerivedRecallText(row.content))).toBe(false);
    expect(second!.length).toBe(first!.filter((row) => !isDerivedRecallText(row.content)).length);
    expect(recalled).toEqual(
      expect.arrayContaining([
        "The orbit ledger entry 7 is kept in drawer 7.",
        "The orbit ledger entry 41 is kept in drawer 41.",
      ]),
    );
    expect(recalled.filter(isDerivedRecallText)).toHaveLength(1);
  });

  it("makes no second call when every candidate is an episode", async () => {
    const { lists, recalled } = await recall(await store(0, 60), /never/);
    expect(lists).toHaveLength(1);
    expect(recalled.filter(isDerivedRecallText)).toHaveLength(recalled.length);
    expect(recalled.length).toBeGreaterThan(0);
  });

  it("knows a derived record by its text, a merged one too", () => {
    const record = (content: string) =>
      ({ id: "r", scope: "workspace", content, tags: [] }) as unknown as MemoryRecord;
    for (const content of [
      "Action Episode [SUCCESS score=1.00]: x",
      "Task [completed|verify:pass]: x",
      "Procedural Playbook [x] (candidate): x",
      "[Abstract of 2 related memories] Action Episode [SUCCESS score=1.00]: x",
    ]) {
      expect(isDerivedRecallText(content)).toBe(true);
      expect(isDerivedRecallRecord(record(content))).toBe(true);
    }
    for (const content of [
      "The task list is in drawer 4.",
      "[Abstract of 2 related memories] Tea at 4.",
    ]) {
      expect(isDerivedRecallText(content)).toBe(false);
      expect(isDerivedRecallRecord(record(content))).toBe(false);
    }
  });
});
