import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory";
import { createOmega, tool } from "./framework.js";
import { functionModel, scriptedModel } from "./testing/scripted-model.js";

const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({ id, name, arguments: args as never });
const ping = tool({ name: "ping", description: "d", inputSchema: { n: "number" }, execute: ({ n }: { n: number }) => ({ pong: n }) });
const build = (model: ReturnType<typeof scriptedModel>, agent: Record<string, unknown> = {}) =>
  createOmega({ providers: [model], tools: [ping], agents: [{ id: "a", name: "a", instructions: "x", model: model.id, tools: ["ping"], ...agent }], defaultAgent: "a" });

describe("agent loop: runtime hooks and events", () => {
  it("fires model response, tool plan, tool start, tool settle and tool result hooks in loop order", async () => {
    const log: string[] = [];
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "ping", { n: 1 })] }, "done"] });
    await build(model).run("go", {
      onModelResponse: () => { log.push("model"); },
      onToolPlan: () => { log.push("plan"); },
      onToolExecutionStarted: () => { log.push("start"); },
      onToolExecutionSettled: () => { log.push("settled"); },
      onToolResult: () => { log.push("result"); }
    } as never);
    expect(log.indexOf("model")).toBeLessThan(log.indexOf("plan"));
    expect(log.indexOf("plan")).toBeLessThan(log.indexOf("start"));
    expect(log.indexOf("start")).toBeLessThan(log.indexOf("settled"));
    expect(log.indexOf("settled")).toBeLessThan(log.indexOf("result"));
    expect(log.filter((e) => e === "model")).toHaveLength(2);
  });

  it("delivers streamed model events to onModelStreamEvent when the provider streams", async () => {
    const model = scriptedModel({ stream: true, turns: ["hello streaming world"] });
    const kinds: string[] = [];
    const out = await build(model).run("go", { onModelStreamEvent: (e: { kind: string }) => { kinds.push(e.kind); } } as never);
    expect(kinds[0]).toBe("model.stream.started");
    expect(kinds).toContain("model.stream.delta");
    expect(kinds.at(-1)).toBe("model.stream.completed");
    expect(out.content).toBe("hello streaming world");
  });

  it("a signal aborted before the run starts rejects without calling the model", async () => {
    const model = scriptedModel({ turns: ["never"] });
    const c = new AbortController();
    c.abort(new Error("already"));
    await expect(build(model).run("go", { signal: c.signal } as never)).rejects.toBeDefined();
    expect(model.calls).toBe(0);
  });

  it("aborting during the model call stops the loop before any tool runs", async () => {
    const c = new AbortController();
    let ran = 0;
    const t = tool({ name: "ping", description: "d", inputSchema: {}, execute: () => { ran += 1; return 1; } });
    const model = scriptedModel({ turns: [() => { c.abort(new Error("mid")); return { toolCalls: [call("c1", "ping")] }; }, "never"] });
    const app = createOmega({ providers: [model], tools: [t], agents: [{ id: "a", name: "a", instructions: "x", model: model.id, tools: ["ping"] }], defaultAgent: "a" });
    await expect(app.run("go", { signal: c.signal } as never)).rejects.toBeDefined();
    expect(ran).toBe(0);
    expect(model.calls).toBe(1);
  });

  it("a throwing observational hook does not corrupt the run's result", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "ping", { n: 2 })] }, "ok"] });
    const out = await build(model).run("go", {
      onToolExecutionStarted: () => { throw new Error("hook bug"); },
      onToolExecutionSettled: () => { throw new Error("hook bug 2"); }
    } as never);
    expect(out.toolResults[0]!.content).toEqual({ pong: 2 });
    expect(out.content).toBe("ok");
  });
});

