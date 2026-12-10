import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { assembleContextPack } from "./contexts.js";
import { OMEGA_HANDOFF_TOOL_NAME, agent, createOmega, type ModelProvider, type ModelRequest } from "./index.js";
import type { MemoryKind, MemoryPolicy, MemoryRecord } from "./types.js";

const IDENTITY = { sessionId: "trip", userId: "traveller" };
const QUESTION = "Which seats should the traveller choose?";
const FIXTURES: readonly { readonly kind?: MemoryKind; readonly content: string }[] = [
  { kind: "episodic", content: "The traveller picked aisle seats on the last trip." },
  { kind: "semantic", content: "The traveller prefers window seats on all flights." },
  { content: "The traveller asked about middle seats during intake." }
];

function recallPolicy(kinds: readonly MemoryKind[] | undefined): MemoryPolicy {
  return {
    enabled: true,
    scopes: ["session"],
    ...(kinds === undefined ? {} : { kinds: [...kinds] }),
    topK: 8,
    writeUserMessages: false,
    writeAssistantMessages: false,
    retrieval: { answerTimeSelection: false }
  };
}

async function seed(memory: InMemoryMemoryStore, agentId: string): Promise<MemoryRecord[]> {
  const records: MemoryRecord[] = [];
  for (const fixture of FIXTURES) {
    records.push(await memory.put({
      scope: "session",
      sessionId: IDENTITY.sessionId,
      ownerId: IDENTITY.userId,
      agentId,
      ...(fixture.kind === undefined ? {} : { kind: fixture.kind }),
      content: `${fixture.content} Source: ${agentId}.`,
      tags: ["conversation"],
      importance: 0.3
    }));
  }
  return records;
}

function ticketDesk(kinds: readonly MemoryKind[] | undefined) {
  const seen: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "handoff-kinds-model",
    supports: ["text"],
    async generate(request: ModelRequest) {
      seen.push({ ...request, messages: [...request.messages] });
      if (request.agent.id === "intake") {
        // Neither the answer nor the handoff note quotes a stored memory.
        return {
          content: "Passing you to ticketing.",
          toolCalls: [{
            id: "route-ticketing",
            name: OMEGA_HANDOFF_TOOL_NAME,
            arguments: { agent: "ticketing", reason: "seat question" }
          }]
        };
      }
      return { content: "Seat request reviewed." };
    }
  };
  const memory = new InMemoryMemoryStore({ embedder: null, lexical: false });
  const target = agent({
    id: "ticketing", name: "Ticketing", instructions: "Answer the seat question.",
    model: model.id, memory: recallPolicy(kinds)
  });
  const app = createOmega({
    providers: [model],
    memory,
    agents: [
      agent({
        id: "intake", name: "Intake", instructions: "Route the seat question.",
        model: model.id, memory: "off", handoffs: ["ticketing"]
      }),
      target
    ]
  });
  return { app, memory, seen, target: target.spec };
}

function systemOf(request: ModelRequest): string {
  return request.messages.filter((message) => message.role === "system")
    .map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content))
    .join("\n");
}

const ids = (records: readonly MemoryRecord[]): string[] => records.map((record) => record.id).sort();
const allowed = (records: readonly MemoryRecord[], kinds: readonly MemoryKind[]): MemoryRecord[] =>
  records.filter((record) => record.kind !== undefined && kinds.includes(record.kind));

// These exercise the real app.run router: callers cannot forge metadata.handoffFrom on a direct run.
describe("handoff memory kind admission", () => {
  it.each<{ name: string; kinds: MemoryKind[] }>([
    { name: "semantic-only", kinds: ["semantic"] },
    { name: "multiple allowed kinds", kinds: ["semantic", "episodic"] }
  ])("applies the target's $name policy to upstream records", async ({ kinds }) => {
    const { app, memory, seen } = ticketDesk(kinds);
    const records = await seed(memory, "intake");
    const expected = allowed(records, kinds);

    const output = await app.run("intake", QUESTION, { ...IDENTITY, maxHandoffs: 1 });

    expect(output.metadata?.handoffChain).toEqual(["intake", "ticketing"]);
    const targetRequest = seen.find((request) => request.agent.id === "ticketing");
    expect(targetRequest).toBeDefined();
    const system = systemOf(targetRequest!);
    for (const record of expected) expect(system).toContain(record.content);
    for (const record of records.filter((record) => !expected.includes(record))) {
      expect(system).not.toContain(record.content);
    }
    expect(ids(output.memoriesRecalled ?? [])).toEqual(ids(expected));
  });

  it.each<{ name: string; kinds: MemoryKind[] | undefined }>([
    { name: "omitted", kinds: undefined },
    { name: "empty", kinds: [] }
  ])("still recalls every upstream kind when the filter is $name", async ({ kinds }) => {
    const { app, memory, seen } = ticketDesk(kinds);
    const records = await seed(memory, "intake");

    const output = await app.run("intake", QUESTION, { ...IDENTITY, maxHandoffs: 1 });

    expect(output.metadata?.handoffChain).toEqual(["intake", "ticketing"]);
    const targetRequest = seen.find((request) => request.agent.id === "ticketing");
    expect(targetRequest).toBeDefined();
    const system = systemOf(targetRequest!);
    for (const record of records) expect(system).toContain(record.content);
    expect(ids(output.memoriesRecalled ?? [])).toEqual(ids(records));
  });

  it("keeps the same kind filter on a direct run without upstream recall", async () => {
    const { app, memory, seen } = ticketDesk(["semantic"]);
    await seed(memory, "intake");
    const ownRecords = await seed(memory, "ticketing");
    const expected = allowed(ownRecords, ["semantic"]);

    const output = await app.run("ticketing", QUESTION, IDENTITY);

    expect(output.metadata?.handoffChain).toBeUndefined();
    expect(ids(output.memoriesRecalled ?? [])).toEqual(ids(expected));
    const targetRequest = seen.find((request) => request.agent.id === "ticketing");
    expect(targetRequest).toBeDefined();
    expect(systemOf(targetRequest!)).toContain(expected[0]!.content);
  });
});

describe("handoff context assembly kinds override", () => {
  it.each<{
    name: string;
    policyKinds: MemoryKind[] | undefined;
    overrideKinds: MemoryKind[];
  }>([
    { name: "replaces the policy filter", policyKinds: ["semantic"], overrideKinds: ["episodic"] },
    { name: "supplies a filter when the policy has none", policyKinds: undefined, overrideKinds: ["semantic"] },
    { name: "clears the policy filter when empty", policyKinds: ["semantic"], overrideKinds: [] }
  ])("$name for both primary and upstream searches", async ({ policyKinds, overrideKinds }) => {
    const { memory, target } = ticketDesk(policyKinds);
    const records = [...await seed(memory, "intake"), ...await seed(memory, "ticketing")];
    const expected = overrideKinds.length === 0 ? records : allowed(records, overrideKinds);

    const pack = await assembleContextPack({
      memory,
      agent: target,
      input: { input: QUESTION, ...IDENTITY, metadata: { handoffFrom: ["intake"] } },
      context: { agent: target, runId: "recall-run", traceId: "recall-trace", ...IDENTITY },
      options: { kinds: Object.freeze([...overrideKinds]) }
    });

    expect(ids(pack.entries.map((entry) => entry.record))).toEqual(ids(expected));
    expect(new Set(pack.entries.map((entry) => entry.record.agentId))).toEqual(new Set(["intake", "ticketing"]));
  });
});
