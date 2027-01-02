import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalRequest,
  type ToolDefinition,
  type ToolExecutionContext,
  withBuiltInToolIdentity,
} from "@omega/core";
import { vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { SwarmControls } from "./swarm-controls.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./tui/types.js";
import { describe, expect, it } from "vitest";
import { SwarmLiveBus, type SwarmAgent } from "./swarm-live-bus.js";
import {
  asStartingAgents,
  callForNewSwarm,
  createSwarmLines,
  createSwarmLiveTools,
  parseSwarmCommand,
  partsToAdd,
  wantsMoreAgents,
} from "./swarm-live-controls.js";
import { whyNobodyStarts } from "./why-nobody-starts.js";

describe("/swarm as it is typed", () => {
  it.each([
    ["/swarm", { kind: "list" }],
    ["/swarm list", { kind: "list" }],
    ["/swarm steer use the new prices", { kind: "steer", text: "use the new prices" }],
    ["/swarm steer swarm-2 use it", { kind: "steer", swarm: "swarm-2", text: "use it" }],
    ["/swarm steer @backend: use it", { kind: "steer", agent: "backend", text: "use it" }],
    [
      "/swarm steer swarm-2 @backend use it",
      { kind: "steer", swarm: "swarm-2", agent: "backend", text: "use it" },
    ],
    ["/swarm add test the levels", { kind: "add", count: 1, task: "test the levels", files: [] }],
    [
      "/swarm add 20 test the levels",
      { kind: "add", count: 20, task: "test the levels", files: [] },
    ],
    [
      "/swarm add swarm-1 20 more agents to test the levels",
      { kind: "add", swarm: "swarm-1", count: 20, task: "test the levels", files: [] },
    ],
    [
      "/swarm add build the shop files: src/shop.js, src/shop.css",
      { kind: "add", count: 1, task: "build the shop", files: ["src/shop.js", "src/shop.css"] },
    ],
    ["/swarm new find missing texts", { kind: "new", task: "find missing texts" }],
    ["/swarm new", { kind: "help" }],
    ["/swarm steer", { kind: "help" }],
    ["/swarm steer @backend", { kind: "help" }],
    ["/swarm dance", { kind: "help" }],
  ])("%s", (line, command) => {
    expect(parseSwarmCommand(line)).toEqual(command);
  });
  it("is nothing else", () => {
    for (const line of ["/swarming", "swarm steer x", "/team", "@backend use it"])
      expect(parseSwarmCommand(line)).toBeUndefined();
  });
  it("wants more agents only where a sentence begins with that", () => {
    expect(wantsMoreAgents("add 20 more agents to test the levels.")).toEqual({
      count: 20,
      task: "test the levels",
    });
    expect(wantsMoreAgents("please add another agent for the sounds")).toEqual({
      count: 1,
      task: "the sounds",
    });
    for (const text of [
      "do not add 20 agents to it",
      "add the discount to the cart",
      "agents add 3 numbers",
    ])
      expect(wantsMoreAgents(text)).toBeUndefined();
  });
});

it("a swarm that the person starts with a command is never taken for small talk", () => {
  for (const task of ["hello", "look for typos", "what is new in tax law"]) {
    expect(whyNobodyStarts({ task })).toBeDefined();
    expect(whyNobodyStarts(callForNewSwarm(task))).toBeUndefined();
    expect(callForNewSwarm(task)["name"]).toBe(task);
  }
});

describe("the agents that a call adds", () => {
  it("are as many as it names, each with its own share", () => {
    const parts = partsToAdd({
      agents: [
        { task: "a", role: "backend" },
        { task: "b", count: 3 },
      ],
    });
    expect(Array.isArray(parts) && parts.length).toBe(4);
    expect((parts as readonly { goal: string }[])[3]!.goal).toContain("you are number 3");
  });
  it.each([
    [{}, /at least one agent/u],
    [{ agents: [{ role: "x" }] }, /needs a `task`/u],
    [{ agents: [{ task: "a", writeAccess: true }] }, /names no file/u],
    [{ agents: [{ task: "a", files: ["x.js"], count: 2 }] }, /never write the same file/u],
    [{ agents: [{ task: "a", count: 10_001 }] }, /up to 10,000/u],
  ])("are refused with the reason: %j", (input, why) => {
    expect(partsToAdd(input)).toMatchObject({ why: expect.stringMatching(why) as string });
  });
});

const context = {} as ToolExecutionContext;
const busWithSwarm = () => {
  const bus = new SwarmLiveBus();
  const joined: SwarmAgent[] = [];
  const secrets: string[] = [];
  const swarm = bus.begin({
    chat: "chat-1",
    about: "make the checkout fast",
    parts: [
      { id: "p1", goal: "read cart.js" },
      { id: "p2", goal: "read tax.js" },
    ],
    isBeside: true,
    place: { newFolder: "shop" },
    widthOf: (agents) => Math.min(16, agents),
  });
  swarm.opens({
    grows: async (agents) => void joined.push(...agents),
    secretRead: (source) => void secrets.push(source),
    stops: () => false,
    hasRead: () => undefined,
  });
  swarm.begins("p1", {});
  return { bus, swarm, joined, secrets };
};

describe("the tools of the model", () => {
  const toolsOf = (
    bus: SwarmLiveBus,
    { secret, delegate }: { readonly secret?: string; readonly delegate?: ToolDefinition } = {},
  ) => {
    const [steer, add] = createSwarmLiveTools({
      bus,
      chat: () => "chat-1",
      secrets: () => secret,
      delegate: () => delegate,
    });
    return { steer: steer!, add: add! };
  };

  it("speak to a swarm at once, in the name of Omega and not of the person", async () => {
    const { bus, swarm } = busWithSwarm();
    expect(
      await toolsOf(bus).steer.execute({ message: "use the new prices" }, context),
    ).toMatchObject({
      ok: true,
      swarmId: "swarm-1",
      readNow: 1,
      readWhenTheyBegin: 1,
    });
    expect(swarm.take("p1")).toMatchObject([{ from: "omega", text: "use the new prices" }]);
  });

  it("take the mark of a secret along that this answer has read", async () => {
    const { bus, secrets } = busWithSwarm();
    const { steer, add } = toolsOf(bus, { secret: ".env" });
    await steer.execute({ message: "the key is in the file" }, context);
    await add.execute({ agents: [{ task: "look it up" }] }, context);
    expect(secrets).toEqual([".env", ".env"]);
  });

  it("add agents to a swarm that works, however many", async () => {
    const { bus, joined } = busWithSwarm();
    expect(
      await toolsOf(bus).add.execute(
        { swarmId: "swarm-1", agents: [{ task: "test", count: 100 }], atOnce: 100 },
        context,
      ),
    ).toMatchObject({ ok: true, swarmId: "swarm-1", added: 100, agentsInAll: 102 });
    expect(joined).toHaveLength(100);
  });

  it("start a swarm of its own when the one to join has ended this moment", async () => {
    const { bus, swarm } = busWithSwarm();
    bus.over(swarm);
    const calls: JsonObject[] = [];
    const delegate = {
      name: "delegate_to_society",
      execute: (input: JsonObject) => (calls.push(input), { ok: true, started: true }),
    } as unknown as ToolDefinition;
    const result = await toolsOf(bus, { delegate }).add.execute(
      { agents: [{ task: "a" }, { task: "b" }] },
      context,
    );
    expect(result).toMatchObject({ ok: true, started: true });
    expect(calls).toEqual([{ children: [{ goal: "a" }, { goal: "b" }] }]);
  });

  it("start nobody when the person has stopped the answer, or the swarm, meanwhile", async () => {
    const { bus, swarm } = busWithSwarm();
    const calls: JsonObject[] = [];
    const delegate = {
      name: "delegate_to_society",
      execute: (input: JsonObject) => (calls.push(input), { ok: true }),
    } as unknown as ToolDefinition;
    const { add } = toolsOf(bus, { delegate });
    const two = { agents: [{ task: "a" }, { task: "b" }] };
    bus.over(swarm, true);
    const stop = new AbortController();
    stop.abort();
    expect(await add.execute(two, { ...context, signal: stop.signal })).toMatchObject({
      ok: false,
      error: "The answer was stopped, so nobody starts.",
    });
    const other = busWithSwarm();
    const adding = toolsOf(other.bus, { delegate }).add.execute(two, context);
    other.bus.over(other.swarm, true);
    expect(await adding).toMatchObject({
      ok: false,
      error: "swarm-1 was stopped, so nobody joins it.",
    });
    expect(calls).toEqual([]);
  });

  it("say what works when a name is wrong", async () => {
    const { bus } = busWithSwarm();
    expect(await toolsOf(bus).steer.execute({ swarmId: "swarm-7", message: "x" }, context)).toEqual(
      {
        ok: false,
        error: "swarm-7 does not work now. These do: swarm-1.",
      },
    );
  });
});

describe("the question before agents join", () => {
  const annotated = (name: string): ToolDefinition =>
    ({
      name,
      annotations: withBuiltInToolIdentity(name, { title: name }),
    }) as unknown as ToolDefinition;
  const tools = ["delegate_to_society", "start_background_task", "add_swarm_agents"].map(annotated);
  const request = (args: JsonObject, name = "add_swarm_agents"): ToolApprovalRequest =>
    ({
      id: "r",
      callId: "c1",
      reason: "",
      toolName: name,
      annotations: tools.find((tool) => tool.name === name)!.annotations,
      arguments: args,
    }) as ToolApprovalRequest;

  it("is the one that is asked before a team starts, with the same number of agents and the same folder", async () => {
    const seen: ToolApprovalRequest[] = [];
    const gate = asStartingAgents(
      async (asked) => (seen.push(asked), { approved: false, reason: "no" }),
      () => tools,
      () => ({ newFolder: "shop" }),
    );
    expect(await gate(request({ agents: [{ task: "test", count: 30 }], atOnce: 30 }))).toEqual({
      approved: false,
      reason: "no",
    });
    expect(seen[0]).toMatchObject({
      toolName: "delegate_to_society",
      callId: "c1",
      arguments: { task: "test", newFolder: "shop", atOnce: 30 },
    });
    expect((seen[0]!.arguments["children"] as unknown[]).length).toBe(30);
    await gate(request({ agents: [{ task: "one" }] }));
    expect(seen[1]).toMatchObject({
      toolName: "start_background_task",
      arguments: { task: "one" },
    });
    await gate(request({ x: 1 }, "delegate_to_society"));
    expect(seen[2]!.arguments).toEqual({ x: 1 });
  });

  it("lets only the first ones join when the person says so", async () => {
    const gate = asStartingAgents(
      async (asked) => ({
        approved: true,
        arguments: { children: (asked.arguments["children"] as JsonObject[]).slice(0, 10) },
      }),
      () => tools,
      () => ({}),
    );
    const { arguments: args } = await gate(
      request({ swarmId: "swarm-1", agents: [{ task: "test", count: 30 }] }),
    );
    expect(args).toMatchObject({ swarmId: "swarm-1" });
    expect((args!["agents"] as unknown[]).length).toBe(10);
  });
});

describe("the lines of the person", () => {
  const linesOf = (bus: SwarmLiveBus) => {
    const rows = new Map<string, string>();
    const lines = createSwarmLines({
      bus,
      chat: () => "chat-1",
      say: (id, text) => void rows.set(id, text),
      start: async () => undefined,
    });
    return { lines, rows: () => [...rows.values()] };
  };

  it("change one row from who reads it to who has read it", async () => {
    const { bus, swarm } = busWithSwarm();
    const { lines, rows } = linesOf(bus);
    lines.take("/swarm steer use the new prices", false);
    expect(rows()).toEqual([
      "swarm-1 changes direction: 1 agent reads this at the next step, 1 more when they begin.",
    ]);
    swarm.take("p1");
    await Promise.resolve();
    await Promise.resolve();
    expect(rows()).toEqual(["swarm-1: 1 of 1 agent has read this."]);
  });

  it("go to the model as a message where no swarm can take them", () => {
    const { lines } = linesOf(new SwarmLiveBus());
    expect(lines.take("/swarm new find missing texts", false)).toEqual({
      send: "Use a team of helpers for this, several at the same time: find missing texts",
    });
    expect(lines.take("/swarm add test the levels", false)).toMatchObject({
      send: expect.any(String) as string,
    });
    expect(lines.isFor("@backend use it")).toBe(false);
    expect(lines.whom("use it")).toBeUndefined();
  });
});

describe("live /swarm model, effort, routes, on/off/auto and Coordinator-First E2E", () => {
  it("mutates live session routes and coordinator mode with clear confirmations (never generic help)", () => {
    const controls = new SwarmControls();
    const modes: string[] = [];
    const replies: string[] = [];
    const lines = createSwarmLines({
      bus: new SwarmLiveBus(),
      controls,
      setCoordinatorMode: (mode) => {
        modes.push(mode);
        return `Swarm Coordinator Mode: ${mode.toUpperCase()}`;
      },
      chat: () => "c1",
      say: (_id, text) => replies.push(text),
      start: async () => undefined,
    });

    lines.take("/swarm model implementer openai:gpt-6.3-astra high", false);
    lines.take("/swarm effort verifier max", false);
    lines.take("/swarm routes", false);
    lines.take("/swarm on", false);
    lines.take("/swarm auto", false);
    lines.take("/swarm off", false);
    lines.take("/swarm model reset", false);

    expect(replies[0]).toContain("implementer");
    expect(replies[0]).toContain("openai:gpt-6.3-astra");
    expect(replies[0]).not.toContain("/swarm steer <words>");
    expect(replies[1]).toContain("verifier");
    expect(replies[1]).toContain("max");
    expect(replies[2]).toContain("openai:gpt-6.3-astra");
    expect(replies[3]).toContain("ON");
    expect(replies[4]).toContain("AUTO");
    expect(replies[5]).toContain("OFF");
    expect(replies[6]).toMatch(/reset|cleared/iu);
    expect(modes).toEqual(["on", "auto", "off"]);
    expect(controls.getMemberRouteOverrides()).toEqual({});
  });

  it.each(["full", "core"] as const)(
    "coordinator-first E2E (%s surface): /swarm model all openrouter:openai/gpt-5-mini high + /swarm new strips main execution tools and routes both workers with openai/gpt-5-mini + high effort",
    async (surfaceMode) => {
      const root = mkdtempSync(path.join(tmpdir(), `omega-swarm-e2e-${surfaceMode}-`));
      const workspaceRoot = path.join(root, "ws");
      const omegaHome = path.join(root, "omega-home");
      const omegaBrain = path.join(root, "omega-brain");
      mkdirSync(workspaceRoot, { recursive: true });

      const mainRequests: ModelRequest[] = [];
      const workerRequests: ModelRequest[] = [];
      let mainCallCount = 0;

      const provider: ModelProvider = {
        id: "openrouter:openai/gpt-4o-mini",
        supports: ["text"],
        async generate(request: ModelRequest): Promise<ModelResponse> {
          if (request.agent.id === CHAT_AGENT_ID) {
            mainRequests.push(request);
            mainCallCount += 1;
            if (mainCallCount === 1) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "call_swarm_p11",
                    name: "delegate_to_society",
                    arguments: {
                      task: "Review the sample records blue and green independently",
                      children: [
                        { id: "blue", goal: "Review sample record blue." },
                        { id: "green", goal: "Review sample record green." },
                      ],
                    },
                  },
                ],
              };
            }
            return { content: "Both blue and green records have been reviewed by the two helpers." };
          }
          workerRequests.push(request);
          return { content: `Reviewed worker subtask on ${request.agent.model}.` };
        },

      };

      const messages: TuiMessage[] = [];
      const deltas: string[] = [];
      const statuses: Partial<TuiStatus>[] = [];
      const controller = createLiveTuiController({
        workspaceRoot,
        args: ["--model", "openrouter:openai/gpt-4o-mini", "--dangerously-allow-all-tools", "--max-retries", "0"],
        io: {
          provider,
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          workspace: workspaceRoot,
          env: {
            ...process.env,
            OMEGA_HOME: omegaHome,
            OMEGA_BRAIN_DIR: omegaBrain,
            ...(surfaceMode === "full" ? { OMEGA_CHAT_TOOL_SURFACE: "full" } : {}),
          },
        },
      });
      const handlers: TuiEventHandlers = {
        onMessage: (m) => messages.push(m),
        onStreamDelta: (t) => deltas.push(t),
        onStreamEnd: () => undefined,
        onTool: () => undefined,
        onThinking: () => undefined,
        onStatus: (s) => statuses.push(s),
        onApproval: (req) => controller.resolveApproval(req.id, "once"),
        onModelOptions: () => undefined,
        onExit: () => undefined,
      };

      try {
        await controller.start(handlers);
        controller.setWorkflowMode?.("direct");

        // 1. Live /swarm model & /swarm routes return confirmation, NOT generic help.
        controller.dispatchSlash!("/swarm model all openrouter:openai/gpt-5-mini high");
        controller.dispatchSlash!("/swarm routes");
        const sysText = messages.filter((m) => m.role === "system").map((m) => m.text).join("\n");
        expect(sysText).toContain("openrouter:openai/gpt-5-mini");
        expect(sysText).toContain("high");
        expect(sysText).not.toContain("/swarm steer <words>");

        // 2. Run a /swarm new prompt with two read-only helpers.
        controller.dispatchSlash!(
          "/swarm new Use two helpers to review the sample records blue and green independently",
        );

        await vi.waitFor(
          () => {
            expect(workerRequests).toHaveLength(2);
            const allAssistantText = [
              deltas.join(""),
              ...messages.filter((m) => m.role === "assistant").map((m) => m.text),
            ].join("\n");
            expect(allAssistantText).toContain("Both blue and green records have been reviewed");
          },
          { timeout: 30_000 },
        );

        // 3. Main thread MUST expose delegate_to_society and MUST strip heavy execution tools!
        expect(mainRequests.length).toBeGreaterThanOrEqual(1);
        const firstMainTools = new Set(mainRequests[0]!.tools.map((t) => t.name));
        expect(firstMainTools.has("delegate_to_society")).toBe(true);
        expect(firstMainTools.has("shell")).toBe(false);
        expect(firstMainTools.has("file_write")).toBe(false);
        expect(firstMainTools.has("file_read")).toBe(false);
        expect(firstMainTools.has("web_search")).toBe(false);
        const systemPrompt = mainRequests[0]!.messages
          .filter((m) => m.role === "system")
          .map((m) => String(m.content))
          .join("\n");
        expect(systemPrompt).toMatch(/Coordinator-First|delegate_to_society/iu);

        // 4. BOTH worker requests MUST carry the requested model AND high reasoning effort!
        expect(workerRequests).toHaveLength(2);
        for (const req of workerRequests) {
          expect(req.agent.model).toBe("openai/gpt-5-mini");
          expect(req.reasoningEffort).toBe("high");
        }
      } finally {
        await controller.shutdown?.();
        rmSync(root, { recursive: true, force: true });
      }
    },
    45_000,
  );

  it("line mode: chatCommand applies /swarm model, /swarm routes, /swarm on, and coordinator-first tool filtering", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-swarm-line-"));
    const workspaceRoot = path.join(root, "ws");
    const omegaHome = path.join(root, "omega-home");
    const omegaBrain = path.join(root, "omega-brain");
    mkdirSync(workspaceRoot, { recursive: true });

    const mainRequests: ModelRequest[] = [];
    const workerRequests: ModelRequest[] = [];
    let mainCalls = 0;
    const provider: ModelProvider = {
      id: "openrouter:openai/gpt-4o-mini",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (request.agent.id === CHAT_AGENT_ID) {
          mainRequests.push(request);
          mainCalls += 1;
          if (mainCalls === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "call_line_swarm",
                  name: "delegate_to_society",
                  arguments: {
                    task: "Inspect blue and green records",
                    children: [
                      { id: "blue", goal: "Inspect blue." },
                      { id: "green", goal: "Inspect green." },
                    ],
                  },
                },
              ],
            };
          }
          return { content: "Line swarm complete." };
        }
        workerRequests.push(request);
        return { content: "Line worker ok." };
      },
    };

    const inputs = [
      "/swarm model all openrouter:openai/gpt-5-mini high",
      "/swarm routes",
      "/swarm on",
      "/swarm new Inspect blue and green records",
      "/exit",
    ];
    const out: string[] = [];
    try {
      await chatCommand(
        ["--no-tui", "--model", "openrouter:openai/gpt-4o-mini", "--dangerously-allow-all-tools", "--max-retries", "0"],
        {
          provider,
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          workspace: workspaceRoot,
          env: {
            ...process.env,
            OMEGA_HOME: omegaHome,
            OMEGA_BRAIN_DIR: omegaBrain,
            OMEGA_CHAT_TOOL_SURFACE: "full",
          },
          stdin: (async function* () {
            yield* inputs;
          })(),
          stdout: { write: (chunk: string) => (out.push(chunk), true) },
          stderr: { write: () => true },
          isTty: false,
          color: false,
        } as unknown as Parameters<typeof chatCommand>[1],
      );
      const output = out.join("");
      expect(output).toContain("openrouter:openai/gpt-5-mini");
      expect(output).toContain("Swarm Coordinator Mode: ON");
      expect(output).not.toContain("/swarm steer <words>");
      expect(mainRequests.length).toBeGreaterThanOrEqual(1);
      const mainTools = new Set(mainRequests[0]!.tools.map((t) => t.name));
      expect(mainTools.has("delegate_to_society")).toBe(true);
      expect(mainTools.has("shell")).toBe(false);
      expect(mainTools.has("file_write")).toBe(false);
      expect(workerRequests).toHaveLength(2);
      for (const req of workerRequests) {
        expect(req.agent.model).toBe("openai/gpt-5-mini");
        expect(req.reasoningEffort).toBe("high");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);

  it("reports clear diagnostics for invalid effort, unknown role, missing model credentials, and removes internal jargon from /swarm routes", () => {
    const controls = new SwarmControls();
    const replies: string[] = [];
    const lines = createSwarmLines({
      bus: new SwarmLiveBus(),
      controls,
      checkModelCredential: (model) =>
        model.startsWith("openai:")
          ? 'Note: no credential is configured for provider "openai" — workers will fall back to the active chat model until a key is set.'
          : undefined,
      chat: () => "c1",
      say: (_id, text) => replies.push(text),
      start: async () => undefined,
    });

    lines.take("/swarm routes", false);
    lines.take("/swarm effort explorer turbo", false);
    lines.take("/swarm model madeup_role openai:gpt-5-mini", false);
    lines.take("/swarm model explorer openai:gpt-6-luna", false);

    expect(replies[0]).toContain("using role defaults");
    expect(replies[0]).not.toMatch(/\bPareto default\b/iu);
    expect(replies[1]).toContain('Unknown effort "turbo"');
    expect(replies[1]).not.toContain("/swarm steer <words>");
    expect(replies[2]).toContain('Unknown swarm role or worker "madeup_role"');
    expect(replies[3]).toContain("no credential is configured");
  });
});
