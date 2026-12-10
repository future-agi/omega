import { beforeAll, describe, expect, it } from "vitest";
import type { AgentWorkflow, AgentWorkflowEdge, AgentWorkflowNode } from "./workflow.js";
import type { JsonObject } from "./types.js";

type Options = { direction?: "TD" | "LR"; includeConditions?: boolean; expandSubworkflows?: boolean };
type Render = (workflow: AgentWorkflow, options?: Options) => string;
let render: Render = () => "workflowToMermaid is not implemented";

beforeAll(async () => {
  // Keep the tests-only RED commit runnable, with named assertion failures.
  const modulePath = "./workflow-mermaid.js";
  const module = await import(modulePath).catch(() => ({})) as { workflowToMermaid?: Render };
  if (module.workflowToMermaid) render = module.workflowToMermaid;
});

function graph(nodes: readonly AgentWorkflowNode[] = [], edges: readonly AgentWorkflowEdge[] = []): AgentWorkflow {
  return { id: "graph", name: "Graph", nodes, edges };
}
function nested(id: string, kind: "workflow" | "map", workflow: AgentWorkflow): AgentWorkflowNode {
  return { id, kind, config: { workflow: workflow as unknown as JsonObject } };
}
function inherited<T>(keys: readonly string[], own: object = {}): T {
  const prototype = Object.create(null) as object;
  for (const key of keys) Object.defineProperty(prototype, key, { get() { throw new Error(`inherited ${key}`); } });
  return Object.assign(Object.create(prototype) as object, own) as T;
}

