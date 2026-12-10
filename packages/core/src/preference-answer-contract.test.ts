import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, renderContextPack } from "@omega/memory/stores";
import * as contexts from "./contexts.js";
import { assembleContextPack, type ContextAssemblyOptions } from "./contexts.js";
import { createOmega } from "./framework.js";
import { omegaAgentSpecSchema, validateAgentSpec } from "./schema.js";
import { validateAgainstSchema } from "./tool-contract.js";
import { functionModel } from "./testing/scripted-model.js";
import type { AgentSpec, JsonObject, MemoryQuery, MemoryRetrievalPolicy, ModelRequest, RuntimeContext } from "./types.js";

const LINE = "When asked for a recommendation, tailor it to the user's stated preferences in the recalled memories; "
  + "do not refuse only because no memory states the answer directly; say which preference you used.";
const REASON_LINE = "Before you answer, work out privately: the date each relevant memory refers to (use its source time, "
  + "not its write time), which conversation it comes from, and who said it. For dated changes, use the value valid at the time asked. Use the requested short form (name, date, number or list) when it fits. Keep required units, qualifiers and reasons. Do not show this reasoning.";

const timestamp = "2026-01-01T00:00:00.000Z";
const contents = ["I love hiking with my dog on coastal trails.", "I usually avoid crowded places."];
const asking = "Can you recommend some trails near the coast?";
const factual = "What is my dog's name?";
const arm = { answerFromRecalledEvidence: true, currentDate: false } as const;
const dateOff: ContextAssemblyOptions = { currentDate: false };
const policy = (value: object) => value as MemoryRetrievalPolicy;

const clock = vi.hoisted(() => ({ sequence: 0 }));
vi.mock("./id.js", () => ({ createId: (prefix: string) => `${prefix}_${clock.sequence++}`, nowIso: () => "2026-01-01T00:00:00.000Z" }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture(onSearch?: (query: MemoryQuery) => void) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(timestamp));
  const memory = new InMemoryMemoryStore({ embedder: null });
  vi.spyOn(memory, "search").mockImplementation(async (query) => {
    onSearch?.(query);
    return contents.map((content, index) => ({
      record: { id: `fixture-${index}`, scope: "user" as const, ownerId: "user", content, tags: [], importance: 1, createdAt: timestamp, updatedAt: timestamp },
      score: 1 - index / 10
    }));
  });
  return async (options: ContextAssemblyOptions | undefined, question = asking, retrieval: MemoryRetrievalPolicy = {}) => {
    const agent: AgentSpec = { id: "pref", name: "Pref", instructions: "Answer.", model: "unused",
      memory: { enabled: true, scopes: ["user"], topK: 2, retrieval } };
    const context: RuntimeContext = { runId: "run", traceId: "trace", sessionId: "session", userId: "user", agent };
    const pack = await assembleContextPack({ memory, agent, context, input: { input: question, userId: "user" }, ...(options === undefined ? {} : { options }) });
    return { pack, prompt: renderContextPack(pack) };
  };
}

function expectOneExtraLine(off: string | undefined, on: string | undefined, line = LINE): void {
  expect(off).toBeTypeOf("string");
  expect(on).toBeTypeOf("string");
  const offLines = off!.split("\n");
  const onLines = on!.split("\n");
  expect(onLines).toHaveLength(offLines.length + 1);
  expect(onLines.filter((l) => l === line)).toHaveLength(1);
  expect(onLines.filter((l) => l !== line)).toEqual(offLines);
}

