import { describe, expect, it, vi } from "vitest";
import { agent, createOmega } from "./framework.js";
import type { OmegaAppRunOptions } from "./framework.js";
import type { AgentSpec, ModelRequest, RunOutput } from "./types.js";
import type * as ForestRouterModule from "./forest-router.js";

// Loaded so that, before the module exists, each test fails by name rather than the file failing to import.
const { createForestRouter, ForestRouterError } = (await import("./forest-router.js").catch(() => ({}))) as typeof ForestRouterModule;

// Deterministic stub embedder: one dimension per vocabulary word, counted in the lower-cased text.
const VOCABULARY = ["code", "math", "poem", "cook"];
function stubEmbed() {
  const calls: string[][] = [];
  const embed = vi.fn(async (texts: string[]) => {
    calls.push([...texts]);
    return texts.map((text) => VOCABULARY.map((word) => text.toLowerCase().split(/[^a-z]+/).filter((token) => token === word).length));
  });
  return { embed, calls };
}

function nativeApp() {
  const seen: { model: string; request: ModelRequest }[] = [];
  const specs = [
    { id: "coder", description: "Writes code", instructions: "You write code and review code." },
    { id: "mathematician", description: "Solves math", instructions: "You do math proofs." },
    { id: "poet", description: "Writes a poem", instructions: "You write a poem on request." },
    { id: "chef", description: "Helps you cook", instructions: "You cook dinners." }
  ];
  const app = createOmega({
    agents: specs.map((spec) => agent({ ...spec, name: spec.id, model: spec.id, sandbox: { mode: "none" } })),
    providers: specs.map(({ id }) => ({ id, supports: ["text" as const], async generate(request: ModelRequest) {
      seen.push({ model: id, request });
      return { content: `answer from ${id}` };
    } }))
  });
  return { app, seen };
}

function output(agentId: string): RunOutput {
  return { id: `run-${agentId}`, agentId, sessionId: "session", traceId: "trace", content: `answer from ${agentId}`,
    messages: [], toolResults: [], learningItems: [], memoriesWritten: [] };
}

function stubApp(specs: Record<string, Partial<AgentSpec>>) {
  return {
    run: vi.fn(async (agentId: string, _input: string, _options?: OmegaAppRunOptions) => output(agentId)),
    getAgent: vi.fn((id: string) => {
      const spec = specs[id];
      if (spec === undefined) throw new Error(`Unknown agent: ${id}`);
      return { id, name: id, model: "m", instructions: "", ...spec } as AgentSpec;
    })
  };
}