describe("workflowToMermaid", () => {
  it("returns a valid empty TD graph by default", () => {
    expect(render(graph())).toBe("flowchart TD");
  });

  it("supports LR direction", () => {
    expect(render(graph(), { direction: "LR" })).toBe("flowchart LR");
  });

  it.each([
    ["input", '(["Label"])'], ["output", '(["Label"])'],
    ["agent", '["Label"]'], ["decision", '{"Label"}'],
    ["wait", '{{"Label"}}'], ["approval", '{{"Label"}}'],
    ["tool", '[["Label"]]'], ["workflow", '[["Label"]]'], ["map", '[["Label"]]']
  ] as const)("uses the %s node shape", (kind, shape) => {
    expect(render(graph([{ id: "step", kind, label: "Label" }]))).toBe(`flowchart TD\n  n_step${shape}`);
  });

  it("uses the node id when a label is absent and preserves an empty label", () => {
    expect(render(graph([{ id: "a", kind: "agent" }, { id: "b", kind: "agent", label: "" }]))).
      toBe('flowchart TD\n  n_a["a"]\n  n_b["#32;"]');
  });

  it("uses a valid blank label for empty node ids, unknown endpoints, and expanded subgraphs", () => {
    expect(render(graph([{ id: "", kind: "agent" }]))).toBe('flowchart TD\n  n_node["#32;"]');
    expect(render(graph([], [{ id: "e", source: "", target: "", kind: "next" }]))).toBe(
      'flowchart TD\n  n_node["#32;"]\n  n_node --> n_node'
    );
    expect(render(graph([{ ...nested("sub", "workflow", graph()), label: "" }]), { expandSubworkflows: true }))
      .toBe('flowchart TD\n  subgraph n_sub["#32;"]\n  end');
  });

  it("renders next, branch condition, and dotted fallback edges in declaration order", () => {
    const workflow = graph([{ id: "a", kind: "decision" }, { id: "b", kind: "output" }], [
      { id: "next", source: "a", target: "b", kind: "next" },
      { id: "branch", source: "a", target: "b", kind: "branch", condition: { path: "output.ok", equals: true } },
      { id: "fallback", source: "a", target: "b", kind: "fallback" }
    ]);
    expect(render(workflow).split("\n").slice(-3)).toEqual([
      "  n_a --> n_b",
      '  n_a -->|"#123;#34;path#34;:#34;output.ok#34;,#34;equals#34;:true#125;"| n_b',
      '  n_a -.->|"fallback"| n_b'
    ]);
  });

  it("omits condition labels when disabled, but retains fallback labels", () => {
    const workflow = graph([], [
      { id: "b", source: "a", target: "b", kind: "branch", condition: { truthy: true } },
      { id: "f", source: "a", target: "b", kind: "fallback" }
    ]);
    expect(render(workflow, { includeConditions: false }).split("\n").slice(-2)).toEqual([
      "  n_a --> n_b", '  n_a -.->|"fallback"| n_b'
    ]);
  });

  it("supports config conditions, conditionless branches, and omitted edge kinds", () => {
    const workflow = graph([], [
      { id: "a", source: "a", target: "b", kind: "branch", config: { condition: { exists: false, not: true } } },
      { id: "b", source: "a", target: "b", kind: "branch" },
      { id: "c", source: "a", target: "b" }
    ]);
    expect(render(workflow).split("\n").slice(-3)).toEqual([
      '  n_a -->|"#123;#34;exists#34;:false,#34;not#34;:true#125;"| n_b',
      "  n_a --> n_b", "  n_a --> n_b"
    ]);
  });

  it("fully escapes hostile labels without adding Mermaid statements", () => {
    const hostile = '"[]<script>|\n`&quot;#34;\\\r ';
    const escaped = "#34;#91;#93;#60;script#62;#124;#10;#96;#38;quot#59;#35;34#59;#92;#13;#8232;";
    const workflow = graph([{ id: "a", kind: "agent", label: hostile }], [
      { id: "e", source: "a", target: "a", label: hostile }
    ]);
    expect(render(workflow)).toBe(`flowchart TD\n  n_a["${escaped}"]\n  n_a -->|"${escaped}"| n_a`);
  });

  it("escapes hostile condition strings and JSON keys", () => {
    const workflow = graph([], [{ id: "e", source: "a", target: "b", kind: "branch", condition: {
      equals: { '"]\nclick a': '<img>|`' }
    } }]);
    const result = render(workflow);
    expect(result).toContain("#60;img#62;#124;#96;");
    expect(result).not.toContain('<img>');
    expect(result.split("\n")).toHaveLength(4);
  });

  it("allocates safe unique ids even after escaping collisions and reserved words", () => {
    const ids = ["a-b", "a b", "a_b", "a_b__2", "end", "subgraph", "default", "1", 'x\nclick a "url"'];
    const workflow = graph(ids.map((id) => ({ id, kind: "agent" })), ids.map((id, index) => ({
      id: `edge${index}`, source: id, target: id
    })));
    const result = render(workflow);
    const declared = result.split("\n").slice(1, ids.length + 1).map((line) => line.trim().split("[")[0]!);
    expect(declared).toHaveLength(ids.length);
    expect(new Set(declared).size).toBe(ids.length);
    for (const id of declared) {
      expect(id).toMatch(/^n_[A-Za-z0-9_]+$/);
      expect(result).toContain(`  ${id} --> ${id}`);
    }
    expect(declared.slice(0, 4)).toEqual(["n_a_b", "n_a_b__2", "n_a_b__3", "n_a_b__2__2"]);
  });

  it("preserves unknown endpoints with safe ids and escaped display labels", () => {
    expect(render(graph([], [{ id: "e", source: "end", target: 'x"]\nend' }]))).toBe(
      'flowchart TD\n  n_end["end"]\n  n_x___end["x#34;#93;#10;end"]\n  n_end --> n_x___end'
    );
  });

  it("is deterministic, preserves declared order, and does not mutate frozen inputs", () => {
    const nodes = Object.freeze([Object.freeze({ id: "z", kind: "agent" as const }), Object.freeze({ id: "a", kind: "agent" as const })]);
    const edges = Object.freeze([Object.freeze({ id: "e", source: "z", target: "a" })]);
    const workflow = Object.freeze(graph(nodes, edges));
    const expected = 'flowchart TD\n  n_z["z"]\n  n_a["a"]\n  n_z --> n_a';
    expect(render(workflow)).toBe(expected);
    expect(render(workflow)).toBe(expected);
  });

  it("keeps nested workflow and map nodes collapsed by default", () => {
    const child = graph([{ id: "child", kind: "agent" }]);
    expect(render(graph([nested("sub", "workflow", child), nested("each", "map", child)]))).toBe(
      'flowchart TD\n  n_sub[["sub"]]\n  n_each[["each"]]'
    );
  });

  it("expands shared workflow and map children in distinct global namespaces", () => {
    const child = graph([{ id: "same", kind: "input" }, { id: "done", kind: "output" }], [{ id: "e", source: "same", target: "done" }]);
    const workflow = graph([nested("same", "workflow", child), nested("each", "map", child)], [{ id: "e", source: "same", target: "each" }]);
    expect(render(workflow, { expandSubworkflows: true })).toBe([
      "flowchart TD", '  subgraph n_same["same"]', '    n_same__2(["same"])', '    n_done(["done"])',
      "    n_same__2 --> n_done", "  end", '  subgraph n_each["each"]', '    n_same__3(["same"])',
      '    n_done__2(["done"])', "    n_same__3 --> n_done__2", "  end", "  n_same --> n_each"
    ].join("\n"));
  });

  it("collapses cyclic nested references and expands empty children safely", () => {
    const nodes: AgentWorkflowNode[] = [];
    const workflow = graph(nodes);
    nodes.push(nested("cycle", "workflow", workflow), nested("empty", "map", graph()));
    expect(render(workflow, { expandSubworkflows: true })).toBe(
      'flowchart TD\n  n_cycle[["cycle"]]\n  subgraph n_empty["empty"]\n  end'
    );
  });

  it("does not read inherited option or workflow getters", () => {
    const options = inherited<Options>(["direction", "includeConditions", "expandSubworkflows"]);
    const workflow = inherited<AgentWorkflow>(["nodes", "edges", "name", "id"]);
    expect(render(workflow, options)).toBe("flowchart TD");
  });

  it("does not read inherited node, edge, condition, or nested config getters", () => {
    const condition = inherited<NonNullable<AgentWorkflowEdge["condition"]>>(["path", "equals", "truthy", "not", "exists", "toJSON"]);
    const node = inherited<AgentWorkflowNode>(["label", "config"], { id: "a", kind: "agent" });
    const sub = { id: "sub", kind: "workflow" as const, config: inherited<JsonObject>(["workflow"]) };
    const edge = inherited<AgentWorkflowEdge>(["label", "config"], { id: "e", source: "a", target: "sub", kind: "branch", condition });
    expect(render(graph([node, sub], [edge]), { expandSubworkflows: true })).toBe(
      'flowchart TD\n  n_a["a"]\n  n_sub[["sub"]]\n  n_a -->|"#123;#125;"| n_sub'
    );
  });

  it("serializes condition JSON without inherited toJSON or array slot getters", () => {
    const value = inherited<JsonObject>(["toJSON", "secret"], { own: "ok" });
    const array = new Array<null>(1);
    Object.setPrototypeOf(array, inherited<object>(["0", "toJSON"]));
    const condition = { equals: { value, array } };
    const workflow = graph([], [{ id: "e", source: "a", target: "b", kind: "branch", condition }]);
    const result = render(workflow);
    expect(result).toContain("#34;own#34;:#34;ok#34;");
    expect(result).toContain("#34;array#34;:#91;null#93;");
    expect(result).not.toContain("secret");
  });

  it("ignores inherited sparse workflow entries", () => {
    const nodes = new Array<AgentWorkflowNode>(1);
    const edges = new Array<AgentWorkflowEdge>(1);
    Object.setPrototypeOf(nodes, inherited<object>(["0"]));
    Object.setPrototypeOf(edges, inherited<object>(["0"]));
    expect(render(graph(nodes, edges))).toBe("flowchart TD");
  });
});
