import { describe, expect, it, vi } from "vitest";
import * as omega from "./index.js";
import { agent, createOmega, tool } from "./framework.js";
import { functionModel } from "./testing/scripted-model.js";
import type { ModelRequest, ModelResponse, RunInput, RunOutput } from "./types.js";

// Imported through the package index so each test fails by name until the preset is exported.
const { createHeavySwarm, HeavySwarmError, HEAVY_SWARM_DEFAULT_ROLES } = omega;

// Deterministic in-process functionModel stubs only: no live provider, no network.
type Stage = "plan" | "role" | "synthesize" | "verify";
interface Payload { protocol: string; stage: Stage; role?: string; question: string; task?: string; reference?: { question: string }; [key: string]: unknown }
function payload(request: ModelRequest): Payload {
  const user = request.messages.filter((message) => message.role === "user").at(-1);
  return JSON.parse(String(user?.content)) as Payload;
}
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const ROLE_NAMES = ["research", "analysis", "alternatives", "verification"];
const plan = (names: readonly string[] = ROLE_NAMES) => JSON.stringify({ questions: Object.fromEntries(names.map((name) => [name, `What about ${name}?`])) });

function fixture(respond: (p: Payload, request: ModelRequest) => string | ModelResponse | Promise<string | ModelResponse>) {
  const requests: { payload: Payload; request: ModelRequest }[] = [];
  const model = functionModel({ id: "m", respond: async (request) => {
    const p = payload(request);
    requests.push({ payload: p, request });
    return respond(p, request);
  } });
  const lookup = tool({ name: "lookup", description: "Look something up", inputSchema: { type: "object", properties: {} }, execute: async () => "found" });
  const app = createOmega({ providers: [model], tools: [lookup],
    agents: [agent({ id: "host", name: "Host", model: "m", instructions: "Host agent." }), agent({ id: "judge", name: "Judge", model: "m", instructions: "Custom synthesizer." })] });
  const stage = (name: Stage) => requests.filter((entry) => entry.payload.stage === name);
  return { app, requests, stage };
}
const standard = (p: Payload): string => p.stage === "plan" ? plan()
  : p.stage === "role" ? `${p.role} output`
  : p.stage === "verify" ? "NO_OBJECTIONS"
  : "final answer";

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error("expected a rejection"); }, (error: unknown) => error);
}

