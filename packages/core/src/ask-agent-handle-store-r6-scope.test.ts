import { describe, expect, it } from "vitest";
import { InMemoryAskAgentHandleStore, withAskAgentHandleScope, type AskAgentHandleRecord } from "./ask-agent-handle-store.js";
import { ASK_AGENT_RESULT_TOOL_NAME, createAskAgentTools } from "./ask-agent.js";
import type { ToolExecutionContext } from "./types.js";

const session = { agentId: "caller", sessionId: "session", userId: "user", workspaceId: "workspace" };
const serverScope = { ...session, server: true } as const;
const record: AskAgentHandleRecord = {
  askId: "fixture-ask", scope: serverScope, agent: { id: "peer", name: "Peer" }, status: "running",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z"
};

describe("server ask handle store partition", () => {
  it("separates server scopes from library scopes with the same fields", async () => {
    const store = new InMemoryAskAgentHandleStore();
    await store.put(record);
    await expect(store.get(record.askId, serverScope)).resolves.toEqual(record);
    await expect(store.get(record.askId, session)).resolves.toBeUndefined();
  });

  it("checks the own discriminator on scoped updates", async () => {
    const store = new InMemoryAskAgentHandleStore();
    await store.put(record);
    const inherited = Object.assign(Object.create({ server: true }) as object, session);
    const result = { askId: record.askId, status: "done", agent: record.agent } as const;
    await expect(store.update(record.askId, inherited, { status: "done", result })).resolves.toBeUndefined();
    await expect(store.update(record.askId, serverScope, { status: "done", result })).resolves.toMatchObject({ result });
  });

  it("treats an inert mismatched store record as unknown and emits no collect events", async () => {
    const events: string[] = [];
    const terminal: AskAgentHandleRecord = { ...record, status: "done", result: {
      askId: record.askId, agent: record.agent, status: "done", answer: "Fixture", runId: "fixture-run", traceId: "fixture-trace"
    } };
    const tools = createAskAgentTools({
      directory: { resolve: () => [], run: () => { throw new Error("Nothing is dispatched by this test"); } },
      handles: {
        put: async () => {}, update: async () => undefined,
        get: async (id) => id === terminal.askId ? terminal : undefined
      },
      trace: { record(event) { events.push(event.kind); } }
    });
    const collect = tools.find((tool) => tool.name === ASK_AGENT_RESULT_TOOL_NAME)!;
    const context = { ...session, agent: { id: session.agentId }, runId: "caller-run", traceId: "caller-trace" } as ToolExecutionContext;
    const bind = () => ({ ...session, sessionId: "other-partition" });
    const mismatched = await withAskAgentHandleScope(bind, () => collect.execute({ askId: terminal.askId }, context));
    const missing = await withAskAgentHandleScope(bind, () => collect.execute({ askId: "missing" }, context));
    expect(mismatched).toEqual({ ...missing as object, askId: terminal.askId });
    expect(mismatched).toMatchObject({ status: "refused", code: "ask_unknown_handle" });
    for (const field of ["answer", "runId", "traceId"]) expect(mismatched).not.toHaveProperty(field);
    expect(events).toEqual([]);
  });
});