describe("agent loop: messages, multimodal and sessions", () => {
  it("passes image parts to a model that supports images, unchanged and in order", async () => {
    const model = scriptedModel({ turns: ["a cat"], supports: ["text", "image"] });
    const parts = [{ type: "text", text: "what is this?" }, { type: "image", url: "https://x.test/cat.png", mimeType: "image/png" }];
    await build(model).run(parts as never);
    const content = model.requests[0]!.messages.at(-1)!.content as Array<{ type: string }>;
    expect(content.map((p) => p.type)).toEqual(["text", "image"]);
    expect(content[0]).toMatchObject({ type: "text", text: "what is this?" });
    expect(content[1]).toMatchObject({ type: "image", url: "https://x.test/cat.png", mimeType: "image/png" });
  });

  it("fails closed when the input carries an image and the model supports only text", async () => {
    const model = scriptedModel({ turns: ["never"] });
    const parts = [{ type: "image", url: "https://x.test/cat.png", mimeType: "image/png" }];
    await expect(build(model).run(parts as never)).rejects.toThrow(/image|modalit/i);
    expect(model.calls).toBe(0);
  });

  it("a session stamps its identity on every run and keeps no transcript of its own (history is the caller's)", async () => {
    const model = scriptedModel({ turns: ["first answer", "second answer"] });
    const session = build(model).session({ id: "from-id", sessionId: "from-sessionId", userId: "u1" });
    const r1 = await session.run("my name is Ada");
    const r2 = await session.run({ input: "what is my name?", history: r1.messages.filter((m) => m.role !== "system") } as never);
    expect([r1.sessionId, r2.sessionId]).toEqual(["from-sessionId", "from-sessionId"]);
    expect(JSON.stringify(model.requests[1]!.messages)).toContain("my name is Ada");
    const model2 = scriptedModel({ turns: ["a", "b"] });
    const s2 = build(model2).session();
    await s2.run("secret-beta");
    await s2.run("again");
    expect(JSON.stringify(model2.requests[1]!.messages)).not.toContain("secret-beta");
  });

  it("with session memory, each session's turns are stored under its own sessionId and never leak into another session's request", async () => {
    const model = scriptedModel({ turns: ["r1", "r2", "r3"] });
    const store = new InMemoryMemoryStore();
    const app = createOmega({ providers: [model], memory: store, agents: [{ id: "a", name: "a", instructions: "x", model: model.id, memory: { enabled: true, scopes: ["session"], writeUserMessages: true } as never }], defaultAgent: "a" });
    const s1 = app.session({ sessionId: "s1", userId: "u" } as never);
    await s1.run("secret-alpha");
    await app.session({ sessionId: "s2", userId: "u" } as never).run("hello");
    expect(JSON.stringify(model.requests[1]!.messages)).not.toContain("secret-alpha");
    const records = await store.list();
    const sessionsOf = (needle: string) => [...new Set(records.filter((r) => String(r.content).includes(needle)).map((r) => (r as { sessionId?: string }).sessionId))];
    expect(sessionsOf("secret-alpha")).toEqual(["s1"]);
    expect(sessionsOf("hello")).toEqual(["s2"]);
    await s1.run("again");
    expect(JSON.stringify(model.requests[2]!.messages)).not.toContain("hello"); // s2's turn stays out of s1
  });

  it("runs without tools when the agent lists none: the model is offered no tool", async () => {
    const model = scriptedModel({ turns: ["plain"] });
    await build(model, { tools: [] }).run("go");
    expect(model.requests[0]!.tools ?? []).toEqual([]);
  });

  it("history passed to a run lands between the system message and the new user turn", async () => {
    const model = scriptedModel({ turns: ["ok"] });
    await build(model).run({ input: "now", history: [{ role: "user", content: "before" }, { role: "assistant", content: "earlier reply" }] } as never);
    const roles = model.requests[0]!.messages.map((m) => `${m.role}:${typeof m.content === "string" ? m.content : ""}`);
    expect(roles.at(-1)).toBe("user:now");
    expect(roles.indexOf("user:before")).toBeLessThan(roles.indexOf("assistant:earlier reply"));
    expect(roles[0]!.startsWith("system")).toBe(true);
  });

  it("handoff: routes to the listed agent with the context (b's instructions, the original ask); an unlisted target is refused", async () => {
    const m = functionModel({
      respond: (r) => {
        const sys = JSON.stringify(r.messages[0]);
        if (sys.includes("I am A")) return { content: "passing on", handoff: { toAgentId: "b", reason: "b knows" } as never };
        return `B answers: ${JSON.stringify(r.messages).includes("refund") ? "saw refund" : "lost context"}`;
      }
    });
    const mk = (_target: string) =>
      createOmega({
        providers: [m],
        agents: [
          { id: "a", name: "a", instructions: "I am A", model: m.id, handoffs: ["b"] },
          { id: "b", name: "b", instructions: "I am B", model: m.id }
        ],
        defaultAgent: "a"
      });
    const out = await mk("b").run("I need a refund", { maxHandoffs: 2 } as never);
    expect(out.agentId).toBe("b");
    expect(out.content).toBe("B answers: saw refund");
    const bad = functionModel({ respond: () => ({ content: "x", handoff: { toAgentId: "ghost", reason: "r" } as never }) });
    const app = createOmega({ providers: [bad], agents: [{ id: "a", name: "a", instructions: "I am A", model: bad.id, handoffs: ["b"] }, { id: "b", name: "b", instructions: "B", model: bad.id }], defaultAgent: "a" });
    const refused = await app.run("go", { maxHandoffs: 2 } as never);
    expect(refused.agentId).toBe("a");
    expect(refused.metadata?.handoffBlocked).toMatchObject({ toAgentId: "ghost" });
    // A registered agent that is NOT on the caller's handoffs list is refused for the allowlist, not as unknown.
    const c = functionModel({ respond: (r) => (JSON.stringify(r.messages[0]).includes("I am A") ? { content: "x", handoff: { toAgentId: "c", reason: "r" } as never } : "C answers") });
    const app2 = createOmega({ providers: [c], agents: [{ id: "a", name: "a", instructions: "I am A", model: c.id, handoffs: ["b"] }, { id: "b", name: "b", instructions: "B", model: c.id }, { id: "c", name: "c", instructions: "C", model: c.id }], defaultAgent: "a" });
    const notListed = await app2.run("go", { maxHandoffs: 2 } as never);
    expect(notListed.agentId).toBe("a");
    expect(JSON.stringify(notListed.metadata?.handoffBlocked)).toMatch(/allowlist/i);
  });
});

