// delegate_to_society refusals: each returns control to the root with a reason and dispatches no worker.
import { describe, expect, it } from "vitest";
import { createDelegateSocietyTool, type DelegateSocietyOptions } from "./delegate-society-tool.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { JsonObject, ModelProvider, ToolExecutionContext } from "./types.js";

const CTX = {} as ToolExecutionContext;
const TASK = "build auth module";
const good = (id: string, extra: Record<string, unknown> = {}) => ({
  id, goal: `Complete lane ${id} for build auth module`, role: "explore", independent: true, scope: [`scope-${id}`], dependsOn: [],
  successCriterion: `tool output contains exactly "${id}-evidence"`, ...extra
});
const asObject = (v: unknown) => v as JsonObject;
const admission = (v: unknown) => asObject(asObject(v)["admission"]);

function tool(overrides: Partial<DelegateSocietyOptions> & { calls?: { n: number } } = {}) {
  const { calls, ...rest } = overrides;
  const worker: ModelProvider = { id: "w", supports: ["text"], billing: "free", async generate() { return { content: "ok" }; } };
  return createDelegateSocietyTool({
    workerProvider: worker,
    emergenceProvider: createMockEmergenceProvider(),
    fanOutAdmission: true,
    // The member reports the evidence its quoted criterion names: without a host verifier the runtime checks
    // each quoted exact criterion against the member's artifact by default (checkQuotedCriteria).
    workerExecutor: async (input) => {
      if (calls) calls.n += 1;
      return `build auth module evidence (${input.context.subtask.successCriterion})`;
    },
    ...rest
  });
}

describe("delegate_to_society: plain input guards", () => {
  it("an empty or blank task and an oversized task are refused without running anything", async () => {
    const calls = { n: 0 };
    const t = tool({ calls, fanOutAdmission: false });
    expect(asObject(await t.execute!({ task: "   " } as JsonObject, CTX))).toMatchObject({ ok: false, message: expect.stringContaining("'task' is required") });
    expect(asObject(await t.execute!({} as JsonObject, CTX))).toMatchObject({ ok: false });
    expect(asObject(await t.execute!({ task: "x".repeat(200_000) } as JsonObject, CTX))).toMatchObject({ ok: false, message: expect.stringContaining("exceeds") });
    expect(calls.n).toBe(0);
  });
});

