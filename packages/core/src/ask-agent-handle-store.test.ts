// The ask handle store: the in-memory store passes the contract every store must pass, the contract catches a store that
// reads scope through the prototype, ignores the scope or hands out its own records, and a store two apps share lets one
// collect an ask the other made. Deterministic: in-process models and stores; the agents are invented.
import { describe, expect, it } from "vitest";
import {
  ASK_AGENT_RESULT_TOOL_NAME,
  ASK_AGENT_TOOL_NAME,
  InMemoryAskAgentHandleStore,
  agent,
  askAgentHandleScopesMatch,
  checkAskAgentHandleStore,
  createOmega,
  type AskAgentHandleChange,
  type AskAgentHandleRecord,
  type AskAgentHandleScope,
  type AskAgentHandleStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

/** A store with one deliberate fault, to show the contract catches it. */
class FaultyStore implements AskAgentHandleStore {
  private readonly records = new Map<string, AskAgentHandleRecord>();
  constructor(private readonly fault: "prototype" | "no-scope" | "no-server-scope" | "shared-objects" | "overwrite") {}
  private matches(a: AskAgentHandleScope, b: AskAgentHandleScope): boolean {
    if (this.fault === "no-scope") return true;
    if (this.fault === "prototype") return a.server === b.server && a.agentId === b.agentId && a.sessionId === b.sessionId && a.userId === b.userId && a.orgId === b.orgId && a.workspaceId === b.workspaceId;
    if (this.fault === "no-server-scope") {
      const withoutServer = ({ server: _server, ...scope }: AskAgentHandleScope) => scope;
      return askAgentHandleScopesMatch(withoutServer(a), withoutServer(b));
    }
    return askAgentHandleScopesMatch(a, b);
  }
  async put(record: AskAgentHandleRecord): Promise<void> {
    if (this.records.has(record.askId)) throw new Error("exists");
    this.records.set(record.askId, this.fault === "shared-objects" ? record : JSON.parse(JSON.stringify(record)) as AskAgentHandleRecord);
  }
  async get(askId: string, scope: AskAgentHandleScope): Promise<AskAgentHandleRecord | undefined> {
    const record = this.records.get(askId);
    if (record === undefined || !this.matches(record.scope, scope)) return undefined;
    return this.fault === "shared-objects" ? record : JSON.parse(JSON.stringify(record)) as AskAgentHandleRecord;
  }
  async update(askId: string, scope: AskAgentHandleScope, change: AskAgentHandleChange): Promise<AskAgentHandleRecord | undefined> {
    const record = this.records.get(askId);
    if (record === undefined || !this.matches(record.scope, scope)) return undefined;
    if (this.fault !== "overwrite" && record.status !== "running") return undefined;
    const updated = { ...record, status: change.status, result: change.result, updatedAt: new Date().toISOString() };
    this.records.set(askId, updated);
    return JSON.parse(JSON.stringify(updated)) as AskAgentHandleRecord;
  }
}

describe("ask handle store contract", () => {
  it("the in-memory store passes it", async () => {
    await expect(checkAskAgentHandleStore(() => new InMemoryAskAgentHandleStore())).resolves.toBeUndefined();
  });

  it.each([
    ["prototype", "own fields"],
    ["no-scope", "scope"],
    ["no-server-scope", "server scope"],
    ["shared-objects", "copies"],
    ["overwrite", "first result stays"]
  ] as const)("catches a store with the %s fault", async (fault, check) => {
    await expect(checkAskAgentHandleStore(() => new FaultyStore(fault))).rejects.toThrow(`AskAgentHandleStore contract, ${check}`);
  });
});

describe("a shared handle store", () => {
  it("lets a second app collect an ask the first app made, in a later turn of the same session", async () => {
    const store = new InMemoryAskAgentHandleStore();
    const text = (request: ModelRequest): string | undefined => {
      const tool = request.messages.filter((message) => message.role === "tool").at(-1);
      return tool === undefined ? undefined : typeof tool.content === "string" ? tool.content : JSON.stringify(tool.content);
    };
    let askId = "";
    const model: ModelProvider = {
      id: "desk-model",
      supports: ["text"],
      async generate(request: ModelRequest) {
        const last = text(request);
        if (request.agent.id === "archivist") {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { content: "The vault door code is 4471-ORCHID." };
        }
        const user = request.messages.filter((message) => message.role === "user").at(-1)?.content;
        if (user === "Start the lookup.") {
          if (last === undefined) return { content: "", toolCalls: [{ id: "ask-1", name: ASK_AGENT_TOOL_NAME, arguments: { agent: "archivist", request: "What is the vault door code?", wait: "handle" } }] };
          askId = String((JSON.parse(last) as JsonObject).askId);
          return { content: "I asked the archivist and will check back." };
        }
        if (last === undefined) return { content: "", toolCalls: [{ id: "collect-1", name: ASK_AGENT_RESULT_TOOL_NAME, arguments: { askId, timeoutMs: 5_000 } }] };
        return { content: `Collected: ${last}` };
      }
    };
    const build = () => createOmega({
      providers: [model], autoTracing: false, askAgents: { handles: store },
      agents: [
        agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: model.id }),
        agent({ id: "archivist", name: "Archivist", instructions: "Records.", model: model.id })
      ]
    });
    const first = build();
    const second = build();
    await first.run("concierge", "Start the lookup.", { sessionId: "guest-durable", workspaceId: "ws-1" });
    expect(askId).toMatch(/^ask_/);
    const later = await second.run("concierge", "Collect the answer.", { sessionId: "guest-durable", workspaceId: "ws-1" });
    const collected = later.toolResults.find((result) => result.name === ASK_AGENT_RESULT_TOOL_NAME)?.content as JsonObject;
    expect(collected).toMatchObject({ askId, status: "done", answer: "The vault door code is 4471-ORCHID." });

    const elsewhere = await second.run("concierge", "Collect the answer.", { sessionId: "guest-durable", workspaceId: "ws-2" });
    expect(elsewhere.toolResults.find((result) => result.name === ASK_AGENT_RESULT_TOOL_NAME)?.content).toMatchObject({ status: "refused", code: "ask_unknown_handle" });
  });
});