describe("agent loop: hooks around failures and parallel calls", () => {
  it("onToolResult sees a failed tool as ok: false and the run still finishes", async () => {
    const boom = tool({ name: "boom", description: "d", inputSchema: {}, execute: () => { throw new Error("kaput"); } });
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "boom")] }, "recovered"] });
    const app = createOmega({ providers: [model], tools: [boom], agents: [{ id: "a", name: "a", instructions: "x", model: model.id, tools: ["boom"] }], defaultAgent: "a" });
    const seen: Array<{ name: string; ok: boolean }> = [];
    const out = await app.run("go", { onToolResult: (r: { name: string; ok: boolean }) => { seen.push({ name: r.name, ok: r.ok }); } } as never);
    expect(seen).toEqual([{ name: "boom", ok: false }]);
    expect(out.content).toBe("recovered");
  });

  it("each of several tool calls in one turn fires its own start, settle and result, and onModelResponse fires once per model call", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "ping", { n: 1 }), call("c2", "ping", { n: 2 }), call("c3", "ping", { n: 3 })] }, "done"] });
    const log: string[] = [];
    await build(model).run("go", {
      onModelResponse: () => { log.push("model"); },
      onToolExecutionStarted: () => { log.push("start"); },
      onToolExecutionSettled: () => { log.push("settled"); },
      onToolResult: () => { log.push("result"); }
    } as never);
    expect(log.filter((e) => e === "start")).toHaveLength(3);
    expect(log.filter((e) => e === "settled")).toHaveLength(3);
    expect(log.filter((e) => e === "result")).toHaveLength(3);
    expect(log.filter((e) => e === "model")).toHaveLength(model.calls);
  });

  it("a rejecting onModelResponse aborts the run (documented), and no tool runs after it", async () => {
    let ran = 0;
    const t = tool({ name: "ping", description: "d", inputSchema: {}, execute: () => { ran += 1; return 1; } });
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "ping")] }, "never"] });
    const app = createOmega({ providers: [model], tools: [t], agents: [{ id: "a", name: "a", instructions: "x", model: model.id, tools: ["ping"] }], defaultAgent: "a" });
    await expect(app.run("go", { onModelResponse: async () => { throw new Error("stop here"); } } as never)).rejects.toThrow("stop here");
    expect(ran).toBe(0);
    expect(model.calls).toBe(1);
  });

  it("an async onToolResult that returns nothing leaves the finished run's answer unchanged", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "ping", { n: 1 })] }, "ok"] });
    let settled = false;
    const out = await build(model).run("go", { onToolResult: async () => { settled = true; } } as never);
    expect(settled).toBe(true);
    expect(out.content).toBe("ok");
  });
});