describe("preferenceAnswerContract (product)", () => {
  it("exports the pinned constant", () => {
    expect((contexts as Record<string, unknown>)["PREFERENCE_CONTRACT_LINE"]).toBe(LINE);
  });

  it("FIRED_OPTIONS: gate fires and the arm is on: omitted + exactly one line", async () => {
    const assemble = fixture();
    const off = await assemble({ ...arm });
    const on = await assemble({ ...arm, preferenceAnswerContract: true } as ContextAssemblyOptions);
    expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
    expect(on.pack.entries).toEqual(off.pack.entries);
    expect(on.prompt).toContain(LINE);
  });

  it("FIRED_AGENT: the same on the agent's memory.retrieval", async () => {
    const assemble = fixture();
    // W-ON-1: the contract is on by default for an assembly-only policy, so the OFF side pins the opt-out with an own false.
    const off = await assemble(dateOff, asking, policy({ answerFromRecalledEvidence: true, preferenceAnswerContract: false }));
    const on = await assemble(dateOff, asking, policy({ answerFromRecalledEvidence: true, preferenceAnswerContract: true }));
    expectOneExtraLine(off.pack.answerPolicy, on.pack.answerPolicy);
  });

  it("UNFIRED: a factual question is byte-identical to omitted", async () => {
    const assemble = fixture();
    const off = await assemble({ ...arm }, factual);
    const on = await assemble({ ...arm, preferenceAnswerContract: true } as ContextAssemblyOptions, factual);
    expect(on.pack).toEqual(off.pack);
    expect(on.prompt).toBe(off.prompt);
    expect(on.pack.answerPolicy).not.toContain(LINE);
  });

  it("ARM_OFF: without the answer arm the key changes nothing", async () => {
    const assemble = fixture();
    const omitted = await assemble({ currentDate: false });
    const on = await assemble({ currentDate: false, preferenceAnswerContract: true } as ContextAssemblyOptions);
    expect(on.pack).toEqual(omitted.pack);
    expect(on.pack.answerPolicy).toBeUndefined();
    const flagFalse = await assemble({ currentDate: false, answerFromRecalledEvidence: false, preferenceAnswerContract: true } as ContextAssemblyOptions);
    expect(flagFalse.prompt).toBe(omitted.prompt);
  });

  it("ORDER: after the reasonOverMemories line when both apply, each exactly once", async () => {
    const assemble = fixture();
    const reasonOnly = await assemble({ ...arm, reasonOverMemories: true } as ContextAssemblyOptions);
    const both = await assemble({ ...arm, reasonOverMemories: true, preferenceAnswerContract: true } as ContextAssemblyOptions);
    expectOneExtraLine(reasonOnly.pack.answerPolicy, both.pack.answerPolicy);
    const lines = both.pack.answerPolicy!.split("\n");
    expect(lines.indexOf(LINE)).toBe(lines.indexOf(REASON_LINE) + 1);
  });

  const offShapes: ReadonlyArray<readonly [string, (getter: () => unknown) => object]> = [
    ["own false", () => ({ ...arm, preferenceAnswerContract: false })],
    ["own string \"true\"", () => ({ ...arm, preferenceAnswerContract: "true" })],
    ["own number 1", () => ({ ...arm, preferenceAnswerContract: 1 })],
    ["inherited true", () => Object.assign(Object.create({ preferenceAnswerContract: true }) as object, arm)],
    ["accessor", (getter) => Object.defineProperty({ ...arm }, "preferenceAnswerContract", { enumerable: true, get: getter })]
  ];
  for (const [name, make] of offShapes) {
    it(`OFF_${name}: options value is byte-identical to omitted and no getter runs`, async () => {
      const assemble = fixture();
      const getter = vi.fn(() => true);
      const omitted = await assemble({ ...arm });
      const variant = await assemble(make(getter) as ContextAssemblyOptions);
      expect(variant.pack).toEqual(omitted.pack);
      expect(variant.prompt).toBe(omitted.prompt);
      expect(getter).not.toHaveBeenCalled();
    });
    it(`OFF_AGENT_${name}: retrieval value is byte-identical to omitted and no getter runs`, async () => {
      const assemble = fixture();
      const getter = vi.fn(() => true);
      const agentArm = { answerFromRecalledEvidence: true };
      const shapes: Record<string, object> = {
        "own false": { ...agentArm, preferenceAnswerContract: false },
        "own string \"true\"": { ...agentArm, preferenceAnswerContract: "true" },
        "own number 1": { ...agentArm, preferenceAnswerContract: 1 },
        "inherited true": Object.assign(Object.create({ preferenceAnswerContract: true }) as object, agentArm),
        accessor: Object.defineProperty({ ...agentArm }, "preferenceAnswerContract", { enumerable: true, get: getter })
      };
      // W-ON-1: omitted now means the default profile (contract on). A plain policy ignores own string/number/accessor values (default on);
      // own false opts out, and a non-plain prototype (the inherited shape) is a ranking policy that replaces the profile (contract off).
      const optsOut = name === "own false" || name === "inherited true";
      // The ranking policy also leaves the default reasonOverMemories (on) behind, so its baseline turns that off too.
      const omitted = await assemble(dateOff, asking, policy(name === "inherited true"
        ? { ...agentArm, preferenceAnswerContract: false, reasonOverMemories: false }
        : optsOut ? { ...agentArm, preferenceAnswerContract: false } : agentArm));
      const variant = await assemble(dateOff, asking, policy(shapes[name]!));
      expect(variant.prompt).toBe(omitted.prompt);
      expect(getter).not.toHaveBeenCalled();
    });
  }

  it("STORE_QUERY: no path carries the key to the store", async () => {
    const queries: MemoryQuery[] = [];
    const assemble = fixture((query) => queries.push(query));
    await assemble({ ...arm }, asking, policy({ mode: "keyword", preferenceAnswerContract: true }));
    await assemble({ ...arm, preferenceAnswerContract: true } as ContextAssemblyOptions, asking, policy({ mode: "keyword" }));
    await assemble(dateOff, asking, policy({ preferenceAnswerContract: true }));
    await assemble(dateOff, asking, policy({ answerFromRecalledEvidence: true, preferenceAnswerContract: true }));
    await assemble(dateOff, asking, Object.defineProperty({ mode: "keyword" }, "preferenceAnswerContract", { enumerable: true, get: () => { throw new Error("getter ran"); } }) as MemoryRetrievalPolicy);
    expect(queries).toHaveLength(5);
    for (const query of queries) {
      expect(JSON.stringify(query)).not.toContain("preferenceAnswerContract");
      expect(query.retrieval === undefined || !Object.hasOwn(query.retrieval, "preferenceAnswerContract")).toBe(true);
    }
  });

  it("RUNTIME: createOmega + app.run, agent spec only: ON adds the line once; false is omitted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(timestamp));
    const memory = new InMemoryMemoryStore({ embedder: null });
    await memory.put({ scope: "user", ownerId: "user", content: contents[0]!, importance: 1, tags: [] });
    const run = async (retrieval: object, question = asking) => {
      clock.sequence = 0;
      const requests: ModelRequest[] = [];
      const host = functionModel({ id: "host", respond: (request) => { requests.push(request); return "The coastal trail."; } });
      const agent: AgentSpec = { id: "pref-runtime", name: "Pref runtime", instructions: "Answer the question.", model: "host",
        memory: { enabled: true, scopes: ["user"], topK: 2, writeUserMessages: false, writeAssistantMessages: false, retrieval: policy(retrieval) } };
      const app = createOmega({ providers: [host], memory, agents: [agent], defaultAgent: agent.id });
      await app.run(question, { userId: "user", sessionId: "session" });
      return requests[0]!.messages.filter((m) => m.role === "system").map((m) => JSON.stringify(m.content)).join("\n");
    };
    const base = { answerFromRecalledEvidence: true, answerTimeSelection: false };
    const omitted = await run(base);
    const off = await run({ ...base, preferenceAnswerContract: false });
    const on = await run({ ...base, preferenceAnswerContract: true });
    expect(omitted).toContain("Memory answer contract");
    expect(off).toBe(omitted);
    expect(on.split(LINE)).toHaveLength(2);
    expect(on.replace(`${LINE}\\n`, "")).toBe(omitted);
    const unfired = await run({ ...base, preferenceAnswerContract: true }, factual);
    expect(unfired).toBe(await run(base, factual));
  });

  it("SCHEMA: accepts a boolean and rejects other values, in the schema and the published JSON Schema", async () => {
    const defs = omegaAgentSpecSchema.$defs as unknown as Record<string, JsonObject>;
    const check = (value: unknown) => validateAgainstSchema({ preferenceAnswerContract: value } as JsonObject, defs["MemoryRetrievalPolicy"]!);
    for (const value of [true, false]) expect(check(value)).toEqual({ valid: true, errors: [] });
    for (const value of ["true", 1, null, "question-type", {}, []]) {
      const result = check(value);
      expect(result.valid).toBe(false);
      expect(result.errors.every((error) => error.path.includes("preferenceAnswerContract"))).toBe(true);
    }
    const spec = (value: unknown) => ({ id: "a", name: "A", instructions: "x", model: "echo", tools: [],
      memory: { enabled: true, scopes: ["user"], retrieval: { preferenceAnswerContract: value } } });
    expect(validateAgentSpec(spec(true) as unknown as AgentSpec)).toEqual({ ok: true, issues: [] });
    const published = await readFile(new URL("../../../schemas/agent-spec.schema.json", import.meta.url), "utf8");
    expect(published).toContain('"preferenceAnswerContract"');
  });
});
