import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

function specs(...ids: string[]): AgentSpec[] {
  return ids.map((id) => ({ id, name: id, instructions: `Answer as ${id}.`, model: "swarm-script", tools: [] }));
}

function scripted(steps: readonly { agentId: string; response: ModelResponse | Error }[]) {
  const calls: string[] = [];
  const provider: ModelProvider = {
    id: "swarm-script",
    supports: ["text"],
    async generate(request: ModelRequest) {
      const step = steps[calls.length];
      calls.push(request.agent.id);
      if (!step) throw new Error(`Unexpected model call for ${request.agent.id}`);
      expect(request.agent.id).toBe(step.agentId);
      if (step.response instanceof Error) throw step.response;
      return step.response;
    }
  };
  return { provider, calls };
}

function handoff(toAgentId: string): ModelResponse {
  return { content: `Passing to ${toAgentId}.`, handoff: { toAgentId, reason: "Specialist needed." } };
}

describe("createSwarm", () => {
  it("fills a mesh for absent handoffs and preserves explicit lists without mutating specs", () => {
    const { provider, calls } = scripted([]);
    const agents = specs("A", "B", "C", "D").map((spec) => Object.freeze(
      spec.id === "B" ? { ...spec, handoffs: ["C"] } : spec.id === "D" ? { ...spec, handoffs: [] } : spec
    ));
    const swarm = core.createSwarm({ agents: Object.freeze(agents), defaultAgent: "A", app: { providers: [provider] } });
    expect(swarm.app).toBeInstanceOf(core.OmegaApp);
    expect(swarm.app.getAgent("A").handoffs).toEqual(["B", "C", "D"]);
    expect(swarm.app.getAgent("B").handoffs).toEqual(["C"]);
    expect(swarm.app.getAgent("C").handoffs).toEqual(["A", "B", "D"]);
    expect(swarm.app.getAgent("D").handoffs).toEqual([]);
    expect(agents[0]?.handoffs).toBeUndefined();
    expect(agents[2]?.handoffs).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("rejects a defaultAgent outside the swarm before any model call", () => {
    const { provider, calls } = scripted([]);
    expect(() => core.createSwarm({ agents: specs("A", "B"), defaultAgent: "outside", app: { providers: [provider] } }))
      .toThrow(/defaultAgent/);
    expect(calls).toEqual([]);
  });

  it("rejects duplicate agent ids before any model call", () => {
    const { provider, calls } = scripted([]);
    expect(() => core.createSwarm({ agents: specs("A", "A"), defaultAgent: "A", app: { providers: [provider] } }))
      .toThrow(/unique/);
    expect(calls).toEqual([]);
  });

  it("rejects fewer than two agents before any model call", () => {
    const { provider, calls } = scripted([]);
    for (const agents of [specs(), specs("A")]) {
      expect(() => core.createSwarm({ agents, defaultAgent: "A", app: { providers: [provider] } })).toThrow(/at least two/);
    }
    expect(calls).toEqual([]);
  });

  it("starts a new session at the configured default agent, not the first agent", async () => {
    const { provider, calls } = scripted([{ agentId: "B", response: { content: "B answered" } }]);
    const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "B", app: { providers: [provider] } });
    const output = await swarm.run({ input: "Hello", sessionId: "new-session" });
    expect(output).toMatchObject({ content: "B answered", agentId: "B", activeAgent: "B", sessionId: "new-session" });
    expect(calls).toEqual(["B"]);
  });

  it("starts the next run at B after A hands off to B and returns activeAgent B", async () => {
    const { provider, calls } = scripted([
      { agentId: "A", response: { content: "Passing to B.", toolCalls: [
        { id: "handoff-b", name: core.OMEGA_HANDOFF_TOOL_NAME, arguments: { agent: "B", reason: "Specialist needed." } }
      ] } },
      { agentId: "B", response: { content: "B answered" } },
      { agentId: "B", response: { content: "B again" } }
    ]);
    const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] } });
    const first = await swarm.run({ input: "Help", sessionId: "conversation" });
    expect(first).toMatchObject({ content: "B answered", agentId: "B", activeAgent: "B" });
    expect(first.metadata?.handoffChain).toEqual(["A", "B"]);
    expect(first.messages.length).toBeGreaterThan(0);
    expect(first.traceId).toEqual(expect.any(String));
    const second = await swarm.run({ input: "More help", sessionId: "conversation" });
    expect(second).toMatchObject({ content: "B again", agentId: "B", activeAgent: "B" });
    expect(calls).toEqual(["A", "B", "B"]);
  });

  it("remembers the final agent of a multi-hop chain rather than the first target", async () => {
    const { provider, calls } = scripted([
      { agentId: "A", response: handoff("B") },
      { agentId: "B", response: handoff("C") },
      { agentId: "C", response: { content: "C answered" } },
      { agentId: "C", response: { content: "C again" } }
    ]);
    const swarm = core.createSwarm({ agents: specs("A", "B", "C"), defaultAgent: "A", app: { providers: [provider] } });
    const first = await swarm.run({ input: "Help", sessionId: "chain" });
    expect(first.metadata?.handoffChain).toEqual(["A", "B", "C"]);
    expect(first.activeAgent).toBe("C");
    expect((await swarm.run({ input: "Follow up", sessionId: "chain" })).activeAgent).toBe("C");
    expect(calls).toEqual(["A", "B", "C", "C"]);
  });

  it("keeps active agents separate for different sessions", async () => {
    const { provider, calls } = scripted([
      { agentId: "A", response: handoff("B") },
      { agentId: "B", response: { content: "Left answered" } },
      { agentId: "A", response: { content: "Right answered" } },
      { agentId: "B", response: { content: "Left follow up" } },
      { agentId: "A", response: { content: "Right follow up" } }
    ]);
    const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] } });
    expect((await swarm.run({ input: "Left", sessionId: "left" })).activeAgent).toBe("B");
    expect((await swarm.run({ input: "Right", sessionId: "right" })).activeAgent).toBe("A");
    expect((await swarm.run({ input: "More", sessionId: "left" })).activeAgent).toBe("B");
    expect((await swarm.run({ input: "More", sessionId: "right" })).activeAgent).toBe("A");
    expect(calls).toEqual(["A", "B", "A", "B", "A"]);
  });

  it.each(["orgId", "workspaceId", "userId"] as const)(
    "two tenants sharing one sessionId keep separate active agents (%s)", async (scope) => {
      const { provider, calls } = scripted([
        { agentId: "A", response: handoff("B") },
        { agentId: "B", response: { content: "First tenant answered" } },
        { agentId: "A", response: { content: "Second tenant answered" } },
        { agentId: "B", response: { content: "First tenant follow up" } },
        { agentId: "A", response: { content: "Second tenant follow up" } }
      ]);
      const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] } });
      const first = { sessionId: "shared", orgId: "org-a", workspaceId: "workspace-a", userId: "user-a" };
      const second = { ...first, [scope]: `${scope}-b` };

      expect((await swarm.run({ ...first, input: "Help" })).activeAgent).toBe("B");
      expect((await swarm.run({ ...second, input: "Hello" })).activeAgent).toBe("A");
      expect((await swarm.run({ ...first, input: "More" })).activeAgent).toBe("B");
      expect((await swarm.run({ ...second, input: "More" })).activeAgent).toBe("A");
      expect(calls).toEqual(["A", "B", "A", "B", "A"]);
    }
  );

  it("an inherited toJSON cannot merge two tenants' keys", async () => {
    const { provider } = scripted([]);
    const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] } });
    const starts: string[] = [];
    const activeAgents: string[] = [];
    // Isolate key routing from unrelated runtime serialization while the prototypes are polluted.
    const run = vi.spyOn(swarm.app, "run").mockImplementation(async (agentId) => {
      starts.push(agentId);
      return {
        id: "turn", agentId: starts.length === 1 ? "B" : agentId, sessionId: "shared", content: "Done",
        messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "trace"
      };
    });
    const previousArray = Object.getOwnPropertyDescriptor(Array.prototype, "toJSON");
    const previousObject = Object.getOwnPropertyDescriptor(Object.prototype, "toJSON");
    try {
      Object.defineProperty(Array.prototype, "toJSON", { value: () => "collapsed", configurable: true });
      Object.defineProperty(Object.prototype, "toJSON", { value: () => "collapsed", configurable: true });
      for (const orgId of ["org-a", "org-b", "org-a", "org-b"]) {
        activeAgents.push((await swarm.run({ input: "Hello", sessionId: "shared", orgId })).activeAgent);
      }
    } finally {
      if (previousArray) Object.defineProperty(Array.prototype, "toJSON", previousArray);
      else Reflect.deleteProperty(Array.prototype, "toJSON");
      if (previousObject) Object.defineProperty(Object.prototype, "toJSON", previousObject);
      else Reflect.deleteProperty(Object.prototype, "toJSON");
      run.mockRestore();
    }
    expect(starts).toEqual(["A", "A", "B", "A"]);
    expect(activeAgents).toEqual(["B", "A", "B", "A"]);
  });

  it("a store receives a tenant-scoped key, not the raw sessionId", async () => {
    const events: [string, string, string?][] = [];
    const activeAgentStore = {
      async get(key: string) { events.push(["get", key]); return undefined; },
      async set(key: string, agentId: string) { events.push(["set", key, agentId]); }
    };
    const { provider } = scripted([{ agentId: "A", response: { content: "Answered" } }]);
    const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] }, activeAgentStore });
    const output = await swarm.run({
      input: "Hello", sessionId: "shared", orgId: "org-a", workspaceId: "workspace-a", userId: "user-a"
    });

    const key = '["omega-swarm/v1","org-a","workspace-a","user-a","shared"]';
    expect(events).toEqual([["get", key], ["set", key, "A"]]);
    expect(output.sessionId).toBe("shared");
  });

  it("leaves the active agent unchanged when a later handoff hop fails", async () => {
    const failure = new Error("Scripted provider failure");
    const { provider, calls } = scripted([
      { agentId: "A", response: handoff("B") },
      { agentId: "B", response: { content: "B answered" } },
      { agentId: "B", response: handoff("A") },
      { agentId: "A", response: failure },
      { agentId: "B", response: { content: "Still B" } }
    ]);
    const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] } });
    await swarm.run({ input: "First", sessionId: "failure" });
    await expect(swarm.run({ input: "Fail", sessionId: "failure" })).rejects.toThrow("Scripted provider failure");
    expect((await swarm.run({ input: "Retry", sessionId: "failure" })).activeAgent).toBe("B");
    expect(calls).toEqual(["A", "B", "B", "A", "B"]);
  });

  it("always starts at the default agent without a sessionId", async () => {
    const { provider, calls } = scripted([
      { agentId: "A", response: handoff("B") },
      { agentId: "B", response: { content: "Session answered" } },
      { agentId: "A", response: handoff("B") },
      { agentId: "B", response: { content: "Unscoped answered" } },
      { agentId: "A", response: { content: "Fresh default" } },
      { agentId: "B", response: { content: "Session unchanged" } }
    ]);
    const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] } });
    await swarm.run({ input: "Scoped", sessionId: "scoped" });
    expect((await swarm.run({ input: "No session" })).activeAgent).toBe("B");
    expect((await swarm.run({ input: "No session again" })).activeAgent).toBe("A");
    expect((await swarm.run({ input: "Scoped again", sessionId: "scoped" })).activeAgent).toBe("B");
    expect(calls).toEqual(["A", "B", "A", "B", "A", "B"]);
  });

  it("uses an injected activeAgentStore and never reads or writes it for unscoped runs", async () => {
    const events: string[] = [];
    const key = '["omega-swarm/v1",null,null,null,"saved"]';
    const saved = new Map([[key, "B"]]);
    const activeAgentStore = {
      async get(sessionId: string) { events.push(`get:${sessionId}`); return saved.get(sessionId); },
      async set(sessionId: string, agentId: string) { events.push(`set:${sessionId}:${agentId}`); saved.set(sessionId, agentId); }
    };
    const { provider, calls } = scripted([
      { agentId: "B", response: handoff("A") },
      { agentId: "A", response: { content: "A answered" } },
      { agentId: "A", response: { content: "Unscoped" } }
    ]);
    const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] }, activeAgentStore });
    expect((await swarm.run({ input: "Resume", sessionId: "saved" })).activeAgent).toBe("A");
    expect(saved.get(key)).toBe("A");
    await swarm.run({ input: "Unscoped" });
    expect(events).toEqual([`get:${key}`, `set:${key}:A`]);
    expect(calls).toEqual(["B", "A", "A"]);
  });

  it("keeps the default activeAgentStore private to each swarm instance", async () => {
    const { provider, calls } = scripted([
      { agentId: "A", response: handoff("B") },
      { agentId: "B", response: { content: "First instance" } },
      { agentId: "A", response: { content: "Second instance" } },
      { agentId: "B", response: { content: "First again" } }
    ]);
    const options = { agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] } };
    const first = core.createSwarm(options);
    const second = core.createSwarm(options);
    await first.run({ input: "Hello", sessionId: "shared-id" });
    expect((await second.run({ input: "Hello", sessionId: "shared-id" })).activeAgent).toBe("A");
    expect((await first.run({ input: "Again", sessionId: "shared-id" })).activeAgent).toBe("B");
    expect(calls).toEqual(["A", "B", "A", "B"]);
  });

  it("does not activate a requested target when an explicit handoff list blocks routing", async () => {
    const { provider, calls } = scripted([
      { agentId: "A", response: handoff("B") },
      { agentId: "A", response: { content: "A again" } }
    ]);
    const agents = specs("A", "B").map((spec) => ({ ...spec, handoffs: [] }));
    const swarm = core.createSwarm({ agents, defaultAgent: "A", app: { providers: [provider] } });
    const first = await swarm.run({ input: "Try handoff", sessionId: "blocked" });
    expect(first.activeAgent).toBe("A");
    expect(first.metadata?.handoffBlocked).toMatchObject({ toAgentId: "B" });
    expect((await swarm.run({ input: "Again", sessionId: "blocked" })).activeAgent).toBe("A");
    expect(calls).toEqual(["A", "A"]);
  });
});

