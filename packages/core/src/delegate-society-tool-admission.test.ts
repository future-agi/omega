import { describe, expect, it } from "vitest";

import {
  DELEGATE_SOCIETY_ADMISSION_MAX_CHILDREN,
  OMEGA_DELEGATE_SOCIETY_FAN_OUT_ADMISSION_PROTOCOL,
  createDelegateSocietyTool,
  type DelegateSocietyFanOutChildInput,
  type DelegateSocietyOptions,
} from "./delegate-society-tool.js";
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
    // Admission rejects any criterion the host verifier could not check, so fixtures use the
    // required quoted-exact form.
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

function makeTool(overrides: Partial<DelegateSocietyOptions> = {}) {
  const workerProvider: ModelProvider = {
    id: "admission-worker",
    supports: ["text"],
    billing: "free",
    async generate() {
      return { content: "build auth module peer response" };
    },
  };
  const execute = overrides.workerExecutor ?? (async () => "build auth module specialist evidence");
  return createDelegateSocietyTool({
    workerProvider,
    emergenceProvider: createMockEmergenceProvider(),
    fanOutAdmission: true,
    clock: () => 1_700_000_000_000,
    idGen: (() => {
      let sequence = 0;
      return () => `admission-${++sequence}`;
    })(),
    ...overrides,
    workerExecutor: reportsItsEvidence(execute),
  });
}

/**
 * A member that also reports the evidence its criterion quotes. Without a host verifier, the runtime checks
 * each quoted exact criterion against the member's artifact by default (`checkQuotedCriteria`), so a
 * fixture member that did its lane says what it found. An empty output stays empty; a throw still throws.
 */
function reportsItsEvidence(execute: NonNullable<DelegateSocietyOptions["workerExecutor"]>): NonNullable<DelegateSocietyOptions["workerExecutor"]> {
  return async (input) => {
    const output = await execute(input);
    return output.trim().length === 0 ? output : `${output}\n(${input.context.subtask.successCriterion})`;
  };
}

