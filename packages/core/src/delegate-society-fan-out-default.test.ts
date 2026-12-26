// delegate_to_society fan-out admission is on by default. A call that carries `children` goes through
// admission (admitted, bounded or refused by the same rules as `fanOutAdmission: true`); a call with only
// `task`, the documented usage, still runs the society exactly as before. `fanOutAdmission: false` turns
// admission off, and `true` still makes `children` required.
import { describe, expect, it } from "vitest";

import {
  DELEGATE_SOCIETY_ADMISSION_MAX_CHILDREN,
  createDelegateSocietyTool,
  type DelegateSocietyFanOutChildInput,
  type DelegateSocietyOptions,
} from "./delegate-society-tool.js";
import { createMockDecompositionProvider } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { JsonObject, JsonValue, ModelProvider, ToolExecutionContext } from "./types.js";

const CTX = {} as ToolExecutionContext;
const TASK = "build auth module";

function child(
  index: number,
  overrides: Partial<DelegateSocietyFanOutChildInput> = {},
): DelegateSocietyFanOutChildInput {
  const roles = ["explore", "implement", "test", "review"] as const;
  return {
    id: `lane-${index + 1}`,
    goal: `Complete bounded lane ${index + 1} for build auth module`,
    role: roles[index % roles.length]!,
    independent: true,
    scope: [`scope-${index + 1}`],
    dependsOn: [],
    successCriterion: `tool output contains exactly "lane-${index + 1}-evidence"`,
    ...overrides,
  };
}

function asObject(value: JsonValue): JsonObject {
  expect(typeof value === "object" && value !== null && !Array.isArray(value)).toBe(true);
  return value as JsonObject;
}

function admissionOf(value: JsonObject): JsonObject {
  return asObject(value["admission"]!);
}

/**
 * Deterministic options with no `fanOutAdmission` set: a two-lane scripted plan for task-only calls, and a member
 * executor that records each subtask it runs and reports the evidence its quoted criterion names.
 */
function options(executed: string[], overrides: Partial<DelegateSocietyOptions> = {}): DelegateSocietyOptions {
  const workerProvider: ModelProvider = {
    id: "fan-out-default-worker",
    supports: ["text"],
    billing: "free",
    async generate() {
      return { content: "build auth module peer response" };
    },
  };
  return {
    workerProvider,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider([
      { id: "subtask-1", objective: "research the problem", role: "researcher", dependsOn: [], successCriterion: "research done" },
      { id: "subtask-2", objective: "implement the solution", role: "implementer", dependsOn: [], successCriterion: "implementation done" },
    ]),
    workerExecutor: async (input) => {
      executed.push(input.subtaskId);
      return `build auth module specialist evidence (${input.context.subtask.successCriterion})`;
    },
    clock: () => 1_700_000_000_000,
    idGen: (() => {
      let sequence = 0;
      return () => `fan-out-default-${++sequence}`;
    })(),
    ...overrides,
  };
}

async function call(tool: ReturnType<typeof createDelegateSocietyTool>, input: Record<string, unknown>): Promise<JsonObject> {
  return asObject(await tool.execute!(input as unknown as JsonObject, CTX));
}