describe("createHeavySwarm", () => {
  it("exports four default specialist roles", () => {
    expect(HEAVY_SWARM_DEFAULT_ROLES.map((role) => role.name)).toEqual(ROLE_NAMES);
    for (const role of HEAVY_SWARM_DEFAULT_ROLES) expect(role.instructions.length).toBeGreaterThan(0);
  });

  it("gives each role the sub-question from the planner's structured output and returns the synthesis", async () => {
    const f = fixture(standard);
    const result = await createHeavySwarm({ app: f.app }).run("Should we adopt X?");
    expect(f.stage("plan")).toHaveLength(1);
    expect(f.stage("plan")[0]!.payload.question).toBe("Should we adopt X?");
    expect(f.stage("role").map((entry) => [entry.payload.role, entry.payload.task]).sort())
      .toEqual(ROLE_NAMES.map((name) => [name, `What about ${name}?`]).sort());
    expect(result.answer).toBe("final answer");
    expect(result.roles).toEqual(ROLE_NAMES.map((name) => ({ role: name, question: `What about ${name}?`, output: `${name} output` })));
    expect(result.rounds).toEqual([{ round: 1, answer: "final answer" }]);
    expect(f.stage("verify")).toHaveLength(0);
  });

  it("refuses a plan that misses a role or adds one, with a typed INVALID_PLAN error", async () => {
    for (const bad of [plan(["research", "analysis", "alternatives"]), plan([...ROLE_NAMES, "extra"]), "not json",
      JSON.stringify({ questions: { research: " ", analysis: "a", alternatives: "b", verification: "c" } })]) {
      const f = fixture((p) => p.stage === "plan" ? bad : standard(p));
      const error = await rejection(createHeavySwarm({ app: f.app }).run("Q"));
      expect(error).toBeInstanceOf(HeavySwarmError);
      expect(error).toMatchObject({ code: "INVALID_PLAN" });
      expect(f.stage("role")).toHaveLength(0);
    }
  });

  it("runs roles concurrently, bounded by concurrency", async () => {
    for (const [concurrency, expected] of [[undefined, 4], [2, 2], [1, 1]] as const) {
      let inFlight = 0;
      let max = 0;
      const f = fixture(async (p) => {
        if (p.stage !== "role") return standard(p);
        inFlight++;
        max = Math.max(max, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight--;
        return `${p.role} output`;
      });
      const result = await createHeavySwarm({ app: f.app, ...(concurrency === undefined ? {} : { concurrency }) }).run("Q");
      expect(max).toBe(expected);
      expect(result.roles.map((entry) => entry.role)).toEqual(ROLE_NAMES);
    }
  });

  it("starts every role before any finishes when unbounded", async () => {
    const release = deferred();
    let started = 0;
    const allStarted = deferred();
    const f = fixture(async (p) => {
      if (p.stage !== "role") return standard(p);
      if (++started === 4) allStarted.resolve();
      await release.promise;
      return `${p.role} output`;
    });
    const running = createHeavySwarm({ app: f.app }).run("Q");
    await allStarted.promise;
    expect(f.stage("synthesize")).toHaveLength(0);
    release.resolve();
    await expect(running).resolves.toMatchObject({ answer: "final answer" });
  });

  it("shows the synthesizer every role output, in role order, as labelled data", async () => {
    const f = fixture(standard);
    await createHeavySwarm({ app: f.app }).run("Q");
    const synth = f.stage("synthesize");
    expect(synth).toHaveLength(1);
    expect(synth[0]!.payload.roleOutputs).toEqual(ROLE_NAMES.map((name) => ({ role: name, question: `What about ${name}?`, output: `${name} output` })));
  });

  it("records one failing role and still synthesizes from the others", async () => {
    const f = fixture((p) => {
      if (p.stage === "role" && p.role === "analysis") throw new Error("analysis provider down");
      return standard(p);
    });
    const result = await createHeavySwarm({ app: f.app }).run("Q");
    expect(result.answer).toBe("final answer");
    const failed = result.roles.find((entry) => entry.role === "analysis")!;
    expect(failed).toMatchObject({ role: "analysis", question: "What about analysis?" });
    expect("error" in failed && failed.error).toBeInstanceOf(Error);
    expect("output" in failed).toBe(false);
    expect(result.roles.filter((entry) => "output" in entry)).toHaveLength(3);
    const outputs = f.stage("synthesize")[0]!.payload.roleOutputs as Record<string, unknown>[];
    expect(outputs.find((entry) => entry.role === "analysis")).toEqual({ role: "analysis", question: "What about analysis?", failed: true });
  });

  it("an empty role answer counts as a failure", async () => {
    const f = fixture((p) => p.stage === "role" && p.role === "research" ? "   " : standard(p));
    const result = await createHeavySwarm({ app: f.app }).run("Q");
    expect(result.roles[0]).toMatchObject({ role: "research", error: expect.any(Error) });
  });

  it("throws a typed ALL_ROLES_FAILED error carrying every role failure when all roles fail", async () => {
    const f = fixture((p) => {
      if (p.stage === "role") throw new Error(`${p.role} down`);
      return standard(p);
    });
    const error = await rejection(createHeavySwarm({ app: f.app }).run("Q"));
    expect(error).toBeInstanceOf(HeavySwarmError);
    expect(error).toMatchObject({ name: "HeavySwarmError", code: "ALL_ROLES_FAILED" });
    expect((error as InstanceType<typeof HeavySwarmError>).roles.map((entry) => entry.role)).toEqual(ROLE_NAMES);
    expect(f.stage("synthesize")).toHaveLength(0);
  });

  it("typed errors for a failing planner and a failing synthesizer", async () => {
    const planner = fixture((p) => { if (p.stage === "plan") throw new Error("planner down"); return standard(p); });
    await expect(createHeavySwarm({ app: planner.app }).run("Q")).rejects.toMatchObject({ code: "PLANNER_FAILED" });
    const synth = fixture((p) => { if (p.stage === "synthesize") throw new Error("synth down"); return standard(p); });
    const error = await rejection(createHeavySwarm({ app: synth.app }).run("Q"));
    expect(error).toMatchObject({ code: "SYNTHESIZER_FAILED" });
    expect((error as InstanceType<typeof HeavySwarmError>).roles).toHaveLength(4);
  });

  it("propagates an abort during the role runs and never synthesizes", async () => {
    const controller = new AbortController();
    const started = deferred();
    const f = fixture(async (p, request) => {
      if (p.stage !== "role") return standard(p);
      started.resolve();
      return new Promise<string>((_resolve, reject) => {
        const signal = request.signal;
        if (signal === undefined) return;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const running = createHeavySwarm({ app: f.app, concurrency: 1 }).run("Q", { signal: controller.signal });
    await started.promise;
    const reason = new Error("stop now");
    controller.abort(reason);
    const error = await rejection(running);
    expect(error).toBe(reason);
    expect(f.stage("role")).toHaveLength(1);
    expect(f.stage("synthesize")).toHaveLength(0);
  });

  it("refuses an already-aborted signal before any model call", async () => {
    const f = fixture(standard);
    const controller = new AbortController();
    controller.abort(new Error("already"));
    await expect(createHeavySwarm({ app: f.app }).run("Q", { signal: controller.signal })).rejects.toThrow("already");
    expect(f.requests).toHaveLength(0);
  });

  it("feeds the verification role's objections back to the synthesizer, bounded by maxRounds", async () => {
    let synthCalls = 0;
    const f = fixture((p) => {
      if (p.stage === "verify") return `objection to ${String(p.answer)}`;
      if (p.stage === "synthesize") return `answer v${++synthCalls}`;
      return standard(p);
    });
    const result = await createHeavySwarm({ app: f.app, maxRounds: 3 }).run("Q");
    expect(result.rounds).toEqual([
      { round: 1, answer: "answer v1" },
      { round: 2, answer: "answer v2", objections: "objection to answer v1" },
      { round: 3, answer: "answer v3", objections: "objection to answer v2" }
    ]);
    expect(result.answer).toBe("answer v3");
    expect(f.stage("verify")).toHaveLength(2);
    expect(f.stage("verify").every((entry) => entry.payload.role === "verification")).toBe(true);
    expect(f.stage("synthesize")[1]!.payload).toMatchObject({ previousAnswer: "answer v1", objections: "objection to answer v1" });
  });

  it("stops refining when the verification role has no objections", async () => {
    let synthCalls = 0;
    const f = fixture((p) => p.stage === "synthesize" ? `answer v${++synthCalls}` : standard(p));
    const result = await createHeavySwarm({ app: f.app, maxRounds: 3 }).run("Q");
    expect(result.rounds).toEqual([{ round: 1, answer: "answer v1" }]);
    expect(f.stage("verify")).toHaveLength(1);
  });

  it("validates configuration: rounds 1..3, concurrency, roles, synthesizer and model", () => {
    const f = fixture(standard);
    for (const maxRounds of [0, 4, 1.5, Number.NaN]) expect(() => createHeavySwarm({ app: f.app, maxRounds })).toThrow(RangeError);
    for (const concurrency of [0, 17, 1.5]) expect(() => createHeavySwarm({ app: f.app, concurrency })).toThrow(RangeError);
    expect(() => createHeavySwarm({ app: f.app, roles: [] })).toThrow(RangeError);
    expect(() => createHeavySwarm({ app: f.app, roles: {} as never })).toThrow(TypeError);
    expect(() => createHeavySwarm({ app: f.app, roles: [{ name: "a", instructions: "x" }, { name: "a", instructions: "y" }] })).toThrow(TypeError);
    expect(() => createHeavySwarm({ app: f.app, roles: [{ name: "Bad Name", instructions: "x" }] })).toThrow(TypeError);
    expect(() => createHeavySwarm({ app: f.app, roles: [{ name: "a", instructions: "" }] })).toThrow(TypeError);
    // Extra rounds need a verification role to raise objections.
    expect(() => createHeavySwarm({ app: f.app, roles: [{ name: "a", instructions: "x" }], maxRounds: 2 })).toThrow(RangeError);
    expect(() => createHeavySwarm({ app: f.app, synthesizer: "missing" })).toThrow();
    expect(() => createHeavySwarm({ app: { run: vi.fn() } as never })).toThrow(TypeError);
    expect(() => createHeavySwarm({ app: createOmega({ providers: [] }) })).toThrow(TypeError);
    expect(() => createHeavySwarm({ app: createOmega({ providers: [] }), model: "m" })).not.toThrow();
  });

  it("rejects an empty question", async () => {
    const f = fixture(standard);
    await expect(createHeavySwarm({ app: f.app }).run("  ")).rejects.toThrow(TypeError);
    expect(f.requests).toHaveLength(0);
  });

  it("offers generated roles no tools unless the caller passes them, and only the ones passed", async () => {
    const f = fixture((p) => p.stage === "plan" ? plan(["plain", "tooled"]) : standard(p));
    await createHeavySwarm({ app: f.app, roles: [{ name: "plain", instructions: "Plain role." }, { name: "tooled", instructions: "Tooled role.", tools: ["lookup"] }] }).run("Q");
    const offered = (role: string) => (f.stage("role").find((entry) => entry.payload.role === role)!.request.tools ?? []).map((entry) => entry.name);
    expect(offered("plain")).toEqual([]);
    expect(offered("tooled")).toEqual(["lookup"]);
    expect((f.stage("plan")[0]!.request.tools ?? [])).toEqual([]);
    expect((f.stage("synthesize")[0]!.request.tools ?? [])).toEqual([]);
    // Nothing is registered on the caller's app.
    expect(() => f.app.getAgent("plain")).toThrow();
    const system = (role: string) => String(f.stage("role").find((entry) => entry.payload.role === role)!.request.messages.find((m) => m.role === "system")?.content);
    expect(system("plain")).toContain("Plain role.");
    expect(system("tooled")).toContain("Tooled role.");
    // Role agent ids never collide with the planner's or synthesizer's, whatever the role is called.
    const ids = new Set(f.requests.map((entry) => entry.request.agent.id));
    expect(ids.size).toBe(4);
  });

  it("uses a registered synthesizer agent when one is given, and the default agent's model otherwise", async () => {
    const f = fixture(standard);
    const run = vi.spyOn(f.app, "run");
    const result = await createHeavySwarm({ app: f.app, synthesizer: "judge" }).run("Q", { userId: "u1" });
    expect(result.answer).toBe("final answer");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![0]).toBe("judge");
    expect(String(f.stage("synthesize")[0]!.request.messages.find((m) => m.role === "system")?.content)).toContain("Custom synthesizer.");
    expect(f.requests.every((entry) => entry.request.agent.model === "m")).toBe(true);
  });

  it("ignores Object.prototype pollution of output and error when classifying roles", async () => {
    // The fixture is built first: only the swarm's own classification is under test here.
    const f = fixture((p) => p.stage === "role" && p.role !== "research" ? Promise.reject(new Error("down")) : standard(p));
    const proto = Object.prototype as Record<string, unknown>;
    proto.error = new Error("polluted");
    proto.output = "polluted";
    try {
      const result = await createHeavySwarm({ app: f.app }).run("Q");
      expect(result.answer).toBe("final answer");
      const outputs = f.stage("synthesize")[0]!.payload.roleOutputs as Record<string, unknown>[];
      expect(outputs.map((entry) => Object.hasOwn(entry, "failed"))).toEqual([false, true, true, true]);
    } finally {
      delete proto.error;
      delete proto.output;
    }
  });

  const guarded = (id = "host") => agent({ id, name: id, model: "m", instructions: "Guarded agent.", guardrails: [
    { id: "review", description: "Review the reply.", severity: "block", check: () => ({ action: "pass" as const }), stages: ["output"] }
  ] });

  it("fails closed when an app agent declares guardrails, unless the caller opts out or names a registered synthesizer", async () => {
    const model = functionModel({ id: "m", respond: (request) => standard(payload(request)) });
    for (const agents of [[guarded()], [agent({ id: "plain", name: "plain", model: "m", instructions: "Plain." }), guarded("other")]]) {
      const app = createOmega({ providers: [model], agents });
      expect(() => createHeavySwarm({ app })).toThrow(TypeError);
      expect(() => createHeavySwarm({ app })).toThrow(/unguardedGeneratedAgents: true/);
      await expect(createHeavySwarm({ app, unguardedGeneratedAgents: true }).run("Q")).resolves.toMatchObject({ answer: "final answer" });
      const synthesizer = agents.at(-1)!.spec.id;
      await expect(createHeavySwarm({ app, synthesizer }).run("Q")).resolves.toMatchObject({ answer: "final answer" });
    }
  });

  it("reads the app's own agent registry for the fail-closed check, never a caller-supplied knownAgents option", async () => {
    const model = functionModel({ id: "m", respond: (request) => standard(payload(request)) });
    const app = createOmega({ providers: [model], agents: [guarded()], knownAgents: [] });
    expect(() => createHeavySwarm({ app })).toThrow(TypeError);
    expect(() => createHeavySwarm({ app })).toThrow(/unguardedGeneratedAgents: true/);
  });

  it("repeats the fail-closed check at run(): an agent registered after construction rejects with a TypeError and no model call", async () => {
    for (const late of [guarded("late"), guarded("host")]) {
      const f = fixture(standard);
      const swarm = createHeavySwarm({ app: f.app });
      f.app.registerAgent(late);
      const error = await rejection(swarm.run("Q"));
      expect(error).toBeInstanceOf(TypeError);
      expect(String((error as Error).message)).toMatch(/unguardedGeneratedAgents: true/);
      expect(f.requests).toHaveLength(0);
      await expect(createHeavySwarm({ app: f.app, unguardedGeneratedAgents: true }).run("Q")).resolves.toMatchObject({ answer: "final answer" });
    }
  });

  it("an input-stage-only declared guardrail trips the fail-closed check", () => {
    const model = functionModel({ id: "m", respond: (request) => standard(payload(request)) });
    const inputOnly = agent({ id: "host", name: "host", model: "m", instructions: "Input-guarded.", guardrails: [
      { id: "screen", description: "Screen the request.", severity: "block", check: () => ({ action: "pass" as const }), stages: ["input"] }
    ] });
    expect(() => createHeavySwarm({ app: createOmega({ providers: [model], agents: [inputOnly] }) })).toThrow(TypeError);
  });

  it("an app-level guardrail check that no agent declares does not trip the fail-closed check", async () => {
    const model = functionModel({ id: "m", respond: (request) => standard(payload(request)) });
    const app = createOmega({ providers: [model], agents: [agent({ id: "host", name: "host", model: "m", instructions: "Plain." })],
      guardrailChecks: [{ id: "review", check: () => ({ action: "pass" as const }) }] });
    await expect(createHeavySwarm({ app }).run("Q")).resolves.toMatchObject({ answer: "final answer" });
  });

  const reviewCheck = { id: "review", check: () => ({ action: "pass" as const }) };

  it("fails closed when an agent's checks were registered without declaring guardrails on its spec", () => {
    const model = functionModel({ id: "m", respond: (request) => standard(payload(request)) });
    const app = createOmega({ providers: [model] });
    app.registerAgent({ spec: { id: "host", name: "host", model: "m", instructions: "Checked." }, tools: [], guardrailChecks: [reviewCheck] });
    expect(app.declaresAgentGuardrails()).toBe(true);
    expect(() => createHeavySwarm({ app })).toThrow(TypeError);
    expect(() => createHeavySwarm({ app })).toThrow(/unguardedGeneratedAgents: true/);
  });

  it("fails closed when the runtime holds checks for an agent it carried, such as a workflow's inline agent", () => {
    const model = functionModel({ id: "m", respond: (request) => standard(payload(request)) });
    const app = createOmega({ providers: [model], agents: [agent({ id: "host", name: "host", model: "m", instructions: "Plain." })] });
    expect(app.declaresAgentGuardrails()).toBe(false);
    expect(() => createHeavySwarm({ app })).not.toThrow();
    app.runtime.guardrailChecks.setAgentChecks("workflow-inline", [reviewCheck]);
    expect(app.declaresAgentGuardrails()).toBe(true);
    expect(() => createHeavySwarm({ app })).toThrow(/unguardedGeneratedAgents: true/);
  });

  it("checks again before each generated synthesis: a guarded agent registered mid-run stops the later rounds", async () => {
    const f = fixture((p) => {
      if (p.stage === "verify") {
        f.app.registerAgent(guarded("late"));
        return "objection";
      }
      return standard(p);
    });
    const error = await rejection(createHeavySwarm({ app: f.app, maxRounds: 2 }).run("Q"));
    expect(error).toBeInstanceOf(TypeError);
    expect(String((error as Error).message)).toMatch(/unguardedGeneratedAgents: true/);
    expect(f.stage("synthesize")).toHaveLength(1);
  });

  it("returns exactly answer, roles, rounds and stopReason, with no Error value and no caller secret", async () => {
    const f = fixture(standard);
    const result = await createHeavySwarm({ app: f.app }).run("Q", { userId: "SECRET-user", metadata: { token: "SECRET-token" } });
    expect(Object.keys(result).sort()).toEqual(["answer", "roles", "rounds", "stopReason"]);
    expect(result.rounds).toStrictEqual([{ round: 1, answer: "final answer" }]);
    expect(result.stopReason).toBe("max_rounds");
    const walk = (value: unknown): void => {
      expect(value).not.toBeInstanceOf(Error);
      if (typeof value === "string") expect(value).not.toMatch(/SECRET/);
      else if (value !== null && typeof value === "object") for (const entry of Object.values(value)) walk(entry);
    };
    walk(result);
  });

  it("names the refused option in each run-option TypeError", async () => {
    const f = fixture(standard);
    const swarm = createHeavySwarm({ app: f.app });
    for (const [options, message] of [
      [{ model: "m" }, /do not support model/],
      [{ agentId: "host" }, /do not support agentId/],
      [{ journal: {} }, /do not support journal/],
      [Object.defineProperty({}, "model", { value: "m", enumerable: false }), /do not support model/],
      [{ [Symbol("extra")]: 1 }, /Symbol\(extra\)/]
    ] as const) {
      const error = await rejection(swarm.run("Q", options as never));
      expect(error).toBeInstanceOf(TypeError);
      expect(String((error as Error).message)).toMatch(message);
    }
    expect(f.requests).toHaveLength(0);
  });

  it("keeps the last good round when a later synthesis fails", async () => {
    let synthCalls = 0;
    const f = fixture((p) => {
      if (p.stage === "verify") return "objection";
      if (p.stage === "synthesize" && ++synthCalls === 2) throw new Error("synth down");
      return p.stage === "synthesize" ? `answer v${synthCalls}` : standard(p);
    });
    const result = await createHeavySwarm({ app: f.app, maxRounds: 3 }).run("Q");
    expect(result.answer).toBe("answer v1");
    expect(result.rounds).toEqual([{ round: 1, answer: "answer v1" }]);
    expect(result.stopReason).toBe("synthesis_failed");
    expect(f.stage("verify")).toHaveLength(1);
  });

  it("reports why refinement stopped with a value-free stopReason", async () => {
    const cases = [
      { maxRounds: 1, verify: () => "objection", expected: "max_rounds", rounds: 1 },
      { maxRounds: 2, verify: () => "objection", expected: "max_rounds", rounds: 2 },
      { maxRounds: 3, verify: () => "NO_OBJECTIONS", expected: "no_objections", rounds: 1 },
      { maxRounds: 3, verify: () => { throw new Error("SECRET verifier down"); }, expected: "verification_failed", rounds: 1 }
    ] as const;
    for (const { maxRounds, verify, expected, rounds } of cases) {
      const f = fixture((p) => p.stage === "verify" ? verify() : standard(p));
      const result = await createHeavySwarm({ app: f.app, maxRounds }).run("Q");
      expect(result.stopReason).toBe(expected);
      expect(result.rounds).toHaveLength(rounds);
      expect(JSON.stringify(result)).not.toMatch(/SECRET/);
    }
  });

  it("rejects with the abort reason when the signal fires during a run that ignores it", async () => {
    const f = fixture(standard);
    const controller = new AbortController();
    const reason = new Error("aborted late");
    vi.spyOn(f.app, "run").mockImplementation(async () => {
      controller.abort(reason);
      return { id: "run-judge", agentId: "judge", sessionId: "s", traceId: "t", content: "ignored the signal",
        messages: [], toolResults: [], learningItems: [], memoriesWritten: [] } as RunOutput;
    });
    const error = await rejection(createHeavySwarm({ app: f.app, synthesizer: "judge" }).run("Q", { signal: controller.signal }));
    expect(error).toBe(reason);
  });

  it("gives each role its sub-question in a host-labelled task field, apart from the reference data", async () => {
    const f = fixture(standard);
    await createHeavySwarm({ app: f.app }).run("Should we adopt X?");
    for (const { payload: p, request } of f.stage("role")) {
      expect(Object.keys(p).sort()).toEqual(["protocol", "reference", "role", "stage", "task"]);
      expect(p.task).toBe(`What about ${p.role}?`);
      expect(p.reference).toEqual({ question: "Should we adopt X?" });
      const system = String(request.messages.find((m) => m.role === "system")?.content);
      expect(system).toContain("`task`");
      expect(system).toContain("`reference`");
    }
  });

  it("refuses run options outside the forwarded set with a TypeError, before any model call", async () => {
    const f = fixture(standard);
    for (const [key, value] of [["journal", {}], ["pendingToolTurn", {}], ["receiptCarry", {}], ["handoffResume", {}], ["agentId", "host"], ["maxToolCalls", 2], ["model", "m"]] as const) {
      await expect(createHeavySwarm({ app: f.app }).run("Q", { [key]: value } as never)).rejects.toThrow(TypeError);
    }
    expect(f.requests).toHaveLength(0);
  });

  it("refuses non-enumerable and symbol-keyed own run options instead of dropping them", async () => {
    const f = fixture(standard);
    const hidden = Object.defineProperty({ userId: "u1" }, "model", { value: "m", enumerable: false });
    await expect(createHeavySwarm({ app: f.app }).run("Q", hidden as never)).rejects.toThrow(TypeError);
    const hiddenJournal = Object.defineProperty({}, "agentId", { value: "host", enumerable: false });
    await expect(createHeavySwarm({ app: f.app }).run("Q", hiddenJournal as never)).rejects.toThrow(TypeError);
    await expect(createHeavySwarm({ app: f.app }).run("Q", { [Symbol("extra")]: 1 } as never)).rejects.toThrow(TypeError);
    expect(f.requests).toHaveLength(0);
  });

  it("forwards identity, copied metadata, signal and traceParent, never the caller's history, and derives internal session ids", async () => {
    const f = fixture(standard);
    const runtimeRun = vi.spyOn(f.app.runtime, "run");
    const appRun = vi.spyOn(f.app, "run");
    const controller = new AbortController();
    const metadata = { source: "test", nested: { a: 1 } };
    const traceParent = { traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", sampled: true };
    await createHeavySwarm({ app: f.app, synthesizer: "judge" }).run("Q", {
      userId: "u1", orgId: "o1", workspaceId: "w1", sessionId: "s1", metadata, signal: controller.signal, traceParent,
      history: [{ role: "user", content: "earlier turn" }]
    });
    const inputs = runtimeRun.mock.calls.map(([spec, input]) => ({ id: spec.id, input: input as RunInput }));
    expect(inputs).toHaveLength(6);
    for (const { input } of inputs) {
      expect(input).toMatchObject({ userId: "u1", orgId: "o1", workspaceId: "w1", metadata, traceParent });
      expect(input.metadata).not.toBe(metadata);
      expect(input.signal).toBe(controller.signal);
      expect(input.history).toEqual([]);
    }
    const sessions = Object.fromEntries(inputs.map(({ id, input }) => [id, input.sessionId]));
    expect(sessions).toEqual({
      "heavy-swarm-planner": "s1/heavy-swarm/planner",
      ...Object.fromEntries(ROLE_NAMES.map((name) => [`heavy-swarm-role-${name}`, `s1/heavy-swarm/role-${name}`])),
      judge: "s1"
    });
    expect(appRun).toHaveBeenCalledTimes(1);
    expect(appRun.mock.calls[0]![2]).toMatchObject({ sessionId: "s1", userId: "u1", history: [] });
  });

  it("passes no session id to any run when the caller gives none; with maxRounds above 1 every synthesis round is derived", async () => {
    for (const sessionId of [undefined, "s2"]) {
      const f = fixture((p) => p.stage === "verify" ? "objection" : standard(p));
      const runtimeRun = vi.spyOn(f.app.runtime, "run");
      await createHeavySwarm({ app: f.app, maxRounds: 2 }).run("Q", sessionId === undefined ? {} : { sessionId });
      const sessions = runtimeRun.mock.calls.map(([spec, input]) => [spec.id, Object.hasOwn(input, "sessionId") ? input.sessionId : "<none>"]);
      if (sessionId === undefined) expect(sessions.every(([, id]) => id === "<none>")).toBe(true);
      else {
        // The returned round is not known before it runs, so no synthesis round writes to the caller's session.
        expect(sessions.filter(([id]) => id === "heavy-swarm-synthesizer").map(([, s]) => s)).toEqual(["s2/heavy-swarm/synthesizer-r1", "s2/heavy-swarm/synthesizer-r2"]);
        expect(sessions.filter(([id]) => id === "heavy-swarm-review-verification").map(([, s]) => s)).toEqual(["s2/heavy-swarm/verifier"]);
        expect(sessions.some(([, s]) => s === "s2")).toBe(false);
      }
    }
  });

  it("runs the single synthesis round on the caller's session only when maxRounds is 1, for generated and registered synthesizers", async () => {
    for (const synthesizer of [undefined, "judge"]) {
      for (const [maxRounds, expected] of [[1, ["s3"]], [3, ["s3/heavy-swarm/synthesizer-r1", "s3/heavy-swarm/synthesizer-r2", "s3/heavy-swarm/synthesizer-r3"]]] as const) {
        const f = fixture((p) => p.stage === "verify" ? "objection" : standard(p));
        const runtimeRun = vi.spyOn(f.app.runtime, "run");
        const result = await createHeavySwarm({ app: f.app, maxRounds, ...(synthesizer === undefined ? {} : { synthesizer }) }).run("Q", { sessionId: "s3" });
        expect(result.rounds).toHaveLength(maxRounds);
        const synthId = synthesizer ?? "heavy-swarm-synthesizer";
        expect(runtimeRun.mock.calls.filter(([spec]) => spec.id === synthId).map(([, input]) => input.sessionId)).toEqual(expected);
      }
    }
  });

  it("refuses a role tool name the app does not register", () => {
    const f = fixture(standard);
    expect(() => createHeavySwarm({ app: f.app, roles: [{ name: "a", instructions: "x", tools: ["lookup"] }] })).not.toThrow();
    expect(() => createHeavySwarm({ app: f.app, roles: [{ name: "a", instructions: "x", tools: ["missing-tool"] }] })).toThrow(TypeError);
  });

  it("INVALID_PLAN carries the extraction or validation error as cause, never the plan text", async () => {
    const secretPlan = JSON.stringify({ questions: { research: "SECRET-SUBQ-1", analysis: "SECRET-SUBQ-2", alternatives: "SECRET-SUBQ-3", verification: "SECRET-SUBQ-4", secret_extra_key: "SECRET-SUBQ-5" } });
    for (const bad of ["SECRET-PLAN-TEXT not json", plan([...ROLE_NAMES, "secret_extra_key"]), secretPlan]) {
      const f = fixture((p) => p.stage === "plan" ? bad : standard(p));
      const error = await rejection(createHeavySwarm({ app: f.app }).run("Q")) as Error;
      expect(error).toMatchObject({ code: "INVALID_PLAN" });
      expect(error.cause).toBeInstanceOf(Error);
      expect(String((error.cause as Error).message)).not.toMatch(/secret/i);
      expect(String((error.cause as Error).message).length).toBeGreaterThan(0);
      // The plan text appears nowhere a caller would log it.
      for (const surface of [error.message, String(error), JSON.stringify({ message: error.message, cause: String(error.cause) })]) {
        expect(surface).not.toMatch(/secret|What about/i);
      }
    }
  });

  it("keeps role order, not completion order, in the result and the synthesizer's input", async () => {
    const f = fixture(async (p) => {
      if (p.stage !== "role") return standard(p);
      await new Promise((resolve) => setTimeout(resolve, (4 - ROLE_NAMES.indexOf(p.role!)) * 5));
      return `${p.role} output`;
    });
    const result = await createHeavySwarm({ app: f.app }).run("Q");
    expect(f.stage("role").map((entry) => entry.payload.role)).toEqual(ROLE_NAMES);
    expect(result.roles.map((entry) => entry.role)).toEqual(ROLE_NAMES);
    expect((f.stage("synthesize")[0]!.payload.roleOutputs as { role: string }[]).map((entry) => entry.role)).toEqual(ROLE_NAMES);
  });

  it("runs every generated agent on the model option when one is given", async () => {
    const calls: string[] = [];
    const m = functionModel({ id: "m", respond: () => { calls.push("m"); return "unused"; } });
    const m2 = functionModel({ id: "m2", respond: (request) => { calls.push("m2"); return standard(payload(request)); } });
    const app = createOmega({ providers: [m, m2], agents: [agent({ id: "host", name: "Host", model: "m", instructions: "Host." })] });
    const result = await createHeavySwarm({ app, model: "m2" }).run("Q");
    expect(result.answer).toBe("final answer");
    expect(calls.length).toBe(6);
    expect(calls.every((id) => id === "m2")).toBe(true);
  });

  it("keeps generated agent ids distinct when roles are named planner and synthesizer, across rounds", async () => {
    let verifies = 0;
    const names = ["planner", "synthesizer", "verification"];
    const f = fixture((p) => p.stage === "plan" ? plan(names) : p.stage === "verify" ? (++verifies === 1 ? "objection" : "NO_OBJECTIONS") : standard(p));
    const result = await createHeavySwarm({ app: f.app, maxRounds: 2, roles: names.map((name) => ({ name, instructions: `${name} role.` })) }).run("Q");
    expect(result.rounds).toHaveLength(2);
    const idsByStage = new Map<string, Set<string>>();
    for (const { payload: p, request } of f.requests) {
      const key = p.stage === "role" ? `role:${p.role}` : p.stage;
      idsByStage.set(key, (idsByStage.get(key) ?? new Set()).add(request.agent.id));
    }
    const all = [...idsByStage.values()].map((ids) => [...ids]);
    expect(all.every((ids) => ids.length === 1)).toBe(true);
    expect(new Set(all.flat()).size).toBe(idsByStage.size);
  });
});