describe("createForestRouter", () => {
  it("routes a task to the agent whose description and instructions are most similar, naming its tree", async () => {
    const { app } = nativeApp();
    const { embed } = stubEmbed();
    const router = createForestRouter({
      app,
      trees: [{ id: "technical", agents: ["coder", "mathematician"] }, { id: "creative", agents: ["poet", "chef"] }],
      embed
    });
    const route = await router.route("Please write a poem about the sea");
    expect(route.agentId).toBe("poet");
    expect(route.treeId).toBe("creative");
    expect(route.score).toBeCloseTo(1, 10);
    expect(route.ranked.map((entry) => entry.agentId)).toEqual(["poet", "coder", "mathematician", "chef"]);
    expect(route.ranked[0]).toEqual({ treeId: "creative", agentId: "poet", score: route.score });
    const technical = await router.route("review my code");
    expect(technical).toMatchObject({ agentId: "coder", treeId: "technical" });
  });

  it("routes over a flat agent list without a tree id", async () => {
    const { app } = nativeApp();
    const route = await createForestRouter({ app, agents: ["coder", "chef"], embed: stubEmbed().embed }).route("cook pasta");
    expect(route.agentId).toBe("chef");
    expect(route.treeId).toBeUndefined();
    expect("treeId" in route).toBe(false);
  });

  it("breaks a score tie by declaration order, deterministically", async () => {
    const app = stubApp({ second: { description: "code" }, first: { description: "code" }, other: { description: "poem" } });
    const embed = stubEmbed().embed;
    const forward = createForestRouter({ app, agents: ["first", "second", "other"], embed });
    const reverse = createForestRouter({ app, agents: ["second", "first", "other"], embed });
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await forward.route("code")).agentId).toBe("first");
      expect((await reverse.route("code")).agentId).toBe("second");
    }
    expect((await forward.route("code")).ranked.map((entry) => entry.agentId)).toEqual(["first", "second", "other"]);
  });

  it("falls back below the threshold, or throws a typed error when no fallback is configured", async () => {
    const { app } = nativeApp();
    const { embed } = stubEmbed();
    const withFallback = createForestRouter({ app, agents: ["coder", "poet"], embed, threshold: 0.5, fallback: "chef" });
    const fallen = await withFallback.route("what is the weather");
    expect(fallen.agentId).toBe("chef");
    expect(fallen.fallback).toBe(true);
    expect(fallen.treeId).toBeUndefined();
    expect(fallen.score).toBe(0);
    expect(fallen.ranked.map((entry) => entry.agentId)).toEqual(["coder", "poet"]);
    expect((await withFallback.route("a poem")).agentId).toBe("poet");

    const strict = createForestRouter({ app, agents: ["coder", "poet"], embed, threshold: 0.5 });
    const error = await strict.route("what is the weather").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ForestRouterError);
    expect(error).toMatchObject({ name: "ForestRouterError", code: "below_threshold", threshold: 0.5, score: 0 });
    expect((error as ForestRouterError).ranked.map((entry) => entry.agentId)).toEqual(["coder", "poet"]);
    await expect(strict.run("what is the weather")).rejects.toBeInstanceOf(ForestRouterError);
  });

  it("runs the chosen agent through app.run, forwarding signal, session and identity", async () => {
    const app = stubApp({ coder: { description: "code" }, poet: { description: "poem" } });
    const controller = new AbortController();
    const router = createForestRouter({ app, agents: ["coder", "poet"], embed: stubEmbed().embed });
    const result = await router.run("write a poem", {
      signal: controller.signal, sessionId: "s-1", userId: "u-1", orgId: "o-1", workspaceId: "w-1", metadata: { tag: "x" }
    });
    expect(result.route.agentId).toBe("poet");
    expect(result.output.agentId).toBe("poet");
    expect(app.run).toHaveBeenCalledTimes(1);
    const [agentId, input, options] = app.run.mock.calls[0]!;
    expect(agentId).toBe("poet");
    expect(input).toBe("write a poem");
    expect(options?.signal).toBe(controller.signal);
    expect(options).toMatchObject({ sessionId: "s-1", userId: "u-1", orgId: "o-1", workspaceId: "w-1", metadata: { tag: "x" } });
    expect(options?.agentId).toBeUndefined();
    await expect(router.run("write a poem", { journal: {} } as unknown as OmegaAppRunOptions)).rejects.toThrow(TypeError);
  });

  it("runs a native app's chosen agent end to end", async () => {
    const { app, seen } = nativeApp();
    const result = await createForestRouter({ app, agents: ["coder", "chef"], embed: stubEmbed().embed }).run("cook soup");
    expect(result.route.agentId).toBe("chef");
    expect(result.output.content).toBe("answer from chef");
    expect(seen.map((entry) => entry.model)).toEqual(["chef"]);
  });

  it("embeds the agents once for N routes and again only when an agent's text changes", async () => {
    const { app } = nativeApp();
    const { embed, calls } = stubEmbed();
    const router = createForestRouter({ app, agents: ["coder", "poet", "chef"], embed });
    await Promise.all([router.route("code"), router.route("poem")]);
    for (const task of ["cook", "code", "poem"]) await router.route(task);
    const agentBatches = calls.filter((texts) => texts.length === 3);
    expect(agentBatches).toHaveLength(1);
    expect(calls.filter((texts) => texts.length === 1)).toHaveLength(5);

    app.registerAgent(agent({ id: "chef", name: "chef", description: "Solves math", instructions: "Math.", model: "chef", sandbox: { mode: "none" } }));
    expect((await router.route("math")).agentId).toBe("chef");
    expect(calls.filter((texts) => texts.length === 3)).toHaveLength(2);
    await router.route("math");
    expect(calls.filter((texts) => texts.length === 3)).toHaveLength(2);
  });

  it("does not cache a failed agent embedding", async () => {
    const app = stubApp({ coder: { description: "code" }, poet: { description: "poem" } });
    const inner = stubEmbed().embed;
    let agentBatches = 0;
    // Fail only the agent batch (two texts), and only its first attempt; task embeds (one text) always succeed.
    const embed = vi.fn(async (texts: string[]) => {
      if (texts.length === 2 && ++agentBatches === 1) throw new Error("embedder down");
      return inner(texts);
    });
    const router = createForestRouter({ app, agents: ["coder", "poet"], embed });
    await expect(router.route("code")).rejects.toThrow("embedder down");
    const second = await router.route("poem");
    expect(second.agentId).toBe("poet");
    expect(agentBatches).toBe(2);
    expect((await router.route("code")).agentId).toBe("coder");
    expect(agentBatches).toBe(2);
  });

  it("picks the best agent when its score equals the threshold exactly (the threshold is inclusive)", async () => {
    const app = stubApp({ edge: { description: "edge" }, away: { description: "away" } });
    const embed = vi.fn(async (texts: string[]) => texts.map((text) => (text === "edge" ? [1, 0] : text === "away" ? [-1, 0] : [3, 4])));
    const route = await createForestRouter({ app, agents: ["edge", "away"], embed, threshold: 0.6, fallback: "away" }).route("task");
    expect(route.score).toBe(0.6);
    expect(route.agentId).toBe("edge");
    expect(route.fallback).toBeUndefined();
  });

  it("runs the fallback agent when the best score is above zero but below the threshold", async () => {
    const app = stubApp({ coder: { description: "code" }, chef: { description: "cook" } });
    const embed = vi.fn(async (texts: string[]) => texts.map((text) => (text === "code" ? [1, 0] : text === "cook" ? [0, -1] : [1, 1])));
    const router = createForestRouter({ app, agents: ["coder"], embed, threshold: 0.9, fallback: "chef" });
    const result = await router.run("task");
    expect(result.route).toMatchObject({ agentId: "chef", fallback: true });
    expect(result.route.score).toBeCloseTo(Math.SQRT1_2, 12);
    expect(result.route.score).toBeGreaterThan(0);
    expect(result.output.agentId).toBe("chef");
    expect(app.run).toHaveBeenCalledTimes(1);
    expect(app.run.mock.calls[0]![0]).toBe("chef");
  });

  it("refuses an unknown fallback agent id when the router is created", () => {
    const app = stubApp({ coder: { description: "code" } });
    const embed = stubEmbed().embed;
    expect(() => createForestRouter({ app, agents: ["coder"], embed, threshold: 0.5, fallback: "nobody" }))
      .toThrow(new TypeError("Forest router fallback is not a registered agent: nobody."));
    expect(embed).not.toHaveBeenCalled();
  });

  it("validates the threshold: -1 and 1 are valid; NaN, non-numbers and out-of-range values are refused", () => {
    const { app } = nativeApp();
    const { embed } = stubEmbed();
    for (const threshold of [-1, 1, 0]) expect(() => createForestRouter({ app, agents: ["coder"], embed, threshold })).not.toThrow();
    for (const threshold of [Number.NaN, "0.5", -1.000001, 1.000001, Number.POSITIVE_INFINITY, null]) {
      expect(() => createForestRouter({ app, agents: ["coder"], embed, threshold } as never), String(threshold)).toThrow(RangeError);
    }
  });

  it("names the tree on every ranked entry in tree mode, and on none in flat mode", async () => {
    const { app } = nativeApp();
    const trees = [{ id: "technical", agents: ["coder", "mathematician"] }, { id: "creative", agents: ["poet", "chef"] }];
    const tree = await createForestRouter({ app, trees, embed: stubEmbed().embed }).route("write a poem");
    expect(tree.ranked.map((entry) => [entry.agentId, entry.treeId])).toEqual([
      ["poet", "creative"], ["coder", "technical"], ["mathematician", "technical"], ["chef", "creative"]
    ]);
    const flat = await createForestRouter({ app, agents: ["coder", "poet", "chef"], embed: stubEmbed().embed }).route("write a poem");
    for (const entry of flat.ranked) expect(Object.hasOwn(entry, "treeId")).toBe(false);
  });

  it("embeds an agent with no description or instructions as its name, else its id, never as empty text", async () => {
    const specs: Record<string, Record<string, unknown>> = {
      coder: { id: "coder", name: "coder", model: "m", description: "code", instructions: "" },
      named: { id: "named", name: "Bare helper", model: "m", instructions: "" },
      bare: { id: "bare", model: "m", instructions: "  " }
    };
    const app = { run: vi.fn(async (id: string) => output(id)), getAgent: (id: string) => specs[id] as unknown as AgentSpec };
    const { embed, calls } = stubEmbed();
    await createForestRouter({ app, agents: ["coder", "named", "bare"], embed }).route("code");
    expect(calls[0]).toEqual(["code", "Bare helper", "bare"]);
    for (const text of calls[0]!) expect(text.trim()).not.toBe("");
  });

  it("run with an already-aborted signal makes no embed call and runs no agent", async () => {
    const app = stubApp({ coder: { description: "code" }, poet: { description: "poem" } });
    const { embed } = stubEmbed();
    const router = createForestRouter({ app, agents: ["coder", "poet"], embed });
    const controller = new AbortController();
    controller.abort(new Error("stop now"));
    await expect(router.run("code", { signal: controller.signal })).rejects.toThrow("stop now");
    expect(embed).not.toHaveBeenCalled();
    expect(app.run).not.toHaveBeenCalled();
  });

  it("run stops after an embed when the signal aborts while it is awaited", async () => {
    const app = stubApp({ coder: { description: "code" }, poet: { description: "poem" } });
    const controller = new AbortController();
    const inner = stubEmbed().embed;
    const embed = vi.fn(async (texts: string[]) => {
      const vectors = await inner(texts);
      controller.abort(new Error("cancelled mid-route"));
      return vectors;
    });
    const router = createForestRouter({ app, agents: ["coder", "poet"], embed });
    await expect(router.run("code", { signal: controller.signal })).rejects.toThrow("cancelled mid-route");
    expect(embed).toHaveBeenCalledTimes(1);
    expect(app.run).not.toHaveBeenCalled();
  });

  it("reads an agent's description and instructions as own data fields only", async () => {
    const inherited = Object.create({ description: "poem poem poem" }) as Record<string, unknown>;
    Object.assign(inherited, { id: "a", name: "a", model: "m", instructions: "code" });
    const getter = { id: "b", name: "b", model: "m", instructions: "cook" } as Record<string, unknown>;
    Object.defineProperty(getter, "description", { get: () => "poem poem poem", enumerable: true });
    const app = { run: vi.fn(async (id: string) => output(id)), getAgent: (id: string) => (id === "a" ? inherited : getter) as unknown as AgentSpec };
    const { embed, calls } = stubEmbed();
    await createForestRouter({ app, agents: ["a", "b"], embed }).route("poem");
    expect(calls[0]).toEqual(["code", "cook"]);
  });

  it("uses the app's own embed function when no embed option is given, and requires one otherwise", async () => {
    const stub = stubApp({ coder: { description: "code" }, poet: { description: "poem" } });
    const { embed } = stubEmbed();
    const route = await createForestRouter({ app: { ...stub, embed }, agents: ["coder", "poet"] }).route("poem");
    expect(route.agentId).toBe("poet");
    expect(embed).toHaveBeenCalled();
    const { app } = nativeApp();
    expect(() => createForestRouter({ app, agents: ["coder"] })).toThrow(TypeError);
  });

  it("refuses invalid configuration and malformed embeddings", async () => {
    const { app } = nativeApp();
    const { embed } = stubEmbed();
    expect(() => createForestRouter({ app, agents: [], embed })).toThrow(RangeError);
    expect(() => createForestRouter({ app, agents: ["coder", "coder"], embed })).toThrow(TypeError);
    expect(() => createForestRouter({ app, trees: [{ id: "t", agents: ["coder"] }, { id: "t", agents: ["poet"] }], embed })).toThrow(TypeError);
    expect(() => createForestRouter({ app, trees: [{ id: "a", agents: ["coder"] }, { id: "b", agents: ["coder"] }], embed })).toThrow(TypeError);
    expect(() => createForestRouter({ app, agents: ["coder"], trees: [{ id: "t", agents: ["poet"] }], embed } as never)).toThrow(TypeError);
    expect(() => createForestRouter({ app, agents: ["coder"], embed, threshold: 2 })).toThrow(RangeError);
    expect(() => createForestRouter({ app, agents: ["coder"], embed, fallback: "" })).toThrow(TypeError);
    await expect(createForestRouter({ app, agents: ["coder"], embed }).route("  ")).rejects.toThrow(TypeError);
    await expect(createForestRouter({ app, agents: ["nobody"], embed }).route("code")).rejects.toThrow("Unknown agent: nobody");
    const short = vi.fn(async () => [[1, 0]]);
    await expect(createForestRouter({ app, agents: ["coder", "poet"], embed: short }).route("code")).rejects.toThrow(TypeError);
    const ragged = vi.fn(async (texts: string[]) => texts.map((_, index) => (index === 0 ? [1, 0] : [1, 0, 0])));
    await expect(createForestRouter({ app, agents: ["coder", "poet"], embed: ragged }).route("code")).rejects.toThrow(TypeError);
    const nan = vi.fn(async (texts: string[]) => texts.map(() => [Number.NaN, 1]));
    await expect(createForestRouter({ app, agents: ["coder"], embed: nan }).route("code")).rejects.toThrow(TypeError);
  });

  it("scores very large and very small finite vectors without overflow, so the threshold still applies", async () => {
    const app = stubApp({ big: { description: "big" }, small: { description: "small" } });
    const embed = vi.fn(async (texts: string[]) => texts.map((text) =>
      text === "big" ? [1e160, 1e160] : text === "small" ? [1e-170, -1e-170] : [3e159, 3e159]));
    const route = await createForestRouter({ app, agents: ["small", "big"], embed, threshold: 0.9 }).route("query");
    expect(route.agentId).toBe("big");
    expect(route.score).toBeCloseTo(1, 10);
    expect(route.ranked.map((entry) => entry.score)).toEqual([route.score, 0]);
    const below = await createForestRouter({ app, agents: ["small"], embed, threshold: 0.9 }).route("query").catch((error: unknown) => error);
    expect(below).toBeInstanceOf(ForestRouterError);
  });

  it("treats an embed of null as omitted and calls the app's embed method on the app", async () => {
    const stub = stubApp({ coder: { description: "code" }, poet: { description: "poem" } });
    const inner = stubEmbed().embed;
    const app = { ...stub, provider: inner, async embed(this: { provider: typeof inner }, texts: string[]) { return this.provider(texts); } };
    const route = await createForestRouter({ app, agents: ["coder", "poet"], embed: null } as never).route("poem");
    expect((route as { agentId: string }).agentId).toBe("poet");
  });
});