describe("delegate_to_society fan-out admission is on by default", () => {
  it("an unset fanOutAdmission keeps task, depth, roles and maxAgents and adds an optional children proposal", () => {
    const tool = createDelegateSocietyTool(options([]));
    const schema = tool.inputSchema as JsonObject;
    const properties = schema["properties"] as JsonObject;

    expect(schema["required"]).toEqual(["task"]);
    expect(properties["depth"]).toMatchObject({ type: "integer", minimum: 0, maximum: 3 });
    expect(properties["roles"]).toMatchObject({ type: "array", minItems: 1, maxItems: 8 });
    expect(properties["maxAgents"]).toMatchObject({ type: "integer", minimum: 2 });
    const children = properties["children"] as JsonObject | undefined;
    expect(children).toMatchObject({ type: "array", maxItems: 100 });
    expect((children!["items"] as JsonObject)["required"]).toEqual(["id", "goal", "role", "independent", "scope", "successCriterion"]);
    expect(String(children!["description"])).toContain("Omit it");
    // The task-only description stays, with one sentence for the optional proposal.
    expect(tool.description).toContain("Usually provide only `task`; omit `roles`, `depth`, and `maxAgents`");
    expect(tool.description).toContain("`children`");
    // The surface does not claim the admitted-plan controls for every call: a task-only call keeps its own.
    expect(tool.annotations?.metadata).toMatchObject({ maxDepth: 3, maxRoles: 8, maxChildren: DELEGATE_SOCIETY_ADMISSION_MAX_CHILDREN });
    expect((tool.annotations?.metadata as JsonObject)["assignmentPolicy"]).toBeUndefined();
    expect((tool.annotations?.metadata as JsonObject)["maxPeerRounds"]).toBeUndefined();
  });

  it("a task-only call runs the society exactly as with fanOutAdmission false and does not count as a proposal", async () => {
    const defaultRan: string[] = [];
    const offRan: string[] = [];
    const byDefault = createDelegateSocietyTool(options(defaultRan));
    const off = createDelegateSocietyTool(options(offRan, { fanOutAdmission: false }));

    const fromDefault = await call(byDefault, { task: TASK });
    const fromOff = await call(off, { task: TASK });

    expect(fromDefault["ok"]).toBe(true);
    expect(fromDefault["admission"]).toBeUndefined();
    expect(fromDefault["control"]).toBeUndefined();
    expect(JSON.stringify(fromDefault)).toBe(JSON.stringify(fromOff));
    expect(defaultRan).toEqual(offRan);
    expect(new Set(defaultRan)).toEqual(new Set(["subtask-1", "subtask-2"]));

    const proposal = await call(byDefault, { task: TASK, children: [child(0), child(1)] });
    expect(admissionOf(proposal)).toMatchObject({ decision: "fan_out", reason: "accepted", admittedChildCount: 2 });
  });

  it("a children proposal is admitted by default and runs its lanes at depth 0 with direct assignment and no peer round", async () => {
    const executed: string[] = [];
    const tool = createDelegateSocietyTool(options(executed));

    const output = await call(tool, { task: TASK, children: [child(0), child(3)] });

    expect(output["ok"]).toBe(true);
    expect(admissionOf(output)).toMatchObject({
      decision: "fan_out",
      reason: "accepted",
      proposedChildCount: 2,
      admittedChildCount: 2,
      maxDepth: 1,
      assignmentPolicy: "direct",
      maxPeerRounds: 0,
    });
    expect(new Set(executed)).toEqual(new Set(["lane-1", "lane-4"]));
    expect(output["maxDepthReached"]).toBe(0);
    expect(output["subSocietyCount"]).toBe(0);
  });

  it("a malformed or one-child proposal returns to the root by default before any member runs", async () => {
    const executed: string[] = [];
    const tool = createDelegateSocietyTool(options(executed));

    const malformed = await call(tool, { task: TASK, children: [child(0, { role: "researcher" as never }), child(1)] });
    expect(malformed).toMatchObject({ ok: false, control: "return_to_root" });
    expect(admissionOf(malformed)).toMatchObject({ decision: "rejected", reason: "invalid-proposal" });

    const single = await call(tool, { task: TASK, children: [child(0)] });
    expect(single).toMatchObject({ ok: true, executionSucceeded: false, control: "return_to_root" });
    expect(admissionOf(single)).toMatchObject({ decision: "single", reason: "insufficient-children" });

    expect(executed).toEqual([]);
  });

  it("a proposal with depth, roles or maxAgents is refused by default as managed-controls", async () => {
    const executed: string[] = [];
    const tool = createDelegateSocietyTool(options(executed));
    for (const extra of [{ depth: 2 }, { roles: ["critic"] }, { maxAgents: 5 }]) {
      const output = await call(tool, { task: TASK, children: [child(0), child(1)], ...extra });
      expect(output).toMatchObject({ ok: false, control: "return_to_root" });
      expect(admissionOf(output)).toMatchObject({ decision: "rejected", reason: "managed-controls" });
    }
    expect(executed).toEqual([]);
  });

  it("the default admits each new proposal once, and task-only calls still run", async () => {
    const executed: string[] = [];
    const tool = createDelegateSocietyTool(options(executed));

    const first = await call(tool, { task: TASK, children: [child(0), child(3)] });
    expect(admissionOf(first)).toMatchObject({ decision: "fan_out" });

    const again = await call(tool, { task: TASK, children: [child(0), child(3)] });
    expect(again).toMatchObject({ ok: false, control: "return_to_root" });
    expect(admissionOf(again)).toMatchObject({ decision: "rejected", reason: "delegation-limit" });

    const second = await call(tool, { task: TASK, children: [child(4), child(7)] });
    expect(admissionOf(second)).toMatchObject({ decision: "fan_out" });

    executed.length = 0;
    const taskOnly = await call(tool, { task: TASK });
    expect(taskOnly["ok"]).toBe(true);
    expect(taskOnly["admission"]).toBeUndefined();
    expect(new Set(executed)).toEqual(new Set(["subtask-1", "subtask-2"]));
  });

  it("the default bounds a 100-child proposal to the first eight lanes", async () => {
    const executed: string[] = [];
    const tool = createDelegateSocietyTool(options(executed));

    const output = await call(tool, { task: TASK, children: Array.from({ length: 100 }, (_, index) => child(index)) });

    expect(admissionOf(output)).toMatchObject({
      decision: "fan_out",
      reason: "bounded",
      proposedChildCount: 100,
      admittedChildCount: DELEGATE_SOCIETY_ADMISSION_MAX_CHILDREN,
      rejectedChildCount: 92,
    });
    expect(new Set(executed)).toEqual(new Set(Array.from({ length: DELEGATE_SOCIETY_ADMISSION_MAX_CHILDREN }, (_, index) => `lane-${index + 1}`)));
  });

  it("false turns admission off and true makes children required, while the unset default admits a proposal", async () => {
    const proposal = { task: TASK, children: [child(0), child(3)] };

    const offRan: string[] = [];
    const off = createDelegateSocietyTool(options(offRan, { fanOutAdmission: false }));
    expect(((off.inputSchema as JsonObject)["properties"] as JsonObject)["children"]).toBeUndefined();
    expect(off.description).not.toContain("`children`");
    const offOutput = await call(off, proposal);
    expect(offOutput["ok"]).toBe(true);
    expect(offOutput["admission"]).toBeUndefined();
    expect(new Set(offRan)).toEqual(new Set(["subtask-1", "subtask-2"]));

    const requiredRan: string[] = [];
    const required = createDelegateSocietyTool(options(requiredRan, { fanOutAdmission: true }));
    const taskOnly = await call(required, { task: TASK });
    expect(admissionOf(taskOnly)).toMatchObject({ decision: "single", reason: "insufficient-children" });
    expect(requiredRan).toEqual([]);

    const defaultRan: string[] = [];
    const byDefault = createDelegateSocietyTool(options(defaultRan));
    expect(admissionOf(await call(byDefault, proposal))).toMatchObject({ decision: "fan_out", reason: "accepted" });
    expect(new Set(defaultRan)).toEqual(new Set(["lane-1", "lane-4"]));
  });
});