describe("createSwarm regressions", () => {
  it("keeps agent() guardrail checks on agents that receive generated mesh handoffs", async () => {
    const checked: string[] = [];
    const agents = specs("A", "B").map((spec) => Object.freeze(core.agent({
      ...spec,
      guardrails: [{
        id: `check-${spec.id}`,
        description: "Validate clean input before the model runs.",
        severity: "block",
        stages: ["input"],
        check({ agent }) {
          checked.push(agent.id);
          return { action: "pass" };
        }
      }]
    }).spec));
    const { provider, calls } = scripted([
      { agentId: "A", response: handoff("B") },
      { agentId: "B", response: { content: "B answered" } }
    ]);
    const swarm = core.createSwarm({ agents, defaultAgent: "A", app: { providers: [provider] } });
    expect(await swarm.run({ input: "Clean input" })).toMatchObject({ content: "B answered", activeAgent: "B" });
    expect(checked).toEqual(["A", "B"]);
    expect(calls).toEqual(["A", "B"]);
    expect(agents.every((spec) => spec.handoffs === undefined)).toBe(true);
  });

  it("an inherited sessionId is ignored, as the app ignores it", async () => {
    const calls: string[] = [];
    const events: string[] = [];
    const provider: ModelProvider = {
      id: "swarm-script",
      supports: ["text"],
      async generate(request: ModelRequest) {
        calls.push(request.agent.id);
        return { content: "Answered" };
      }
    };
    const activeAgentStore = {
      async get(sessionId: string) { events.push(`get:${sessionId}`); return "B"; },
      async set(sessionId: string, agentId: string) { events.push(`set:${sessionId}:${agentId}`); }
    };
    const swarm = core.createSwarm({ agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] }, activeAgentStore });
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "sessionId");
    // ownField ignores Object.prototype, not a caller's custom prototype or class getter.
    Object.defineProperty(Object.prototype, "sessionId", { value: "inherited-session", writable: true, configurable: true });
    try {
      const input = { input: "No own session" };
      expect(Object.hasOwn(input, "sessionId")).toBe(false);
      expect((await swarm.app.run("A", input)).agentId).toBe("A");
      expect((await swarm.run(input)).activeAgent).toBe("A");
      expect(events).toEqual([]);
      expect(calls).toEqual(["A", "A"]);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "sessionId", previous);
      else Reflect.deleteProperty(Object.prototype, "sessionId");
    }
  });
});

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "./types.js";