describe("delegate_to_society bounded fan-out admission", () => {
  it("exposes the managed child contract and fixed admission controls", () => {
    const tool = makeTool();
    const schema = tool.inputSchema as JsonObject;
    const properties = schema["properties"] as JsonObject;
    const children = properties["children"] as JsonObject;
    const childSchema = children["items"] as JsonObject;

    expect(schema["required"]).toEqual(["task"]);
    expect(children["maxItems"]).toBe(100);
    // successCriterion is REQUIRED: the old omitted-criterion default restated the goal, and a
    // goal-shaped criterion is exactly what the host verifier can never confirm.
    expect(childSchema["required"]).toEqual(["id", "goal", "role", "independent", "scope", "successCriterion"]);
    expect(String(((childSchema["properties"] as JsonObject)["successCriterion"] as JsonObject)["description"]))
      .toContain("REQUIRED FORM");
    expect(properties["depth"]).toBeUndefined();
    expect(properties["roles"]).toBeUndefined();
    expect(properties["maxAgents"]).toBeUndefined();
    expect(tool.annotations?.metadata).toMatchObject({
      fanOutAdmission: true,
      maxDepth: 1,
      // The width the surface advertises is the width admission enforces (fan-out-limits.ts: 8).
      maxChildren: 8,
      maxDelegations: 1,
      assignmentPolicy: "direct",
      maxPeerRounds: 0,
    });
  });

  it("returns atomic and one-child requests to the root without creating fallback lanes", async () => {
    let workerCalls = 0;
    let plannerOrPeerCalls = 0;
    const workerProvider: ModelProvider = {
      id: "no-fallback-worker",
      supports: ["text"],
      billing: "free",
      async generate() {
        plannerOrPeerCalls += 1;
        return { content: "must not run" };
      },
    };
    const tool = makeTool({
      workerProvider,
      workerExecutor: async () => {
        workerCalls += 1;
        return "must not run";
      },
    });

    for (const children of [undefined, [child(0)]]) {
      const output = asObject(await tool.execute!({ task: "summarize one file", children } as JsonObject, CTX));
      expect(output).toMatchObject({
        ok: children === undefined, // a helper that was named and did not start is no success
        executionSucceeded: false,
        control: "return_to_root",
      });
      expect(admissionOf(output)).toMatchObject({
        protocol: OMEGA_DELEGATE_SOCIETY_FAN_OUT_ADMISSION_PROTOCOL,
        decision: "single",
        reason: "insufficient-children",
        admittedChildCount: 0,
        concurrency: 0,
      });
      expect(String(output["message"])).toContain("No society children were dispatched");
    }
    expect(workerCalls).toBe(0);
    expect(plannerOrPeerCalls).toBe(0);
  });

  it.each([2, 3, 4])("admits and safely serializes a complex %i-child proposal with mutation lanes", async (count) => {
    const executed: string[] = [];
    const tool = makeTool({
      workerExecutor: async ({ subtaskId }) => {
        executed.push(subtaskId);
        return "build auth module specialist evidence";
      },
    });

    const output = asObject(await tool.execute!({
      task: TASK,
      children: Array.from({ length: count }, (_, index) => child(index)),
    } as JsonObject, CTX));

    expect(output["ok"]).toBe(true);
    expect(admissionOf(output)).toMatchObject({
      decision: "fan_out",
      reason: "accepted",
      proposedChildCount: count,
      admittedChildCount: count,
      rejectedChildCount: 0,
      parallel: false,
      concurrency: 1,
      serializedForSharedWorkspace: true,
      maxDepth: 1,
    });
    expect(new Set(executed)).toEqual(new Set(Array.from({ length: count }, (_, index) => `lane-${index + 1}`)));
    expect(output["maxDepthReached"]).toBe(0);
    expect(output["subSocietyCount"]).toBe(0);
  });

  it("bounds a 100-child proposal to the first eight and serializes its mutation lanes", async () => {
    const executed: string[] = [];
    const tool = makeTool({
      workerExecutor: async ({ subtaskId }) => {
        executed.push(subtaskId);
        return "build auth module specialist evidence";
      },
    });
    const output = asObject(await tool.execute!({
      task: TASK,
      children: Array.from({ length: 100 }, (_, index) => child(index)),
    } as JsonObject, CTX));

    expect(output["ok"]).toBe(true);
    expect(admissionOf(output)).toMatchObject({
      decision: "fan_out",
      reason: "bounded",
      proposedChildCount: 100,
      admittedChildCount: DELEGATE_SOCIETY_ADMISSION_MAX_CHILDREN,
      rejectedChildCount: 92,
      admittedChildIds: ["lane-1", "lane-2", "lane-3", "lane-4", "lane-5", "lane-6", "lane-7", "lane-8"],
      concurrency: 1,
      serializedForSharedWorkspace: true,
    });
    expect(new Set(executed)).toEqual(
      new Set(["lane-1", "lane-2", "lane-3", "lane-4", "lane-5", "lane-6", "lane-7", "lane-8"])
    );
  });

  it("refuses a repeat call after one delegation is admitted", async () => {
    let workerCalls = 0;
    const tool = makeTool({
      workerExecutor: async () => {
        workerCalls += 1;
        return "build auth module specialist evidence";
      },
    });
    const input = { task: TASK, children: [child(0), child(1)] } as JsonObject;

    expect(asObject(await tool.execute!(input, CTX))["ok"]).toBe(true);
    const repeated = asObject(await tool.execute!(input, CTX));

    expect(repeated).toMatchObject({ ok: false, control: "return_to_root" });
    expect(admissionOf(repeated)).toMatchObject({
      decision: "rejected",
      reason: "delegation-limit",
      admittedChildCount: 0,
    });
    expect(workerCalls).toBe(2);
  });

  it("keeps one-delegation admission across rebuilt tool instances while allowing same-run recovery", async () => {
    const durableRuns = new Set<string>();
    let workerCalls = 0;
    const fanOutAdmissionGate = async (delegationId: string): Promise<boolean> =>
      durableRuns.size === 0 || durableRuns.has(delegationId);
    const beforeNode: NonNullable<DelegateSocietyOptions["beforeNode"]> = async ({ runId }) => {
      durableRuns.add(runId);
    };
    const options = {
      fanOutAdmissionGate,
      beforeNode,
      workerExecutor: async () => {
        workerCalls += 1;
        return "build auth module specialist evidence";
      },
    } satisfies Partial<DelegateSocietyOptions>;
    const input = { task: TASK, children: [child(0), child(1)] } as JsonObject;

    const first = asObject(await makeTool({ ...options, runId: "durable-delegation-a" }).execute!(input, CTX));
    expect(first["ok"]).toBe(true);
    expect(durableRuns).toEqual(new Set(["durable-delegation-a"]));

    const rebuilt = asObject(await makeTool({ ...options, runId: "durable-delegation-b" }).execute!(input, CTX));
    expect(rebuilt).toMatchObject({ ok: false, control: "return_to_root" });
    expect(admissionOf(rebuilt)).toMatchObject({ decision: "rejected", reason: "delegation-limit" });

    const recovery = asObject(await makeTool({ ...options, runId: "durable-delegation-a" }).execute!(input, CTX));
    expect(recovery["ok"]).toBe(true);
    expect(workerCalls).toBe(4);
  });

  it("preserves cancellation before admitted child dispatch", async () => {
    const controller = new AbortController();
    controller.abort(new Error("managed root canceled"));
    let workerCalls = 0;
    const tool = makeTool({
      signal: controller.signal,
      workerExecutor: async () => {
        workerCalls += 1;
        return "must not run";
      },
    });

    const output = asObject(await tool.execute!({
      task: TASK,
      children: [child(0), child(1)],
    } as JsonObject, CTX));

    expect(output["ok"]).toBe(false);
    expect(output["executionSucceeded"]).toBe(false);
    expect(String(output["message"])).toContain("managed root canceled");
    expect(admissionOf(output)).toMatchObject({ decision: "fan_out", admittedChildCount: 2 });
    expect(workerCalls).toBe(0);

    // GATE-CMP-021, round 4. THIS TEST NOW ALSO CARRIES THE DEMOTED "REPORT THE GAP" CONTRACT.
    //
    // Rewriting the two collapse tests below moved gap-reporting from first line of defence to
    // backstop, and in doing so removed the only tool-level assertion of the zero-executed receipt:
    // the collapse that used to produce it is refused at admission now. A contract with no reachable
    // test is the attested-but-inert failure this round exists to catch, so it is pinned here, on a
    // path that is real, still reachable from ordinary input, and NOT predictable at admission — an
    // admitted plan whose root is cancelled. That is precisely the division of labour the contract
    // states: refuse what admission can foresee, report the gap on what it cannot.
    expect(admissionOf(output)["fanOutExecuted"]).toBe(false);
    expect(admissionOf(output)["executedChildCount"]).toBe(0);
    expect(admissionOf(output)["executedChildIds"]).toEqual([]);
    expect(String(admissionOf(output)["executionGap"])).toContain("produced no completed member result");
    expect(String(admissionOf(output)["executionGap"])).toContain("must not be read as proof");
    // The wording may never harden into "never ran": on this path the lanes were not dispatched, but
    // the same receipt serves runs interrupted mid-lane, and it must not claim more than it measured.
    expect(String(admissionOf(output)["executionGap"])).not.toContain("never ran");
  });

  it("serializes overlapping scopes according to decideFanOut", async () => {
    let active = 0;
    let maxActive = 0;
    const tool = makeTool({
      workerExecutor: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return "build auth module specialist evidence";
      },
    });
    const output = asObject(await tool.execute!({
      task: TASK,
      children: [
        child(0, {
          goal: "Inspect core behavior",
          role: "explore",
          scope: ["packages/core"],
          successCriterion: 'tool output contains exactly "packages/core"'
        }),
        child(1, {
          goal: "Review core source",
          role: "review",
          scope: ["packages/core/src"],
          successCriterion: 'tool output contains exactly "packages/core/src"'
        }),
      ],
    } as JsonObject, CTX));

    expect(output["ok"]).toBe(true);
    expect(admissionOf(output)).toMatchObject({
      decision: "fan_out",
      parallel: false,
      concurrency: 1,
    });
    expect(maxActive).toBe(1);
  });

  it("parallelizes only read-only children with disjoint hierarchical scopes", async () => {
    let active = 0;
    let maxActive = 0;
    const objectives: string[] = [];
    const tool = makeTool({
      workerExecutor: async ({ objective }) => {
        objectives.push(objective);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return "read-only evidence";
      },
    });
    const output = asObject(await tool.execute!({
      task: "Inspect and review auth without changing it",
      children: [
        child(0, {
          goal: "Inspect auth constraints",
          role: "explore",
          scope: ["packages/core/src/auth"],
          successCriterion: 'tool output contains exactly "auth-constraints"'
        }),
        child(1, {
          goal: "Review auth risks",
          role: "review",
          scope: ["packages/server/src/auth"],
          successCriterion: 'tool output contains exactly "auth-risks"'
        })
      ],
    } as JsonObject, CTX));

    expect(output["ok"]).toBe(true);
    expect(admissionOf(output)).toMatchObject({
      parallel: true,
      concurrency: 2,
      serializedForSharedWorkspace: false
    });
    expect(maxActive).toBe(2);
    expect(objectives).toEqual(expect.arrayContaining([
      expect.stringContaining("Authorized scope: packages/core/src/auth."),
      expect.stringContaining("Authorized scope: packages/server/src/auth.")
    ]));
    expect(objectives.every((objective) => objective.includes("Read-only lane"))).toBe(true);
  });

  it("caps an otherwise parallel read-only plan at the caller's proven execution capacity", async () => {
    let active = 0;
    let maxActive = 0;
    const tool = makeTool({
      maxConcurrentSubtasks: 1,
      workerExecutor: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return "read-only evidence";
      },
    });
    const output = asObject(await tool.execute!({
      task: "Inspect independent auth areas without changing them",
      children: [
        child(0, {
          goal: "Inspect auth constraints",
          role: "explore",
          scope: ["packages/core/src/auth"],
          successCriterion: 'tool output contains exactly "auth-constraints"'
        }),
        child(1, {
          goal: "Review auth risks",
          role: "review",
          scope: ["packages/server/src/auth"],
          successCriterion: 'tool output contains exactly "auth-risks"'
        })
      ],
    } as JsonObject, CTX));

    expect(output["ok"]).toBe(true);
    expect(admissionOf(output)).toMatchObject({
      parallel: false,
      concurrency: 1,
      serializedForSharedWorkspace: false,
      executionConcurrencyLimit: 1,
      boundedForExecutionConcurrency: true
    });
    expect(maxActive).toBe(1);
  });

  it("honors explicit child dependencies before dispatching dependents", async () => {
    const order: string[] = [];
    const tool = makeTool({
      workerExecutor: async ({ subtaskId }) => {
        order.push(`start:${subtaskId}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
        order.push(`done:${subtaskId}`);
        return "build auth module specialist evidence";
      },
    });
    const output = asObject(await tool.execute!({
      task: TASK,
      children: [
        child(1, {
          id: "implement",
          role: "implement",
          independent: false,
          dependsOn: ["explore"],
        }),
        child(0, { id: "explore", role: "explore" }),
      ],
    } as JsonObject, CTX));

    expect(output["ok"]).toBe(true);
    expect(admissionOf(output)).toMatchObject({ parallel: false, concurrency: 1 });
    expect(order).toEqual(["start:explore", "done:explore", "start:implement", "done:implement"]);
  });

  it.each([
    [
      "unknown dependency",
      [child(0, { independent: false, dependsOn: ["missing"] }), child(1)],
      "invalid-dependency",
    ],
    [
      "dependency cycle",
      [
        child(0, { independent: false, dependsOn: ["lane-2"] }),
        child(1, { independent: false, dependsOn: ["lane-1"] }),
      ],
      "dependency-cycle",
    ],
  ])("rejects an invalid %s before dispatch", async (_label, children, reason) => {
    let workerCalls = 0;
    const tool = makeTool({
      workerExecutor: async () => {
        workerCalls += 1;
        return "must not run";
      },
    });

    const output = asObject(await tool.execute!({ task: TASK, children } as JsonObject, CTX));

    expect(output).toMatchObject({ ok: false, control: "return_to_root" });
    expect(admissionOf(output)).toMatchObject({ decision: "rejected", reason });
    expect(workerCalls).toBe(0);
  });

  it("keeps direct specialist roles assigned and makes no worker-provider peer calls", async () => {
    let workerProviderCalls = 0;
    const assignments: Array<{ readonly subtaskId: string; readonly role: string; readonly assignee: string }> = [];
    const workerProvider: ModelProvider = {
      id: "peer-call-tripwire",
      supports: ["text"],
      billing: "free",
      async generate() {
        workerProviderCalls += 1;
        return { content: "unexpected peer call" };
      },
    };
    const tool = makeTool({
      workerProvider,
      workerExecutor: async (input) => {
        assignments.push({
          subtaskId: input.subtaskId,
          role: input.context.subtask.role,
          assignee: input.assignee,
        });
        return "build auth module specialist evidence";
      },
    });
    const output = asObject(await tool.execute!({
      task: TASK,
      children: [child(0), child(1), child(2, { role: "review" })],
    } as JsonObject, CTX));

    expect(output["ok"]).toBe(true);
    expect(assignments).toEqual(expect.arrayContaining([
      { subtaskId: "lane-1", role: "explore", assignee: "candidate-0-explore" },
      { subtaskId: "lane-2", role: "implement", assignee: "candidate-1-implement" },
      { subtaskId: "lane-3", role: "review", assignee: "candidate-2-review" },
    ]));
    expect(new Set(assignments.map((assignment) => assignment.assignee)).size).toBe(3);
    expect(admissionOf(output)).toMatchObject({ assignmentPolicy: "direct", maxPeerRounds: 0 });
    expect(workerProviderCalls).toBe(0);
  });
});

describe("delegate_to_society criterion checkability admission", () => {
  it("rejects a prose-shaped criterion before any member runs and says how to repair it", async () => {
    let workerCalls = 0;
    const tool = makeTool({
      workerExecutor: async () => {
        workerCalls += 1;
        return "must not run";
      },
    });

    const output = asObject(await tool.execute!({
      task: TASK,
      children: [
        child(0, { successCriterion: "A single paragraph of about 60 words naming both stages" }),
        child(1),
      ],
    } as JsonObject, CTX));

    expect(output["ok"]).toBe(false);
    expect(admissionOf(output)).toMatchObject({
      decision: "rejected",
      reason: "uncheckable-criterion",
      admittedChildCount: 0,
    });
    expect(String(output["message"])).toContain("lane-1");
    expect(String(output["message"])).toContain("exactly");
    expect(workerCalls).toBe(0);
  });

  it("does not consume the one-delegation gate, so the root can re-author and delegate", async () => {
    const executed: string[] = [];
    const tool = makeTool({
      workerExecutor: async ({ subtaskId }) => {
        executed.push(subtaskId);
        return "build auth module specialist evidence";
      },
    });

    const rejected = asObject(await tool.execute!({
      task: TASK,
      children: [child(0, { successCriterion: "constraints documented" }), child(1)],
    } as JsonObject, CTX));
    expect(admissionOf(rejected)).toMatchObject({ reason: "uncheckable-criterion" });

    const repaired = asObject(await tool.execute!({
      task: TASK,
      children: [child(0), child(1)],
    } as JsonObject, CTX));

    expect(repaired["ok"]).toBe(true);
    expect(admissionOf(repaired)).toMatchObject({ decision: "fan_out", admittedChildCount: 2 });
    expect(new Set(executed)).toEqual(new Set(["lane-1", "lane-2"]));
  });

  it("rejects an omitted criterion instead of synthesizing an unverifiable one", async () => {
    const tool = makeTool();
    const { successCriterion: _omitted, ...withoutCriterion } = child(0);
    const output = asObject(await tool.execute!({
      task: TASK,
      children: [withoutCriterion, child(1)],
    } as JsonObject, CTX));

    expect(admissionOf(output)).toMatchObject({ decision: "rejected", reason: "invalid-proposal" });
  });
});

describe("delegate_to_society member workspace isolation", () => {
  const mutatingPlan = [
    child(0, {
      id: "read-lane",
      role: "explore",
      goal: "Inspect the auth module and report its constraints",
      scope: ["packages/core/src/auth"],
      successCriterion: 'tool output contains exactly "auth-constraints"',
    }),
    child(1, {
      id: "write-lane",
      role: "implement",
      goal: "Write the new retry budget into the auth config",
      scope: ["packages/server/src/auth"],
      successCriterion: 'tool output contains exactly "retry-budget"',
    }),
  ];

  it("keeps a mutating plan serialized when members share one workspace (default)", async () => {
    let active = 0;
    let maxActive = 0;
    const tool = makeTool({
      workerExecutor: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return "build auth module specialist evidence";
      },
    });

    const output = asObject(await tool.execute!({ task: TASK, children: mutatingPlan } as JsonObject, CTX));

    expect(output["ok"]).toBe(true);
    expect(admissionOf(output)).toMatchObject({
      parallel: false,
      concurrency: 1,
      serializedForSharedWorkspace: true,
      memberWorkspaceIsolation: "shared-workspace",
    });
    expect(maxActive).toBe(1);
  });

  it("runs read-only lanes concurrently once the host proves members cannot write the workspace", async () => {
    let active = 0;
    let maxActive = 0;
    const objectives: string[] = [];
    // Every lane is read-only, but each goal carries a mutation word ("run", "update") of the kind that
    // used to collapse the whole plan to one lane under the shared-workspace guard.
    const children = [
      child(0, {
        id: "inventory-lane",
        role: "explore",
        goal: "Inspect the workspace listing produced by the last update",
        scope: ["workspace-inventory"],
        successCriterion: 'tool output contains exactly "package.json"',
      }),
      child(1, {
        id: "coverage-lane",
        role: "review",
        goal: "Review which tests the last run covered",
        scope: ["test-coverage"],
        successCriterion: 'tool output contains exactly "vitest.config.ts"',
      }),
    ];
    const tool = makeTool({
      memberWorkspaceIsolation: "read-only-lanes",
      workerExecutor: async ({ objective }) => {
        objectives.push(objective);
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return "read-only evidence";
      },
    });

    const serialTool = makeTool({
      workerExecutor: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return "read-only evidence";
      },
    });
    const serialOutput = asObject(await serialTool.execute!({ task: TASK, children } as JsonObject, CTX));
    expect(admissionOf(serialOutput)).toMatchObject({
      serializedForSharedWorkspace: true,
      parallel: false,
      concurrency: 1,
    });

    active = 0;
    maxActive = 0;
    const output = asObject(await tool.execute!({ task: TASK, children } as JsonObject, CTX));

    expect(output["ok"]).toBe(true);
    expect(admissionOf(output)).toMatchObject({
      parallel: true,
      concurrency: 2,
      serializedForSharedWorkspace: false,
      memberWorkspaceIsolation: "read-only-lanes",
    });
    expect(maxActive).toBe(2);
    expect(admissionOf(output)).toMatchObject({ requireDisjointScopes: false });
    expect(admissionOf(serialOutput)).toMatchObject({ requireDisjointScopes: true });
    expect(objectives.every((objective) => objective.includes("this member holds no mutating tool"))).toBe(true);
    // The host splits the authored goal off this text; the authored part must stay first and untouched.
    expect(objectives.every((objective) => objective.split("\nAuthorized scope:")[0]!.startsWith("Inspect") ||
      objective.split("\nAuthorized scope:")[0]!.startsWith("Review"))).toBe(true);
  });

  it("keeps overlapping read-only scopes parallel, and still serializes them on a shared workspace", async () => {
    // Measured live: models describe scopes in prose, so lanes that merely READ the same directory were
    // reported as overlapping and the whole plan collapsed to one lane. Two readers cannot conflict.
    const overlapping = [
      child(0, {
        id: "listing-lane",
        role: "explore",
        goal: "Inspect the workspace root listing",
        scope: ["workspace root directory"],
        successCriterion: 'tool output contains exactly "alpha.txt"',
      }),
      child(1, {
        id: "content-lane",
        role: "review",
        goal: "Review the marker inside the workspace root file",
        scope: ["workspace root directory"],
        successCriterion: 'tool output contains exactly "MARKER-1"',
      }),
    ];
    const width = async (isolation: "shared-workspace" | "read-only-lanes") => {
      let active = 0;
      let maxActive = 0;
      const tool = makeTool({
        memberWorkspaceIsolation: isolation,
        workerExecutor: async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active -= 1;
          return "read-only evidence";
        },
      });
      const result = asObject(await tool.execute!({ task: TASK, children: overlapping } as JsonObject, CTX));
      return { admission: admissionOf(result), maxActive };
    };

    const shared = await width("shared-workspace");
    expect(shared.admission).toMatchObject({ parallel: false, concurrency: 1, requireDisjointScopes: true });
    expect(shared.maxActive).toBe(1);

    const isolated = await width("read-only-lanes");
    expect(isolated.admission).toMatchObject({ parallel: true, concurrency: 2, requireDisjointScopes: false });
    expect(isolated.maxActive).toBe(2);
  });
});

// GATE-CMP-004. A receipt is this program's evidence, so the two halves below are one defect:
// the host's own byte-identical lane notice collapsed an admitted fan-out, and the receipt kept
// asserting the delegation anyway. Measured at the pin: decision "fan_out" with admittedChildIds
// shard-lane-1..3, ok:true, while the runtime's fallback lanes (subtask-1, subtask-2) ran instead.
describe("delegate_to_society fan-out receipts state what ran", () => {
  function shardChild(index: number): DelegateSocietyFanOutChildInput {
    return {
      id: `shard-lane-${index}`,
      goal: `Inspect shard ${index} of the release log directory`,
      role: "explore",
      independent: true,
      scope: [`logs/shard-${index}`],
      dependsOn: [],
      successCriterion:
        `the directory listing tool output contains exactly "shard-${index}.log" and exactly ` +
        `"checksum.txt" for that shard`,
    };
  }

  function runWith(children: readonly DelegateSocietyFanOutChildInput[]) {
    const ranSubtaskIds: string[] = [];
    const ranObjectives: string[] = [];
    const tool = makeTool({
      memberWorkspaceIsolation: "read-only-lanes",
      workerExecutor: async ({ subtaskId, objective }) => {
        ranSubtaskIds.push(subtaskId);
        ranObjectives.push(objective);
        return 'shard evidence: "shard-1.log" "checksum.txt"';
      },
    });
    return { tool, ranSubtaskIds, ranObjectives };
  }

  it("keeps every admitted lane when only the host's identical policy notice is shared", async () => {
    // These three lanes read three different shards. Their authored goals overlap at 0.778 — under
    // the duplicate threshold — but the host appends one byte-identical 103-character read-only-lane
    // notice to each, which lifted the measured pair overlap to 0.931 and dropped lanes 2 and 3.
    const children = [shardChild(1), shardChild(2), shardChild(3)];
    const { tool, ranSubtaskIds, ranObjectives } = runWith(children);

    const output = asObject(await tool.execute!({ task: "audit the release log shards", children } as JsonObject, CTX));

    expect(ranSubtaskIds.sort()).toEqual(["shard-lane-1", "shard-lane-2", "shard-lane-3"]);
    // Each lane must carry its OWN authored goal, not a fallback template built from the root goal.
    expect(ranObjectives.map((objective) => objective.split("\nAuthorized scope:")[0]).sort()).toEqual([
      "Inspect shard 1 of the release log directory",
      "Inspect shard 2 of the release log directory",
      "Inspect shard 3 of the release log directory",
    ]);
    expect(admissionOf(output)).toMatchObject({
      decision: "fan_out",
      admittedChildCount: 3,
      fanOutExecuted: true,
      executedChildCount: 3,
      executedChildIds: ["shard-lane-1", "shard-lane-2", "shard-lane-3"],
    });
    expect(admissionOf(output)["executionGap"]).toBeUndefined();
  });

  // GATE-CMP-021, round 4. THE CONTRACT DECISION FOR A PLAN THAT COLLAPSES: REFUSE IT, DO NOT
  // ADMIT IT AND THEN REPORT THE GAP.
  //
  // This test previously asserted the other contract. Its assertion was, verbatim:
  //
  //     // The admitted child lanes did not run; the runtime substituted its own fallback lanes.
  //     expect(ranSubtaskIds.some((id) => id.startsWith("clone-lane-"))).toBe(false);
  //     expect(admissionOf(output)).toMatchObject({
  //       decision: "fan_out",
  //       admittedChildCount: 3,
  //       fanOutExecuted: false,
  //       executedChildCount: 0,
  //       executedChildIds: [],
  //     });
  //     expect(String(admissionOf(output)["executionGap"])).toContain("produced no completed member result");
  //     expect(output["ok"]).toBe(false);
  //     expect(output["executionSucceeded"]).toBe(false);
  //     expect(String(output["answerConstraint"])).toContain("The admitted fan-out did NOT complete");
  //
  // Every line of that was TRUE of what the product did, and it was an honest receipt ABOUT THE
  // FAN-OUT. It is no longer the contract because of what it left unsaid. Measured on these exact
  // three children at 9d253fe4: while that receipt was being written, the runtime dispatched two
  // lanes of its own —
  //   subtask-1  "Gather and cite the primary-source evidence required for: audit the release log. …"
  //   subtask-2  "Assemble the single final deliverable for: audit the release log …"
  // — whose criteria were "Sourced findings covering audit the release log are recorded, each with a
  // citation." (societyCriterionIsMachineCheckable → FALSE, the exact shape the criterion gate 200
  // lines above refuses as `uncheckable-criterion`) and which carried no "Authorized scope:" line at
  // all. A caller that passed the criterion gate and the scope gate got lanes that would have passed
  // neither, spent member budget on them, and read their output as the answer. The receipt described
  // the fan-out truthfully and said nothing whatever about that.
  //
  // WHAT AN OPERATOR NEEDS DECIDES IT. `executionGap` arrives after the ungated work has already
  // run, and it names no cause — "produced no completed member result" — so it affords no repair:
  // by the time anyone reads it the run is over and the budget is gone. The collapse, meanwhile, is
  // not a surprise. It is DETERMINISTIC and computable at admission by calling the very function the
  // dispatcher will call, `dedupeSubtasksByObjective`, on the very text the dispatcher will receive.
  // A gate that can compute its own refusal and admits anyway has issued a credential it already
  // knows is void, and "admittedChildCount: 3" is then a claim about three lanes the host knew could
  // never dispatch. Admission already refuses an uncheckable criterion for exactly this reason, in
  // exactly this function, by exactly this method: ask the downstream question while the author can
  // still act on the answer.
  //
  // THE CONTRACT, stated once for both rewritten tests:
  //   - REFUSE where the collapse is predictable at admission (here);
  //   - REPORT THE GAP where it is not — an admitted plan whose lanes do not complete still reports
  //     zero executed lanes against the admitted set, asserted on the cancellation path in
  //     "preserves cancellation before admitted child dispatch" above; a fixed plan that dies for any
  //     other reason makes runSociety refuse instead of substituting, asserted in
  //     delegate-society-collapse-admission.test.ts;
  //   - NEVER substitute runtime lanes for a plan that was gated.
  // "Report the gap" is not deleted; it is demoted from first line of defence to backstop.
  it("refuses a collapsing plan at admission instead of reporting a gap after ungated lanes ran", async () => {
    // A genuinely duplicated proposal: same goal, same scope, same criterion. Dropping the clones is
    // correct — and so is refusing the plan that contains them, before any lane runs.
    const clone = (index: number): DelegateSocietyFanOutChildInput => ({
      id: `clone-lane-${index}`,
      goal: "Inspect the release log directory listing",
      role: "explore",
      independent: true,
      scope: ["logs"],
      dependsOn: [],
      successCriterion: 'the directory listing tool output contains exactly "release.log"',
    });
    const children = [clone(1), clone(2), clone(3)];
    const { tool, ranSubtaskIds } = runWith(children);

    const output = asObject(await tool.execute!({ task: "audit the release log", children } as JsonObject, CTX));

    expect(admissionOf(output)).toMatchObject({
      decision: "rejected",
      reason: "duplicate-objective",
      proposedChildCount: 3,
      admittedChildCount: 0,
    });
    // Strictly stronger than the assertion this replaces, which proved only that the CLONE ids did
    // not run while two ungated lanes did: now NOTHING ran, so no unauthorized lane was dispatched
    // and no member budget was spent.
    expect(ranSubtaskIds).toEqual([]);
    // A refusal must be repairable where the author still stands: it names the children to re-write
    // and says what would make them different.
    expect(String(output["message"])).toContain("clone-lane-2");
    expect(String(output["message"])).toContain("clone-lane-3");
    expect(String(output["message"])).toContain("materially different goal and success criterion");
    // The refusal states the fact the gate computed, and no consequence this commit made stale. The
    // runtime no longer substitutes for a gated plan, so a message promising it would is a false
    // claim made MORE confident by the fix that removed it.
    expect(String(output["message"])).toContain("cannot be dispatched as admitted");
    expect(String(output["message"])).toContain("Nothing was dispatched and no member budget was spent");
    expect(String(output["message"])).not.toContain("run its own generic lanes");
    // Nothing here may be read as a fan-out that happened, so the fan-out fields must be ABSENT
    // rather than present-and-false: an absent field cannot be quoted out of context.
    expect(admissionOf(output)["fanOutExecuted"]).toBeUndefined();
    expect(admissionOf(output)["executedChildIds"]).toBeUndefined();
    expect(admissionOf(output)["executionGap"]).toBeUndefined();
    expect(output["ok"]).toBe(false);
    expect(output["executionSucceeded"]).toBe(false);
  });
});

// GATE-CMP-004, round 2. The first fix decided "this admitted lane ran" by STRING-SET MEMBERSHIP
// between two namespaces nothing keeps disjoint: caller-supplied child ids and the runtime's own
// fallback lane ids `subtask-${index + 1}` (society-runtime.ts:1805). Measured on that fix: two
// genuinely duplicate children NAMED subtask-1 and subtask-2 collapse exactly like any other
// duplicate pair, the runtime substitutes its fallback lanes — and because those lanes are called
// subtask-1 and subtask-2, the receipt asserted fanOutExecuted:true with both ids "executed" while
// no admitted goal, scope or criterion was ever worked. Execution identity must not be a string the
// caller can choose.
describe("delegate_to_society fan-out execution identity is not caller-suppliable", () => {
  function runWithLanes(children: readonly DelegateSocietyFanOutChildInput[]) {
    const ranSubtaskIds: string[] = [];
    const ranObjectives: string[] = [];
    const tool = makeTool({
      memberWorkspaceIsolation: "read-only-lanes",
      workerExecutor: async ({ subtaskId, objective }) => {
        ranSubtaskIds.push(subtaskId);
        ranObjectives.push(objective);
        return 'lane evidence: "release.log"';
      },
    });
    return { tool, ranSubtaskIds, ranObjectives };
  }

  // GATE-CMP-021, round 4. Same forgery, refused one gate EARLIER. The old assertion was, verbatim:
  //
  //     // What actually ran: the runtime's fallback lanes, which carry neither the authored goal nor the
  //     // host's "Authorized scope:" line. The ids nonetheless collide with the admitted child ids.
  //     expect(ranSubtaskIds).toContain("subtask-1");
  //     expect(ranObjectives.some((objective) => objective.includes("Authorized scope:"))).toBe(false);
  //     expect(admissionOf(output)).toMatchObject({
  //       decision: "fan_out",
  //       admittedChildCount: 2,
  //       fanOutExecuted: false,
  //       executedChildCount: 0,
  //       executedChildIds: [],
  //     });
  //     expect(admissionOf(output)["substitutedChildIds"]).toEqual(["subtask-1", "subtask-2"]);
  //     expect(String(admissionOf(output)["executionGap"])).toContain(
  //       "completed under that admitted id while carrying other work"
  //     );
  //
  // `ranSubtaskIds` contained "subtask-1" because the substituted lane really did run. That is the
  // half of the old contract this round refuses: the forgery was defeated by DESCRIBING the
  // substituted lane accurately, after it had executed. GATE-CMP-004's reconciliation still stands
  // and is still the right rule — execution identity is the composed objective, never the id — but a
  // plan whose collapse is computable at admission no longer reaches it, so the same attack is now
  // answered by there being no substituted lane to mis-attribute.
  //
  // HONEST NOTE ON THE TWIN. `substitutedChildIds` in reconcileFanOutReceiptWithRun is therefore no
  // longer reachable through the delegate_to_society surface: an admitted fan-out is dispatched from
  // a FIXED plan, and a fixed plan that fails to dispatch now makes runSociety refuse rather than
  // substitute, so no lane can complete under an admitted id carrying other work. The branch is kept
  // as a fail-closed backstop and must not be deleted, but it is defense-in-depth, not a tested
  // guarantee. The half of the identity rule that IS still exercised end-to-end is the accepting
  // half — "still attests lanes that really ran, even when the caller names them subtask-N", below,
  // which passes only because the dispatched objective equals the objective this host composed.
  it("refuses the plan before any fallback lane exists to be mistaken for an admitted one", async () => {
    // A genuinely duplicated proposal — same goal, same scope, same criterion — whose ids are the
    // runtime's own fallback lane names. This is the forgery probe: it must never yield a fan-out
    // that reads as executed.
    const clone = (index: number): DelegateSocietyFanOutChildInput => ({
      id: `subtask-${index}`,
      goal: "Inspect the release log directory listing",
      role: "explore",
      independent: true,
      scope: ["logs"],
      dependsOn: [],
      successCriterion: 'the directory listing tool output contains exactly "release.log"',
    });
    const children = [clone(1), clone(2)];
    const { tool, ranSubtaskIds, ranObjectives } = runWithLanes(children);

    const output = asObject(await tool.execute!({ task: "audit the release log", children } as JsonObject, CTX));

    // THE FORGERY PROBE. Under the old contract this passed by proving fanOutExecuted was false
    // about lanes that had run; it now passes because no lane ran at all.
    expect(admissionOf(output)["fanOutExecuted"]).not.toBe(true);
    expect(ranSubtaskIds).toEqual([]);
    expect(ranObjectives).toEqual([]);

    expect(admissionOf(output)).toMatchObject({
      decision: "rejected",
      reason: "duplicate-objective",
      proposedChildCount: 2,
      admittedChildCount: 0,
    });
    // No substitution happened, so there is no substituted lane to report and no gap to narrate.
    expect(admissionOf(output)["substitutedChildIds"]).toBeUndefined();
    expect(admissionOf(output)["executedChildIds"]).toBeUndefined();
    expect(admissionOf(output)["executionGap"]).toBeUndefined();
    // The caller is told which child to re-write, by the id it chose.
    expect(String(output["message"])).toContain("subtask-2");
    expect(output["ok"]).toBe(false);
    expect(output["executionSucceeded"]).toBe(false);
  });

  it("still attests lanes that really ran, even when the caller names them subtask-N", async () => {
    // The same names, but materially different lanes that survive admission and execute. Honesty runs
    // both ways: a receipt that refused every subtask-N id would be as wrong as one that accepted it.
    const lane = (index: number, subject: string): DelegateSocietyFanOutChildInput => ({
      id: `subtask-${index}`,
      goal: `Inspect ${subject} and record every anomaly it contains`,
      role: index === 1 ? "explore" : "review",
      independent: true,
      scope: [`logs/${subject}`],
      dependsOn: [],
      successCriterion: `the ${subject} listing tool output contains exactly "${subject}.log"`,
    });
    const children = [lane(1, "gateway"), lane(2, "scheduler")];
    const { tool, ranSubtaskIds, ranObjectives } = runWithLanes(children);

    const output = asObject(await tool.execute!({ task: "audit two services", children } as JsonObject, CTX));

    expect(ranSubtaskIds.sort()).toEqual(["subtask-1", "subtask-2"]);
    expect(ranObjectives.every((objective) => objective.includes("Authorized scope:"))).toBe(true);
    expect(admissionOf(output)).toMatchObject({
      decision: "fan_out",
      admittedChildCount: 2,
      fanOutExecuted: true,
      executedChildCount: 2,
      executedChildIds: ["subtask-1", "subtask-2"],
    });
    expect(admissionOf(output)["executionGap"]).toBeUndefined();
  });
});
