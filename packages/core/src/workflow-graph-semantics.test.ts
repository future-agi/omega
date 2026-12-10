import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  EchoModelProvider,
  ToolRegistry,
  defineTool,
  parseAgentWorkflow,
  validateAgentWorkflow,
  type AgentWorkflow,
  type AgentWorkflowCondition
} from "./index.js";

/** A runtime whose only tool records every call, so a test sees exactly which nodes ran and in what order. */
function recorder() {
  const calls: string[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(
      defineTool({
        name: "mark",
        description: "Record the call.",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
        execute(input) {
          calls.push(String(input.id));
          return { id: String(input.id), ok: true };
        }
      })
    )
  });
  return { calls, runner: new AgentWorkflowRunner({ runtime }) };
}

const mark = (id: string) => ({ id, kind: "tool" as const, config: { tool: "mark", arguments: { id } } });

describe("workflow graph semantics", () => {
  describe("edge conditions", () => {
    // A decision node's output is the object under test; the target runs only when the condition holds.
    const matrix: Array<[string, AgentWorkflowCondition, unknown, boolean]> = [
      ["equals match", { path: "output.v", equals: 3 }, { v: 3 }, true],
      ["equals mismatch", { path: "output.v", equals: 3 }, { v: 4 }, false],
      ["equals compares JSON deeply", { path: "output.v", equals: { a: [1, 2] } }, { v: { a: [1, 2] } }, true],
      ["exists true on a present null", { path: "output.v", exists: true }, { v: null }, true],
      ["exists false on a missing path", { path: "output.v", exists: false }, {}, true],
      ["exists true on a missing path", { path: "output.v", exists: true }, {}, false],
      ["truthy on zero", { path: "output.v", truthy: true }, { v: 0 }, false],
      ["truthy false on empty string", { path: "output.v", truthy: false }, { v: "" }, true],
      ["not inverts a match", { path: "output.v", equals: 1, not: true }, { v: 1 }, false],
      ["not inverts a miss", { path: "output.v", equals: 1, not: true }, { v: 2 }, true],
      ["nested dotted path", { path: "output.a.b.c", equals: "x" }, { a: { b: { c: "x" } } }, true],
      ["a path through a non-object is a miss, not a crash", { path: "output.a.b", exists: true }, { a: 5 }, false]
    ];
    for (const [name, condition, value, expected] of matrix) {
      it(name, async () => {
        const { calls, runner } = recorder();
        const workflow: AgentWorkflow = {
          id: "cond",
          name: "cond",
          entryNodeIds: ["in"],
          nodes: [{ id: "in", kind: "input" }, { id: "d", kind: "decision" }, mark("target")],
          edges: [
            { id: "e1", source: "in", target: "d" },
            { id: "e2", source: "d", target: "target", kind: "branch", condition }
          ]
        };
        const run = await runner.run(workflow, { input: value as never });
        expect(run.status).toBe("succeeded");
        expect(calls.includes("target")).toBe(expected);
      });
    }
  });

  describe("fan-out and join", () => {
    const diamond = (): AgentWorkflow => ({
      id: "diamond",
      name: "diamond",
      entryNodeIds: ["in"],
      outputNodeId: "join",
      nodes: [
        { id: "in", kind: "input" },
        mark("left"),
        mark("right"),
        { id: "join", kind: "tool", config: { tool: "mark", arguments: { id: "join" } } }
      ],
      edges: [
        { id: "a", source: "in", target: "left" },
        { id: "b", source: "in", target: "right" },
        { id: "c", source: "left", target: "join" },
        { id: "d", source: "right", target: "join" }
      ]
    });

    it("runs a join exactly once, after both parents", async () => {
      const { calls, runner } = recorder();
      const run = await runner.run(diamond(), { input: "x" });
      expect(run.status).toBe("succeeded");
      expect(calls.filter((c) => c === "join")).toHaveLength(1);
      expect(calls.indexOf("join")).toBeGreaterThan(calls.indexOf("left"));
      expect(calls.indexOf("join")).toBeGreaterThan(calls.indexOf("right"));
    });

    it("a join behind only one matched parent still runs once (the other branch is dead)", async () => {
      const { calls, runner } = recorder();
      const workflow = diamond();
      const gated: AgentWorkflow = {
        ...workflow,
        edges: workflow.edges.map((e) => (e.id === "b" ? { ...e, kind: "branch" as const, condition: { path: "input", equals: "never" } } : e))
      };
      const run = await runner.run(gated, { input: "x" });
      expect(run.status).toBe("succeeded");
      expect(calls).toEqual(["left", "join"]);
    });
  });

  describe("limits and termination", () => {
    it("rejects a cyclic graph before running any node", async () => {
      const { calls, runner } = recorder();
      const cycle: AgentWorkflow = {
        id: "loop",
        name: "loop",
        entryNodeIds: ["in"],
        nodes: [{ id: "in", kind: "input" }, mark("a"), mark("b")],
        edges: [
          { id: "e1", source: "in", target: "a" },
          { id: "e2", source: "a", target: "b" },
          { id: "e3", source: "b", target: "a" }
        ]
      };
      await expect(runner.run(cycle, { input: "go" })).rejects.toThrow(/acyclic/);
      expect(calls).toEqual([]);
    });

    it("fails a chain longer than maxSupersteps, having run only the allowed rounds", async () => {
      const calls: string[] = [];
      const events: Array<{ kind: string }> = [];
      const runner = new AgentWorkflowRunner({
        maxSupersteps: 4,
        onEvent: (e) => { events.push(e); },
        runtime: new OmegaRuntime({
          providers: new ProviderRegistry().register(new EchoModelProvider()),
          tools: new ToolRegistry().register(
            defineTool({ name: "mark", description: "m", inputSchema: { type: "object", properties: { id: { type: "string" } } }, execute: (i) => { calls.push(String(i.id)); return { ok: true }; } })
          )
        })
      });
      const ids = ["s0", "s1", "s2", "s3", "s4", "s5", "s6"];
      const chain: AgentWorkflow = {
        id: "chain",
        name: "chain",
        entryNodeIds: ["in"],
        nodes: [{ id: "in", kind: "input" }, ...ids.map(mark)],
        edges: ["in", ...ids].slice(0, -1).map((source, i) => ({ id: `c${i}`, source, target: ids[i]! }))
      };
      const run = await runner.run(chain, { input: "go" });
      expect(run.status).toBe("failed");
      const failedEvents = events.filter((e) => e.kind === "workflow.failed");
      expect(JSON.stringify(failedEvents)).toMatch(/max supersteps: 4/);
      // Exactly the allowed rounds ran: the input round plus s0..s2, and s3 never started.
      expect(calls).toEqual(["s0", "s1", "s2"]);
      expect(run.supersteps).toBe(4);
      expect(calls).toEqual(ids.slice(0, calls.length));
    });
  });

  describe("validation and parsing", () => {
    const base: AgentWorkflow = { id: "w", name: "w", entryNodeIds: ["in"], nodes: [{ id: "in", kind: "input" }, mark("a")], edges: [{ id: "e", source: "in", target: "a" }] };

    it("reports an edge to a missing node as an error", () => {
      const issues = validateAgentWorkflow({ ...base, edges: [{ id: "e", source: "in", target: "ghost" }] });
      expect(issues.some((i) => i.severity === "error")).toBe(true);
    });

    it("reports duplicate edge ids and an unknown entry node", () => {
      const dup = validateAgentWorkflow({ ...base, edges: [{ id: "e", source: "in", target: "a" }, { id: "e", source: "in", target: "a" }] });
      expect(dup.filter((i) => i.severity === "error" && /duplicate edge id/i.test(i.message))).toHaveLength(1);
      const entry = validateAgentWorkflow({ ...base, entryNodeIds: ["nope"] });
      expect(entry.some((i) => i.severity === "error")).toBe(true);
    });

    it("a run of an invalid workflow fails without executing any node", async () => {
      const { calls, runner } = recorder();
      await expect(runner.run({ ...base, edges: [{ id: "e", source: "in", target: "ghost" }] }, { input: "x" })).rejects.toThrow(/Invalid AgentWorkflow/);
      expect(calls).toEqual([]);
    });

    it("parseAgentWorkflow rejects non-objects and wrong shapes with an error, never a crash", () => {
      for (const bad of [null, undefined, 3, "x", [], { id: 1 }, { id: "x", name: "x", nodes: "no", edges: [] }, { id: "x", name: "x", nodes: [{ id: "n", kind: "bogus" }], edges: [] }]) {
        expect(() => parseAgentWorkflow(bad)).toThrow();
      }
    });

    it("parseAgentWorkflow round-trips a valid workflow through JSON", () => {
      const parsed = parseAgentWorkflow(JSON.parse(JSON.stringify(base)));
      expect(parsed.nodes.map((n) => n.id)).toEqual(["in", "a"]);
      expect(parsed.edges).toHaveLength(1);
    });
  });

  describe("property: random DAGs", () => {
    it("every reachable node runs exactly once and never before its parents", async () => {
      let seed = 7;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      for (let round = 0; round < 25; round++) {
        const n = 3 + Math.floor(rnd() * 6);
        const ids = Array.from({ length: n }, (_, i) => `n${i}`);
        const edges: AgentWorkflow["edges"][number][] = [{ id: "start", source: "in", target: "n0" }];
        for (let j = 1; j < n; j++) {
          const parents = new Set<number>([Math.floor(rnd() * j)]);
          if (rnd() > 0.5) parents.add(Math.floor(rnd() * j));
          for (const p of parents) edges.push({ id: `e${p}-${j}`, source: `n${p}`, target: `n${j}` });
        }
        const { calls, runner } = recorder();
        const run = await runner.run(
          { id: `dag${round}`, name: "dag", entryNodeIds: ["in"], nodes: [{ id: "in", kind: "input" }, ...ids.map(mark)], edges },
          { input: "x" }
        );
        expect(run.status).toBe("succeeded");
        expect([...calls].sort()).toEqual([...ids].sort());
        for (const e of edges.filter((x) => x.source !== "in")) {
          expect(calls.indexOf(e.source)).toBeLessThan(calls.indexOf(e.target));
        }
      }
    });
  });
});