function historyScript() {
  const requests: { agentId: string; messages: Message[] }[] = [];
  const provider: ModelProvider = {
    id: "swarm-script",
    supports: ["text"],
    async generate(request) {
      requests.push({ agentId: request.agent.id, messages: request.messages.map((message) => ({ ...message })) });
      return request.agent.id === "A" ? handoff("B") : request.agent.id === "B" ? handoff("C") : { content: "C answered" };
    }
  };
  return { provider, requests };
}

const earlierSwarmTurns: Message[] = [
  { role: "user", content: "Earlier question" },
  { role: "assistant", content: "Earlier answer" }
];

function conversationalMessages(messages: Message[]) {
  return messages.filter((message) => message.role !== "system").map(({ role, content, toolCalls, toolCallId }) =>
    ({ role, content, toolCalls, toolCallId }));
}

describe("swarm persistence and handoff history", () => {
  it("a file-backed store keeps the active agent across swarm instances", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-swarm-store-"));
    const directory = join(root, "active");
    try {
      const { provider, calls } = scripted([
        { agentId: "A", response: handoff("B") },
        { agentId: "B", response: { content: "First instance" } },
        { agentId: "B", response: { content: "Restored instance" } },
        { agentId: "A", response: { content: "Separate session" } }
      ]);
      const options = { agents: specs("A", "B"), defaultAgent: "A", app: { providers: [provider] } };
      const first = core.createSwarm({ ...options, activeAgentStore: new core.FileSwarmActiveAgentStore({ directory }) });
      expect((await first.run({ input: "Help", sessionId: "persisted" })).activeAgent).toBe("B");
      const restored = core.createSwarm({ ...options, activeAgentStore: new core.FileSwarmActiveAgentStore({ directory }) });
      expect((await restored.run({ input: "Continue", sessionId: "persisted" })).activeAgent).toBe("B");
      expect((await restored.run({ input: "New", sessionId: "other" })).activeAgent).toBe("A");
      expect(calls).toEqual(["A", "B", "B", "A"]);
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("the store file name is the sha256 of the session id and corrupt files read as no active agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-swarm-filename-"));
    const directory = join(root, "active");
    const sessionId = "../../session/with\\separators?";
    const name = `${createHash("sha256").update(sessionId).digest("hex")}.json`;
    const file = join(directory, name);
    try {
      const store = new core.FileSwarmActiveAgentStore({ directory });
      expect(await store.get(sessionId)).toBeUndefined();
      await store.set(sessionId, "B");
      expect(await readdir(directory)).toEqual([name]);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ activeAgent: "B", version: 1 });
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(await store.get(sessionId)).toBe("B");
      expect(await store.get("unknown")).toBeUndefined();
      for (const corrupt of ["{", "null", "[]", '"B"', "{}", '{"activeAgent":7}', '{"activeAgent":""}']) {
        await writeFile(file, corrupt);
        expect(await store.get(sessionId)).toBeUndefined();
      }
      await Promise.all([store.set(sessionId, "A"), store.set(sessionId, "B")]);
      expect(["A", "B"]).toContain(await store.get(sessionId));
      expect(await readdir(directory)).toEqual([name]);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      await rm(file);
      await mkdir(file);
      expect(await store.get(sessionId)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("last-turn handoff history gives the receiving agent only the latest user turn", async () => {
    const { provider, requests } = historyScript();
    const swarm = core.createSwarm({
      agents: specs("A", "B", "C"), defaultAgent: "A", app: { providers: [provider] }, handoffHistory: "last-turn"
    });
    const input: Message["content"] = [{ type: "text", text: "Latest question" }];
    await swarm.run({ input, history: earlierSwarmTurns });
    expect(requests.map((request) => request.agentId)).toEqual(["A", "B", "C"]);
    expect(requests[0]!.messages).toEqual(expect.arrayContaining(earlierSwarmTurns));
    for (const request of requests.slice(1)) {
      const conversation = request.messages.filter((message) => message.role !== "system");
      expect(conversation[0]).toMatchObject({ role: "user", content: input });
      expect(conversation.some((message) => message.content === "Earlier question" || message.content === "Earlier answer")).toBe(false);
      expect(conversation.filter((message) => message.role === "user")).toHaveLength(2); // Actual turn + this hop's routing note.
      expect(request.messages.find((message) => message.role === "system")?.content).toContain(`Answer as ${request.agentId}.`);
    }
    expect(earlierSwarmTurns).toEqual([
      { role: "user", content: "Earlier question" }, { role: "assistant", content: "Earlier answer" }
    ]);
  });

  it("a custom handoff history function receives and filters the messages", async () => {
    const { provider, requests } = historyScript();
    const received: Message[][] = [];
    const swarm = core.createSwarm({
      agents: specs("A", "B", "C"), defaultAgent: "A", app: { providers: [provider] },
      handoffHistory(messages) {
        received.push([...messages]);
        return messages.filter((message) => message.content === "Earlier answer");
      }
    });
    await swarm.run({ input: "Latest question", history: earlierSwarmTurns });
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual(expect.arrayContaining([
      ...earlierSwarmTurns, { role: "user", content: "Latest question" }, { role: "assistant", content: "Passing to B." }
    ]));
    expect(received.every((messages) => messages.every((message) => message.role !== "system"))).toBe(true);
    expect(requests[0]!.messages).toEqual(expect.arrayContaining(earlierSwarmTurns));
    for (const request of requests.slice(1)) {
      const conversation = request.messages.filter((message) => message.role !== "system");
      expect(conversation[0]).toMatchObject({ role: "assistant", content: "Earlier answer" });
      expect(conversation).toHaveLength(2); // Filtered history + the framework's hop input.
      expect(conversation[1]).toMatchObject({ role: "user", content: expect.stringContaining("Latest question") });
    }
    const { provider: direct } = scripted([{ agentId: "A", response: { content: "No routing" } }]);
    let filtered = false;
    await core.createSwarm({
      agents: specs("A", "B"), defaultAgent: "A", app: { providers: [direct] },
      handoffHistory() { filtered = true; return []; }
    }).run({ input: "Direct answer", history: earlierSwarmTurns });
    expect(filtered).toBe(false);
  });

  it("default handoff history is unchanged", async () => {
    const baseline = historyScript();
    const agents = specs("A", "B", "C").map((agent) => ({ ...agent, handoffs: ["A", "B", "C"].filter((id) => id !== agent.id) }));
    await core.createOmega({ agents, defaultAgent: "A", providers: [baseline.provider] })
      .run("A", { input: "Latest question", history: earlierSwarmTurns }, { maxHandoffs: 3 });
    for (const mode of [undefined, "full"] as const) {
      const { provider, requests } = historyScript();
      const swarm = core.createSwarm({
        agents: specs("A", "B", "C"), defaultAgent: "A", app: { providers: [provider] },
        ...(mode === undefined ? {} : { handoffHistory: mode })
      });
      await swarm.run({ input: "Latest question", history: earlierSwarmTurns });
      expect(requests.map(({ agentId, messages }) => ({ agentId, messages: conversationalMessages(messages) })))
        .toEqual(baseline.requests.map(({ agentId, messages }) => ({ agentId, messages: conversationalMessages(messages) })));
      for (const request of requests.slice(1)) expect(request.messages).toEqual(expect.arrayContaining(earlierSwarmTurns));
    }
  });
});

it("last-turn history keeps the real user turn and its attachment when a runtime continuation follows it", async () => {
  const requests: { agentId: string; messages: Message[] }[] = [];
  const provider: ModelProvider = {
    id: "swarm-script",
    supports: ["text", "file"],
    async generate(request) {
      requests.push({ agentId: request.agent.id, messages: request.messages.map((message) => ({ ...message })) });
      if (requests.length === 1) return { content: "A draft" };
      return request.agent.id === "A" ? handoff("B") : request.agent.id === "B" ? handoff("C") : { content: "C answered" };
    }
  };
  const swarm = core.createSwarm({
    agents: specs("A", "B", "C"), defaultAgent: "A", handoffHistory: "last-turn",
    app: {
      providers: [provider],
      adversarialVerify: {
        maxRetries: 1,
        verifier: {
          async verify({ claimedSolution }) {
            return claimedSolution === "A draft"
              ? { protocol: core.OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "Read the attachment." }
              : { protocol: core.OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
          }
        }
      }
    }
  });
  const input: Message["content"] = [
    { type: "text", text: "Latest question with attachment" },
    { type: "file", filename: "context.txt", mimeType: "text/plain", data: "c3dhcm0=" }
  ];
  const output = await swarm.run({ input, history: earlierSwarmTurns });
  expect(output.activeAgent).toBe("C");
  expect(requests.map((request) => request.agentId)).toEqual(["A", "A", "B", "C"]);
  const continuation = requests[1]!.messages.find((message) => message.metadata?.runtimeContinuation === "adversarial_verify");
  expect(continuation).toMatchObject({ role: "user", content: expect.stringContaining("[ADVERSARIAL-VERIFY]") });
  for (const request of requests.slice(2)) {
    const conversation = request.messages.filter((message) => message.role !== "system");
    expect(conversation[0]).toMatchObject({ role: "user", content: input });
    expect(conversation.slice(1, 4)).toEqual([
      { role: "assistant", content: "A draft" }, continuation, { role: "assistant", content: "Passing to B." }
    ]);
    expect(conversation.filter((message) => Array.isArray(message.content))).toHaveLength(1);
    expect(conversation.some((message) => message.content === "Earlier question" || message.content === "Earlier answer")).toBe(false);
  }
});