describe("delegate_to_society: managed fan-out refusals", () => {
  it.each([
    ["children that are not an array", "nope", "invalid-proposal"],
    ["a child that is not an object", [7], "invalid-proposal"],
    ["a child missing its success criterion", [good("a", { successCriterion: undefined }), good("b")], "invalid-proposal"],
    ["a child with an unknown role", [good("a", { role: "wizard" }), good("b")], "invalid-proposal"],
    ["a child with an empty scope", [good("a", { scope: [] }), good("b")], "invalid-proposal"],
    ["duplicate child ids", [good("a"), good("a")], "invalid-dependency"],
    ["a dependency on a child outside the proposal", [good("a", { independent: false, dependsOn: ["ghost"] }), good("b")], "invalid-dependency"],
    ["a child that depends on itself", [good("a", { independent: false, dependsOn: ["a"] }), good("b")], "invalid-dependency"],
    ["a duplicated dependency", [good("a"), good("b", { independent: false, dependsOn: ["a", "a"] })], "invalid-dependency"],
    ["an independent child that also depends on another", [good("a"), good("b", { independent: true, dependsOn: ["a"] })], "invalid-dependency"]
  ])("refuses %s (%s) before dispatch and says what to repair", async (_label, children, reason) => {
    const calls = { n: 0 };
    const out = asObject(await tool({ calls }).execute!({ task: TASK, children } as unknown as JsonObject, CTX));
    expect(out).toMatchObject({ ok: false, control: "return_to_root" });
    expect(admission(out)).toMatchObject({ decision: "rejected", reason });
    expect(String(out["message"])).toMatch(/continue the task at the root/);
    expect(calls.n).toBe(0);
  });

  it("names every failing field of a malformed child in one pass", async () => {
    const out = asObject(await tool().execute!({ task: TASK, children: [{ id: "", goal: 5, role: "wizard", independent: "yes", scope: "s", dependsOn: 3 }] } as unknown as JsonObject, CTX));
    const message = String(out["message"]);
    for (const needle of ["id must be", "goal must be", "role must be one of", "independent must be a boolean", "scope must be", "dependsOn must be", "successCriterion must be"]) {
      expect(message).toContain(needle);
    }
  });

  it("depth, roles and maxAgents belong to the policy: a model that sets them is returned to the root", async () => {
    const calls = { n: 0 };
    for (const extra of [{ depth: 2 }, { roles: ["critic"] }, { maxAgents: 5 }]) {
      const out = asObject(await tool({ calls }).execute!({ task: TASK, children: [good("a"), good("b")], ...extra } as unknown as JsonObject, CTX));
      expect(admission(out)).toMatchObject({ decision: "rejected", reason: "managed-controls" });
    }
    expect(calls.n).toBe(0);
  });

  it("one tool instance refuses the same delegation twice and runs a different one", async () => {
    const calls = { n: 0 };
    const t = tool({ calls });
    const first = asObject(await t.execute!({ task: TASK, children: [good("a"), good("b")] } as unknown as JsonObject, CTX));
    expect(first["ok"]).toBe(true);
    const ran = calls.n;
    expect(ran).toBeGreaterThan(0);
    const same = asObject(await t.execute!({ task: TASK, children: [good("a"), good("b")] } as unknown as JsonObject, CTX));
    expect(admission(same)).toMatchObject({ decision: "rejected", reason: "delegation-limit" });
    expect(calls.n).toBe(ran);
    const second = asObject(await t.execute!({ task: TASK, children: [good("c"), good("d")] } as unknown as JsonObject, CTX));
    expect(second["ok"]).toBe(true);
    expect(calls.n).toBe(2 * ran);
  });

  it("a durable admission gate needs a stable call identity, fails closed when it throws, and refuses a different delegation", async () => {
    const calls = { n: 0 };
    const children = [good("a"), good("b")];
    const noIdentity = asObject(await tool({ calls, fanOutAdmissionGate: async () => true }).execute!({ task: TASK, children } as unknown as JsonObject, CTX));
    expect(admission(noIdentity)).toMatchObject({ reason: "missing-delegation-identity" });
    const throwing = asObject(await tool({ calls, fanOutAdmissionGate: async () => { throw new Error("db down"); } }).execute!({ task: TASK, children, callId: "call-1" } as unknown as JsonObject, CTX));
    expect(admission(throwing)).toMatchObject({ reason: "admission-gate-failed" });
    const seen: string[] = [];
    const refusing = asObject(await tool({ calls, fanOutAdmissionGate: async (id) => { seen.push(id); return false; } }).execute!({ task: TASK, children, callId: "call-2" } as unknown as JsonObject, CTX));
    expect(admission(refusing)).toMatchObject({ reason: "delegation-limit" });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^society-call-[0-9a-f]{32}$/);
    expect(calls.n).toBe(0);
    const allowed = asObject(await tool({ calls, fanOutAdmissionGate: async () => true }).execute!({ task: TASK, children, callId: "call-3" } as unknown as JsonObject, CTX));
    expect(allowed["ok"]).toBe(true);
  });

  it("a proposal over the hard child limit is refused as proposal-limit", async () => {
    const children = Array.from({ length: 5_000 }, (_, i) => good(`c${i}`));
    const out = asObject(await tool().execute!({ task: TASK, children } as unknown as JsonObject, CTX));
    expect(admission(out)).toMatchObject({ decision: "rejected", reason: "proposal-limit" });
  });
});
describe("delegate_to_society: the rule for a success criterion names where it is checked", () => {
  const criterionRule = (t: ReturnType<typeof tool>) => {
    const children = asObject(asObject(t.inputSchema!["properties"])["children"]);
    return String(asObject(asObject(asObject(children["items"])["properties"])["successCriterion"])["description"]);
  };
  const verifier: Partial<DelegateSocietyOptions> = { workerCriterionVerifier: () => ({ satisfied: true, evidence: [], reason: "r" }) };
  const vague = [good("a", { successCriterion: "a fair list of pros and cons" }), good("b")];
  it("without a verifier it is the member's own answer, and an opinion quotes its headings", async () => {
    for (const fanOutAdmission of [true, undefined]) {
      const rule = criterionRule(tool({ fanOutAdmission: fanOutAdmission as never }));
      expect(rule).toMatch(/^REQUIRED FORM/);
      expect(rule).toContain("in this member's own ANSWER");
      expect(rule).toContain('the answer has exactly the headings "Pros" and "Cons"');
      expect(rule).not.toMatch(/tool output|read tools/);
    }
    const out = asObject(await tool().execute!({ task: TASK, children: vague } as unknown as JsonObject, CTX));
    expect(admission(out)).toMatchObject({ reason: "uncheckable-criterion" });
    expect(String(out["message"])).toContain("against the member's own answer");
    expect(String(out["message"])).not.toContain("tool output");
  });
  it("following that rule, an opinion passes its check; one without the headings still fails it", async () => {
    const opinions = ["a", "b"].map((id) => good(id, { successCriterion: 'the answer has exactly the headings "Pros" and "Cons"' }));
    const ask = async (answer: string) => asObject(await tool({ workerExecutor: async () => answer }).execute!({ task: TASK, children: opinions } as unknown as JsonObject, CTX));
    expect(await ask("Pros: fast. Cons: dear.")).toMatchObject({ ok: true, completedMemberCount: 2 });
    expect(await ask("It is fast but dear.")).toMatchObject({ ok: false, completedMemberCount: 0 });
  });
  it("with a verifier it is the member's tool results, as before", async () => {
    expect(criterionRule(tool(verifier))).toContain("INSIDE the values this member's own read tools return");
    const out = asObject(await tool(verifier).execute!({ task: TASK, children: vague } as unknown as JsonObject, CTX));
    expect(String(out["message"])).toContain("declared a successCriterion the host verifier cannot check");
  });
});
